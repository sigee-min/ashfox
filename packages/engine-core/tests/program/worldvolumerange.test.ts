import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseWorldSource } from '../../src';
import type {
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldProduct,
  WorldStructureRef,
} from '../../src/compiler/world/contract';
import { resolveTowerStack } from '../../src/compiler/world/village/towerStack';
import {
  stampHorizonVolumeSkylines,
  stampWorldArchBlocks,
} from '../../src/export/targets/gltf/world/worldArchBlocks';
import {
  getLayerWorld,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { buildTowerProxyMesh } from '../../src/export/targets/gltf/world/worldTowerProxy';
import { testWorldKits } from '../support/world';
import { compileWithStdLook } from '../support/look';

const file = 'volume_range.ashfox';
const base = compileWithStdLook(
  parseWorldSource(
    `ashfox 1
world volume_range {
  terrain { size = 128u; chunk_size = 32u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 80; elevation = 24; climate = temperate; }
}`,
    file,
  ),
  { structures: new Map(), file },
);

// A #503 tower: a podium wider than its shaft, the shaft anchored off-centre, 14 shaft floors and
// a crown topping out at y = 224. Rotated 90 degrees, every module spans the x = 0 chunk seam.
const modules: Record<string, WorldStructureRef> = {
  podium: { id: 'podium', size: [4, 8, 8] },
  shaft: { id: 'shaft', size: [2, 8, 8] },
  crown: { id: 'crown', size: [2, 8, 8] },
};
const pos = { offset: 0, line: 1, column: 1 };
const tower = resolveTowerStack(
  { shaft: 'shaft', floors: 14, crown: 'crown', anchor: 2, span: { start: pos, end: pos } },
  modules.podium!,
  new Map(Object.entries(modules)),
  file,
);
assert.notEqual(tower.frame.offsetX, 0, 'the shaft frame is anchored off the podium centre');

const placement: WorldCompiledPlacement = {
  settlement: 'boundary',
  alias: 'podium',
  structure: 'podium',
  position: [3, 96, -16],
  facingDeg: 90,
  footprint: [4, 8],
  padElevation: 96,
  maxClearanceDelta: 0,
  stack: { levels: tower.levels, frame: tower.frame },
  subterraneanVolumes: [
    {
      alias: 'offset_basement',
      center: [-15, -16],
      facingDeg: 90,
      halfExtents: [1, 3],
      minY: -112,
      maxY: -96,
    },
  ],
};

const kits = testWorldKits();
const haloKits = [
  { structure: 'fort_bastion_tower', x: -32, edgeX: -33, baseY: 250 },
  { structure: 'fort_gatehouse', x: 0, edgeX: 32, baseY: 270 },
].map(({ structure, x, edgeX, baseY }) => {
  const [width, height, depth] = kits.get(structure)!.size;
  const center = edgeX < x ? edgeX + 1 - width / 2 : edgeX + width / 2;
  const kit = {
    structure,
    position: [center, baseY, -15.5] as const,
    facingDeg: 0 as const,
    footprint: [width, depth] as const,
  };
  return { x, edgeX, baseY, kitTopY: baseY + height, kit };
});

const settlement: WorldCompiledSettlement = {
  name: 'boundary',
  at: [0, -16],
  radius: 24,
  safeZone: 0,
  padElevation: 96,
  placements: [placement],
  village: {
    plan: 'grid',
    center: 'none',
    dressing: 'low',
    plazaCenter: [0, -16],
    plazaRadius: 0,
    plazaElevation: 96,
    lanes: [],
    plinths: [],
    props: [],
    exclusionMasks: [],
    fortification: {
      perimeter: [],
      wallSegments: [],
      towers: [
        {
          id: 'halo_tower',
          pos: [-35.1, -16],
          baseY: 96,
          topY: 260,
          radius: 0.75,
          kind: 'corner',
        },
      ],
      gatehouses: [
        {
          id: 'halo_gate',
          roadName: 'road',
          pos: [35.3, -16],
          facingDeg: 90,
          portalWidth: 2,
          baseY: 96,
          topY: 280,
        },
      ],
      kit: haloKits.map(({ kit }) => kit),
    },
  },
};

const world: WorldProduct = {
  ...base,
  settlements: [settlement],
  structures: { ...modules, ...Object.fromEntries(kits) },
};

const volumeAt = (product: WorldProduct, x: number, z: number, step = 1): ChunkVoxelVolume => {
  const n = product.heightfield.chunkSize / step;
  const scratch = ensureChunkColumnScratch(null, (n + 2) ** 2);
  fillChunkColumnScratch(product, x, z, step, n, scratch);
  return buildChunkVoxelVolume(product, scratch, x, z, n, step);
};

const allocation = (vol: ChunkVoxelVolume) => ({
  minY: vol.minY,
  height: vol.height,
  layers: vol.layers.byteLength,
  skyLight: vol.skyLight.byteLength,
  opaqueBits: vol.opaqueBits.byteLength,
});

for (const step of [1, 4]) {
  for (const [x, z] of [
    [0, 32],
    [32, 32],
  ] as const) {
    assert.deepEqual(
      allocation(volumeAt(world, x, z, step)),
      allocation(volumeAt(base, x, z, step)),
      `distant chunk (${x}, ${z}) at step ${step}`,
    );
  }

  const placementWorld = { ...world, settlements: [{ ...settlement, village: undefined }] };
  const left = volumeAt(placementWorld, -32, -32, step);
  const right = volumeAt(placementWorld, 0, -32, step);
  assert.ok(left.minY <= -114, 'the offset basement expands the intersecting chunk downward');
  assert.equal(right.minY, volumeAt(base, 0, -32, step).minY, 'the offset basement stays local');

  // Stacked towers read in the horizon only as the far-field tower proxy (#503).
  assert.equal(buildTowerProxyMesh(placementWorld)?.towers, 1, 'one horizon tower proxy');
  for (const volume of [left, right]) {
    assert.ok(volume.minY + volume.height * step > 224, 'rotated tower expands both seam chunks');
    const layers = volume.layers.slice();
    stampHorizonVolumeSkylines(volume, placementWorld);
    assert.deepEqual(volume.layers, layers, 'the stacked tower paints no horizon skyline');
  }
}

// A fort kit stamp whose footprint reaches the halo raises that chunk's top to the kit top, and
// stamps its blocks into the halo column.
for (const { x, edgeX, baseY, kitTopY } of haloKits) {
  const volume = volumeAt(world, x, -32);
  assert.equal(
    volume.minY + volume.height,
    kitTopY + 3,
    'a fort kit footprint reaching the halo expands the chunk top',
  );
  stampWorldArchBlocks(volume, world);
  let haloBlocks = 0;
  for (let y = baseY; y < kitTopY; y += 1) {
    for (let z = -19; z <= -13; z += 1)
      if (getLayerWorld(volume, edgeX, y, z) !== 0) haloBlocks += 1;
  }
  assert.ok(haloBlocks > 0, `the fort kit stamps the halo column x = ${edgeX}`);
}

const chunkHash = (product: WorldProduct) =>
  createHash('sha256')
    .update(buildWorldChunkArtifact(product, 2, 3).glbBytes)
    .digest('hex');
assert.equal(chunkHash(world), chunkHash(base), 'the distant chunk GLB stays byte-identical');
