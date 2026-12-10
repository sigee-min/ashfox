import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compileWorld, parseWorldSource } from '../../src';
import type {
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldProduct,
} from '../../src/compiler/world/contract';
import {
  stampHorizonVolumeSkylines,
  stampWorldArchBlocks,
} from '../../src/export/targets/gltf/world/worldArchBlocks';
import { resolveAnyTileLayer } from '../../src/export/targets/gltf/world/worldAtlas';
import {
  buildChunkVoxelVolume,
  getLayerWorld,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';

const file = 'volume_range.ashfox';
const base = compileWorld(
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

const placement: WorldCompiledPlacement = {
  settlement: 'boundary',
  alias: 'podium',
  structure: 'podium',
  position: [3, 96, -16],
  facingDeg: 90,
  footprint: [2, 8],
  padElevation: 96,
  maxClearanceDelta: 0,
  stack: [{ structure: 'crown', yOffset: 120 }],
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
    },
  },
};

const world: WorldProduct = {
  ...base,
  settlements: [settlement],
  structures: {
    podium: { id: 'podium', size: [2, 8, 8] },
    crown: { id: 'crown', size: [2, 8, 8] },
  },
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

  const skylineLayer = resolveAnyTileLayer('arch_stone_brick');
  for (const volume of [left, right]) {
    assert.ok(volume.minY + volume.height * step > 224, 'rotated tower expands both seam chunks');
    stampHorizonVolumeSkylines(volume, placementWorld);
    assert.equal(getLayerWorld(volume, volume === left ? -1 : 0, 223, -16), skylineLayer);
  }
}

for (const [x, edgeX, topY] of [
  [-32, -33, 260],
  [0, 32, 280],
] as const) {
  const volume = volumeAt(world, x, -32);
  assert.equal(
    volume.minY + volume.height,
    topY + 5,
    'rounded fortification footprint reaches the halo',
  );
  stampWorldArchBlocks(volume, world);
  assert.equal(
    getLayerWorld(volume, edgeX, topY - 1, -16),
    resolveAnyTileLayer('arch_stone_brick'),
  );
}

const chunkHash = (product: WorldProduct) =>
  createHash('sha256')
    .update(buildWorldChunkArtifact(product, 2, 3).glbBytes)
    .digest('hex');
assert.equal(chunkHash(world), chunkHash(base), 'the distant chunk GLB stays byte-identical');
