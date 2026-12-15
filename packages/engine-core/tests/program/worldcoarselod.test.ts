import { surfaceWorld } from '../support/worldsurfaces';
import { appendOuterHorizonRings } from '../../src/export/targets/gltf/world/worldLodRing';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { WorldProduct } from '../../src/compiler/world';
import {
  ensureChunkColumnScratch,
  lodColumnHeight,
} from '../../src/export/targets/gltf/world/worldColumns';
import {
  resolveCoarseFeatureSampling,
  stageCoarseFeatures,
} from '../../src/export/targets/gltf/world/worldCoarseFeatures';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  fillDownsampledColumnScratch,
  type RegionDownsample,
} from '../../src/export/targets/gltf/world/worldPyramid';
import { parseWorldSource } from '../../src/project/world';
import { chunkTerrainMesh } from './blockglb';
import { borderFaces, seamHoles, type ChunkBorder } from './blockseam';
import { compileWithStdLook } from '../support/look';

const world = compileWithStdLook(
  parseWorldSource(
    `ashfox 1
world coarse_seam {
  terrain { size = 128u; chunk_size = 64u; seed = 9; }
  region isle { landform = island; at = (0, 0); radius = 60; elevation = 24; climate = temperate; }
}`,
    'coarse_seam.ashfox',
  ),
);

const outerSlot = ({ profiles, surfaces }: ReturnType<typeof surfaceWorld>, altitude: number) => {
  const hf = world.heightfield;
  const owner: WorldProduct = {
    ...world,
    surfaces,
    heightfield: {
      ...hf,
      heights: new Float32Array(hf.heights.length).fill(20),
      oceanFloor: 20,
      seaLevel: 20 - altitude,
      biomes: new Uint8Array(hf.biomes.length),
      biomeProfiles: profiles.biomes,
      climateProfiles: profiles.climates,
      primaryClimate: profiles.primary,
      roadBindings: profiles.roadBindings,
    },
  };
  const dst: Parameters<typeof appendOuterHorizonRings>[1] = {
    positions: [],
    normals: [],
    indices: [],
    entries: [],
    water: { ...createTerrainMeshBuffers(), colors: [], depth: [], cascade: [] },
  };
  appendOuterHorizonRings(owner, dst);
  const vertex = dst.positions.findIndex(
    (x, i) => i % 3 === 0 && x === -80 && dst.positions[i + 2] === 0 && dst.normals[i + 1] === 1,
  );
  assert.ok(vertex >= 0);
  assert.equal(dst.positions[vertex + 1], 20);
  return { slot: dst.entries[vertex / 3], index: sourceTable(owner).index };
};
const coast = surfaceWorld('bay');
const inland = surfaceWorld('lake', (s) => s.replaceAll('shore = beach_sand;', ''));
const alternate = surfaceWorld('delta', (s) =>
  s
    .replace('primary = TemperateClimate;', 'primary = TundraClimate;')
    .replace('shore = beach_sand;', 'shore = temperate_grass;'),
);
for (const [fixture, alt, tile] of [
  [coast, -1, 'riverbed_pebble'],
  [coast, -0.99, 'sand_bay'],
  [coast, 1, 'sand_bay'],
  [inland, 1, 'riverbed_pebble'],
  [alternate, 1, 'grass_top'],
  [coast, 2.5, 'sand_bay'],
] as const) {
  const { slot, index } = outerSlot(fixture, alt);
  assert.equal(slot, index(tile));
}
const above = outerSlot(coast, 2.51);
assert.notEqual(above.slot, above.index('sand_bay'));

const bridgeZ = -24;
const bridgeY =
  Math.max(
    ...[-3, -2, -1, 0, 1, 2].map((x) =>
      lodColumnHeight(world.heightfield, x + 0.5, bridgeZ + 0.5, 1),
    ),
  ) + 1;
const product: WorldProduct = {
  ...world,
  civilBlocks: [-3, -2, -1, 0, 1, 2].map((x) => ({
    x,
    z: bridgeZ,
    y: bridgeY,
    tile: 'stone_brick',
    shape: 'slab',
    facing: 0,
    kind: 'gatehouse',
  })),
};

const signature = (mesh: ReturnType<typeof buildVoxelRegionMesh>) =>
  createHash('sha256').update(JSON.stringify(mesh)).digest('hex');

const assertLodRegion = (requestedStep: number, mode: RegionDownsample['mode']): void => {
  const n = Math.round(64 / requestedStep);
  const step = 64 / n;
  const downsample: RegionDownsample = { baseStepM: 1, layerM: requestedStep, mode };
  for (const x of [-64, 0]) {
    const z = -64;
    const columns = ensureChunkColumnScratch(null, (n + 2) ** 2);
    fillDownsampledColumnScratch(product, x, z, step, n, downsample, columns);
    const sampling = resolveCoarseFeatureSampling(downsample, step, n);
    const staged = stageCoarseFeatures(product, columns, x, z, n, step, downsample, sampling);
    const expectedKind = mode === 'min' ? 'horizon' : 'chunk';
    assert.equal(staged.kind, expectedKind);
    const plain = stageCoarseFeatures(world, columns, x, z, n, step, downsample, sampling).volume;
    assert.equal(staged.volume.n, n);
    assert.equal(staged.volume.originX + n * staged.volume.stepM, x + 64);
    assert.ok(
      staged.volume.layers.some((layer, i) => layer !== plain.layers[i]),
      `civil gatehouse masonry survives ${requestedStep}m ${mode} at both sides of the seam`,
    );
    assert.ok(
      staged.volume.skyLight.every((light) => light >= 56) &&
        staged.volume.skyLight.some((light) => light > 56),
      'coarse lighting is propagated across interior and boundary columns',
    );
  }

  const buildPair = (owner: WorldProduct) =>
    [-64, 0].map((x) =>
      signature(buildVoxelRegionMesh(owner, x, -64, 64, requestedStep, { downsample })),
    );
  const cold = { ...product };
  const bytes = buildPair(cold);
  assert.deepEqual(buildPair(cold), bytes, 'warm feature indexes preserve mesh buffers');
  assert.deepEqual(buildPair({ ...product }), bytes, 'fresh feature indexes preserve mesh buffers');
  assert.notDeepEqual(buildPair(world), bytes);
};

// Exact pooling at LOD1 and LOD2, direct stamping at a fractional fitted step, and the horizon.
assertLodRegion(2, 'ceilMax');
assertLodRegion(4, 'ceilMax');
assertLodRegion(5, 'ceilMax');
assertLodRegion(8, 'min');

const chunkBytes = (owner: WorldProduct) =>
  [0, 1].map((x) => buildWorldChunkArtifact(owner, x, 0).glbBytes);
const cold = { ...product };
const coldGlbs = chunkBytes(cold);
assert.deepEqual(chunkBytes(cold), coldGlbs, 'warm indexes preserve adjacent chunk GLBs');
assert.deepEqual(
  chunkBytes({ ...product }),
  coldGlbs,
  'fresh indexes preserve adjacent chunk GLBs',
);

const border: ChunkBorder = { axis: 0, plane: 0, lo: -64, hi: 0 };
const lods = [0, 1, 2] as const;
const [west, east] = coldGlbs;
const left = lods.map((lod) => borderFaces(chunkTerrainMesh(west!, 0, 0, lod), border));
const right = lods.map((lod) => borderFaces(chunkTerrainMesh(east!, 1, 0, lod), border));
for (const lod of lods) {
  assert.equal(seamHoles(left[lod]!, right[lod]!, border).holeM, 0, `LOD${lod} seam`);
}
