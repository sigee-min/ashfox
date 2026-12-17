import { testBridgeProfiles } from '../support/look';
import { checkCaveColumns } from './cavecolumns';
import { checkSubSampling } from './subsampling';
import { encodeChunkSubBin } from '../../src/export/targets/gltf/world/worldSubSidecar';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { detectCenoteWaterfalls } from '../../src/compiler/world/subterranean';
import { compileTestCaves } from '../support/look';
import { createWaterMeshBuffers } from '../../src/export/targets/gltf/world/worldSkyExposure';
import { emitSubterraneanWater } from '../../src/export/targets/gltf/world/worldSubWater';
import {
  type CascadeImpactSegment,
  emitWaterfallChutes,
} from '../../src/export/targets/gltf/world/worldWaterCasc';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type {
  WorldCaveSegment,
  WorldCompiledCave,
  WorldCompiledSettlement,
  WorldProduct,
} from '../../src/compiler/world/contract';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import {
  collectMergedCaveAndBasementIntervals,
  visitCutsAtPoint,
} from '../../src/export/targets/gltf/world/worldSubCuts';
import { subterraneanIndex } from '../../src/export/targets/gltf/world/worldSubIndex';
import {
  buildWorldChunkArtifact,
  type WorldChunkArtifact,
} from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import { compileTestWorld } from '../support/world';
import {
  queryChunkWetExposure,
  SCATTER_WET_PROBE_Y,
} from '../../../../packages/library/sdk/spec/wetness';
import { decodeAshfoxSubSpans } from '../../../../packages/library/sdk/three/core/worldSubQuery';
import { parseGlb, readAccessor } from '../program/blockglb';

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
  section: testBridgeProfiles.cave('test.ashfox', 'masonry_vault').value,
  lighting: 'lantern',
  connectRoads: true,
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
    { ...segment(-8, 0, -4, 1), waterLevel: 2 },
    { ...segment(8, 0, -4, 1), roadSurface: 'dirt', waterLevel: 2 },
    { ...segment(12, -9, -4, 1), breakBefore: true, branchId: 'spur', waterLevel: -7 },
    { ...segment(15, -9, -4, 1), branchId: 'spur', waterLevel: -7 },
  ],
  chambers: [
    {
      id: 'hall',
      waterLevel: -8,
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

const sampleVaults = (world: WorldProduct, x: number, z: number, step = 1) => {
  const cuts: Parameters<Parameters<typeof visitCutsAtPoint>[4]>[0][] = [];
  visitCutsAtPoint(world, x, z, step, (cut) => cuts.push(cut));
  return cuts;
};

const digestSamples = (world: WorldProduct): string => {
  const hash = createHash('sha256');
  for (const step of [1, 2, 4]) {
    for (let z = -10; z <= 2; z += 0.25) {
      for (let x = -10; x <= 17; x += 0.25) {
        hash.update(JSON.stringify(sampleVaults(world, x, z, step)));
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

// Cuts contain geometry and portal state. Surface slots are assigned during packing.
// Recorded with the exhaustive sampler, including the two chunks on either side of x = 0.
assert.equal(
  digestSamples(product),
  'b30aa3143cf682233e3017bbf1929f39fc268d0a48e68640421b5c1bb2eecf63',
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
assert.deepEqual(
  product.water.map(({ id, kind }) => ({ id, kind })),
  [{ id: 'sea', kind: 'ocean' }],
);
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
  // All water tiers sample flooded cuts on the LOD0 lattice before surface simplification.
  const decoded = parseGlb(chunk.glbBytes);
  for (const [lod, { attributes }] of waterPrimitives.entries()) {
    const index = attributes._SKY_EDGE;
    assert.ok(index !== undefined, '_SKY_EDGE');
    const accessor = accessors[index]!;
    assert.equal(accessor.count, accessors[attributes.POSITION]!.count);
    assert.equal(accessor.type, 'VEC4');
    assert.equal(accessor.componentType, 5121);
    assert.equal(accessor.normalized, true);
    const sky = readAccessor(decoded.doc, decoded.bin, index);
    assert.ok(
      sky.some((value, j) => j % 4 === 0 && value < 1),
      `sheltered water in LOD${lod}`,
    );
  }
  const waterMaterials = materials.filter((mat) => mat.extras?.ashfoxWater);
  assert.ok(waterMaterials.length);
  for (const mat of waterMaterials) {
    assert.deepEqual(mat.extras?.ashfoxWater, {
      bodyIndex: 0,
      flowSpeed: DEFAULT_ASHFOX_SETTINGS.water.flowSpeed,
    });
  }
}
// Grass-side relief uses the full soil depth (0.02m) in the serialized POM array.
// Exact-affine `_LIGHT_ST` splits and compatible AO runs (#692) change the terrain GLB layout.
// Canonical surface layers add terrain material extras to each chunk GLB (#796).
// Sheltered water now serializes separate cave sky access and above-ground rain exposure.
// Water materials carry only the resolved body index and flow speed (#1174).
// Mixed-LOD seam skirts add terrain faces to both chunk GLBs (#1300).
// One-sided boundary normals change the terrain in both chunks.
// The lower chamber now carries its own pool instead of borrowing the tunnel level.
// Terrain stores sky and edges alongside packed lighting and extents in two 4-byte views.
// Meshopt groups triangles by face data before reordering vertices (#797).
// Both GLBs now carry _WATER_MOTION and retain flooded cuts through LOD2.
// Each GLB packs its own surface registry before mesh compression.
assert.deepEqual(
  chunks.map((chunk) => chunk.surfaceIds.length),
  [8, 10],
);
// Direct write-time water quantization removes post-hoc bufferView reordering (#2653).
assert.deepEqual(chunks.map(digestChunk), [
  '4190e0291e1a3dad4dc8ff87b6787cfcd6ab042bb577bcacdf07a8ed43c9a2b8',
  'f87e72d92e73b28bc6844060c38b29977712d38481025784734e2d234adb88cc',
]);

// A coalesced prop in an emitted subterranean span uses the very ASUB bytes delivered to runtime.
{
  const existing = decodeAshfoxSubSpans(chunks[1]!.subBinBytes)!;
  assert.ok(existing);
  const cell = [...existing.byCell.entries()].find(([, spans]) =>
    spans.some((span) => span.floorY < -5),
  );
  assert.ok(cell, 'fixture exports an underground ASUB span');
  const [index, spans] = cell;
  const span = spans.find((candidate) => candidate.floorY < -5)!;
  const step = product.heightfield.chunkSize / existing.subRes;
  const x = ((index % existing.subRes) + 0.5) * step;
  const z = -product.heightfield.chunkSize + (Math.floor(index / existing.subRes) + 0.5) * step;
  const y = (span.floorY + span.ceilingY) * 0.5 - SCATTER_WET_PROBE_Y;
  const submerged: WorldProduct = {
    ...product,
    scatters: [
      {
        scatterName: 'cellar_prop',
        asset: 'village_crates',
        position: [x, y, z],
        scale: 0.6,
        rotationY: Math.PI / 3,
        biome: 'temperate_grass',
      },
    ],
  };
  const chunk = buildWorldChunkArtifact(submerged, 1, 0);
  const subData = decodeAshfoxSubSpans(chunk.subBinBytes);
  assert.ok(subData);
  const partition = submerged.heightfield;
  const runtimeChunk = { cx: 1, cz: 0, boxColliders: chunk.meta.boxColliders ?? [], subData };
  const exposure = queryChunkWetExposure(runtimeChunk, partition, x, y + SCATTER_WET_PROBE_Y, z);
  assert.equal(exposure, 0, 'ASUB span shelters the prop');
  const { doc, bin } = parseGlb(chunk.glbBytes);
  const node = doc.nodes.find((n) => n.name?.endsWith('_LOD0_scatter'))!;
  assert.ok(node);
  const uv = readAccessor(doc, bin, doc.meshes[node.mesh!]!.primitives[0]!.attributes.TEXCOORD_1!);
  assert.ok(
    uv.every((v, i) => v === (i % 2 ? 0 : exposure)),
    'exported and runtime subterranean scatter masks agree',
  );
}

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
  const coarse = sampleVaults(world, 0, -2, 4);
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
  sampleVaults({ ...base, caves: [wide, cave, wide] }, 0, -4).map((cut) => cut.floorY),
  [-30, 0, -10, -30],
);

const waterVertices = (world: WorldProduct, x: number) => {
  const buf = createWaterMeshBuffers(false);
  emitSubterraneanWater({ product: world, originX: x - 0.5, originZ: -0.5, n: 1, stepM: 1 }, buf);
  return buf.positions.filter((_, i) => i % 3 === 1);
};

const testLocalPools = (): void => {
  const source = parseWorldSource(
    `ashfox 1
 world local_pools {
 terrain { size = 64u; chunk_size = 32u; }
 cave pool { entrance = (-12,0,0); path = (0,0,0); height = 4; water_level = 10;
 chamber well { at = (0,0,0); size = (6,6,6); skylight = 2; }
 }
 }`,
    'local_pools.ashfox',
  );
  const { caves } = compileTestCaves(source, new Float32Array(65 ** 2).fill(20), 65, 64, 1);
  const waterfalls = detectCenoteWaterfalls(
    caves,
    [{ id: 'rim', points: [[2, 7.5, 0]], maxFlow: 1, width: 2 }],
    new Float32Array(65 ** 2).fill(NaN),
    65,
    64,
  );
  const world = { ...base, caves, waterfalls };
  assert.equal(caves[0]!.chambers[0]!.waterLevel, 4.5);
  const manifest = JSON.parse(
    buildWorldManifestJson(
      world,
      chunks.map((chunk) => chunk.meta),
      false,
      [],
    ),
  );
  assert.equal(Object.hasOwn(manifest.caves[0], 'waterLevel'), false);
  assert.equal(manifest.caves[0].chambers[0].waterLevel, 4.5);
  assert.deepEqual(waterVertices(world, 0), [4.5, 4.5, 4.5, 4.5]);
  assert.equal(waterfalls.length, 1);
  assert.equal(waterfalls[0]!.bottom[1], 4.5);
  assert.equal(waterfalls[0]!.drop, 3);
  const chute = createWaterMeshBuffers(false);
  const impacts: CascadeImpactSegment[] = [];
  emitWaterfallChutes(world, -8, -8, 16, 1, chute, impacts);
  assert.deepEqual(
    impacts.map((hit) => hit.lo),
    [4.5],
  );
  // The chute crosses the pool surface and ends slightly submerged.
  const ys = chute.positions.filter((_, i) => i % 3 === 1);
  assert.ok(Math.min(...ys) < 4.5 && Math.min(...ys) > 4 && Math.max(...ys) === 7.5);
  assert.deepEqual(waterVertices(world, -12), [2.5, 2.5, 2.5, 2.5]);
  const samples = [
    { ...segment(0, 0, 0, 2), waterLevel: 3.5 },
    { ...segment(1, 0, 0, 2), height: 4, ceilingY: 4, waterLevel: 2.5 },
    segment(2, 0, 0, 2),
  ];
  const adjacent = { ...base, caves: [{ ...cave, chambers: [], segments: samples }] };
  assert.deepEqual(waterVertices(adjacent, 0), Array(4).fill(3.5));
  assert.deepEqual(waterVertices(adjacent, 1), Array(4).fill(2.5));
  assert.deepEqual(waterVertices(adjacent, 2), []);
  assert.deepEqual(waterVertices({ ...base, caves: [] }, 0), []);
};
testLocalPools();

// Compare a budgeted, full-width flooded cut to the same two authored endpoints.
const testWidePassage = () => {
  const parsed = parseWorldSource(
    `ashfox 1
world wide {
 terrain { size = 64u; chunk_size = 32u; }
 cave vault { entrance = (0,0,0); path = (1,0,0); radius = 64; height = 5; water_level = 2; profile = masonry_vault; }
}`,
    'wide.ashfox',
  );
  const { caves } = compileTestCaves(parsed, new Float32Array(65 ** 2).fill(20), 65, 64, 1);
  const actual = { ...base, caves };
  const reference = {
    ...base,
    caves: [
      { ...caves[0]!, segments: [0, 1].map((x) => ({ ...segment(x, 0, 0, 64), waterLevel: 2 })) },
    ],
  };
  for (const x of [-16, 16]) {
    assert.deepEqual(sampleVaults(actual, x, 0), sampleVaults(reference, x, 0));
    assert.deepEqual(waterVertices(actual, x), [2, 2, 2, 2]);
  }
  const encode = (world: WorldProduct) => encodeChunkSubBin(world, -32, -32);
  const spans = encode(actual);
  assert.ok(spans && spans.spanCount > 0);
  assert.deepEqual(spans, encode(reference));
};
testWidePassage();

checkSubSampling(product);

checkCaveColumns(base, cave);
