import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import type {
  WorldCaveSegment,
  WorldCompiledCave,
  WorldCompiledSettlement,
  WorldProduct,
} from '../../src/compiler/world/contract';
import {
  collectMergedCaveAndBasementIntervals,
  collectVaultCutsAtPoint,
} from '../../src/export/targets/gltf/world/worldSubCuts';
import { subterraneanIndex } from '../../src/export/targets/gltf/world/worldSubIndex';
import {
  buildWorldChunkArtifact,
  type WorldChunkArtifact,
} from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const segment = (x: number, y: number, z: number, radius: number): WorldCaveSegment => ({
  center: [x, y, z],
  radius,
  profile: 'masonry_vault',
  height: 5,
  floorY: y,
  ceilingY: y + 5,
});

const cave: WorldCompiledCave = {
  name: 'vault',
  profile: 'masonry_vault',
  lighting: 'lantern',
  connectRoads: true,
  waterLevel: 2,
  entrance: [-5, 0, -4],
  direction: [1, 0],
  radius: 1,
  height: 5,
  walkableCells: 0,
  openings: [],
  portals: [
    {
      id: 'mouth',
      kind: 'entrance',
      position: [-1, 0, -4],
      outwardDir: [-1, 0],
      radius: 1,
      height: 5,
    },
  ],
  segments: [
    segment(-8, 0, -4, 1),
    { ...segment(8, 0, -4, 1), roadSurface: 'dirt' },
    { ...segment(12, -9, -4, 1), breakBefore: true, branchId: 'spur' },
    { ...segment(15, -9, -4, 1), branchId: 'spur' },
  ],
  chambers: [
    {
      id: 'hall',
      center: [0, -10, -4],
      height: 6,
      rx: 5,
      rz: 5,
      skylight: 0,
      pillars: 'masonry',
    },
  ],
};

const settlement: WorldCompiledSettlement = {
  name: 'test',
  at: [2, -3],
  radius: 8,
  safeZone: 0,
  padElevation: 17,
  placements: [
    {
      structure: 'test',
      settlement: 'test',
      alias: 'cellar',
      footprint: [4, 2],
      padElevation: 17,
      maxClearanceDelta: 0,
      position: [2, 17, -3],
      facingDeg: 0,
      subterraneanVolumes: [
        {
          alias: 'cellar',
          center: [2, -3],
          facingDeg: 45,
          halfExtents: [4, 1],
          minY: -20,
          maxY: -16,
        },
      ],
    },
  ],
};

const compileBase = () =>
  compileTestWorld(
    parseWorldSource(
      `ashfox 1
world subcuts {
  terrain {
    size = 64u; chunk_size = 32u; streaming = true; sea_level = -10;
    hydrology { rivers = 0; lakes = false; }
  }
  region plain { at = (0, 0); radius = 44; elevation = 17; landform = continent; climate = temperate; }
}`,
      'subcuts.ashfox',
    ),
  );
const base = compileBase();
const product: WorldProduct = {
  ...base,
  caves: [cave],
  settlements: [settlement],
};

const digestSamples = (world: WorldProduct): string => {
  const hash = createHash('sha256');
  for (const step of [1, 2, 4]) {
    for (let z = -10; z <= 2; z += 0.25) {
      for (let x = -10; x <= 17; x += 0.25) {
        hash.update(JSON.stringify(collectVaultCutsAtPoint(world, x, z, step)));
        hash.update(JSON.stringify(collectMergedCaveAndBasementIntervals(world, x, z, step)));
      }
    }
  }
  return hash.digest('hex');
};

const digestChunk = (chunk: WorldChunkArtifact): string => {
  assert.ok(chunk.subBinBytes);
  return createHash('sha256')
    .update(chunk.glbBytes)
    .update(chunk.metaJson)
    .update(chunk.subBinBytes)
    .digest('hex');
};

// Recorded with the exhaustive sampler, including the two chunks on either side of x = 0.
assert.equal(
  digestSamples(product),
  'b6bd10756b5385b39eaaa4736ada52f745b43d1e38034d05d4b925e78947d7db',
);
// Recompile the world and build neighboring chunks in reverse order to check
// byte stability with fresh world-owned caches and different traversal order.
const chunks = [0, 1].map((cx) => buildWorldChunkArtifact(product, cx, 0));
const repeatedProduct: WorldProduct = {
  ...compileBase(),
  caves: [cave],
  settlements: [settlement],
};
const repeatedChunks = [1, 0]
  .map((cx) => buildWorldChunkArtifact(repeatedProduct, cx, 0))
  .reverse();
for (const [i, chunk] of chunks.entries()) {
  const repeated = repeatedChunks[i]!;
  assert.equal(Buffer.compare(chunk.glbBytes, repeated.glbBytes), 0, 'GLB bytes');
  assert.equal(Buffer.compare(chunk.heightBinBytes, repeated.heightBinBytes), 0, 'height bytes');
  assert.equal(Buffer.compare(chunk.navBinBytes, repeated.navBinBytes), 0, 'nav bytes');
  assert.ok(chunk.subBinBytes && repeated.subBinBytes);
  assert.equal(Buffer.compare(chunk.subBinBytes, repeated.subBinBytes), 0, 'subterranean bytes');
  assert.ok(chunk.metaJson === repeated.metaJson, 'metadata bytes');
  const doc = parseGlbContainer<GltfDocument>(chunk.glbBytes)?.gltf;
  assert.ok(doc?.meshes && doc.materials && doc.accessors);
  const { meshes, materials, accessors } = doc;
  const waterPrimitives = meshes
    .flatMap((mesh) => mesh.primitives)
    .filter(
      (prim) => prim.material !== undefined && materials[prim.material]?.name === 'world_water',
    );
  assert.equal(waterPrimitives.length, 3, 'water in all three LODs');
  for (const [lod, { attributes }] of waterPrimitives.entries()) {
    for (const key of ['_SKY_ACCESS', '_SKY_EXPOSURE'] as const) {
      const index = attributes[key];
      // The fully exposed coarsest water primitive in chunk 1 needs no sky streams.
      if (i === 1 && lod === 2) {
        assert.equal(index, undefined, key);
        continue;
      }
      assert.ok(index !== undefined, key);
      const accessor = accessors[index]!;
      assert.equal(accessor.count, accessors[attributes.POSITION]!.count);
      assert.equal(accessor.componentType, 5121);
      assert.equal(accessor.normalized, true);
    }
  }
}
// Grass-side relief uses the full soil depth (0.02m) in the serialized POM array.
// Additive _LIGHT_BAKE follows greedy geometry and meshopt remapping without light splits (#688).
// Canonical surface layers add terrain material extras to each chunk GLB (#796).
// Sheltered water now serializes separate cave sky access and above-ground rain exposure.
assert.deepEqual(chunks.map(digestChunk), [
  '821e8600038859718756b0c335598741612f1a58dfbd1dd6e44d3dff0a9695a3',
  '5348a46c84e526dc41d3b02439a4523e67e9634fc52d65097a675358c6849a7e',
]);

const trackReads = <T, K extends keyof T>(value: T, key: K, onRead: () => void): T => {
  const stored = value[key];
  Object.defineProperty(value, key, {
    get: () => {
      onRead();
      return stored;
    },
  });
  return value;
};

const measureSamples = (distantCount: number) => {
  const reads = { segment: 0, chamber: 0, basement: 0, portal: 0 };
  const makeCave = (offset: number): WorldCompiledCave => {
    const portals = [0, 200].map((distance) =>
      trackReads(
        {
          ...cave.portals[0]!,
          position: [offset + distance - 1, 0, -4] as const,
        },
        'radius',
        () => {
          reads.portal += 1;
        },
      ),
    );
    const segments = [-8, 8, -6].map((x) =>
      trackReads(segment(x + offset, 0, -4, 1), 'radius', () => {
        reads.segment += 1;
      }),
    );
    const chambers = [
      trackReads({ ...cave.chambers[0]!, center: [offset, -10, -4] as const }, 'rx', () => {
        reads.chamber += 1;
      }),
    ];
    return { ...cave, segments, chambers, portals };
  };
  const placement = settlement.placements[0]!;
  const sites = Array.from({ length: distantCount + 1 }, (_, i) => {
    const offset = i * 96;
    const volume = trackReads(
      { ...placement.subterraneanVolumes![0]!, center: [offset, -4] as const },
      'halfExtents',
      () => {
        reads.basement += 1;
      },
    );
    return {
      cave: makeCave(offset),
      placement: { ...placement, subterraneanVolumes: [volume] },
    };
  });
  const world: WorldProduct = {
    ...base,
    caves: sites.map((site) => site.cave),
    settlements: [{ ...settlement, placements: sites.map((site) => site.placement) }],
  };
  const index = subterraneanIndex(world);
  Object.assign(reads, { segment: 0, chamber: 0, basement: 0, portal: 0 });
  const fine = collectMergedCaveAndBasementIntervals(world, 0, -4);
  const coarse = collectVaultCutsAtPoint(world, 0, -2, 4);
  assert.equal(subterraneanIndex(world), index);
  assert.deepEqual(collectMergedCaveAndBasementIntervals(world, 0, 48, 4), []);
  return { fine, coarse, reads };
};

const local = measureSamples(0);
assert.deepEqual(local.fine, [
  [-20, -16],
  [-10, -4],
  [0, 5],
]);
assert.equal(local.coarse.filter((cut) => cut.isPortal).length, 2);
assert.deepEqual(local.reads, {
  segment: 8,
  chamber: 6,
  basement: 2,
  portal: 1,
});
assert.deepEqual(measureSamples(512), local);

const wide: WorldCompiledCave = {
  ...cave,
  segments: [],
  portals: [],
  chambers: [{ ...cave.chambers[0]!, center: [0, -30, -4], rx: 1e12, rz: 1e12 }],
};
assert.deepEqual(
  collectVaultCutsAtPoint({ ...base, caves: [wide, cave, wide] }, 0, -4).map((cut) => cut.floorY),
  [-30, 0, -10, -30],
);
