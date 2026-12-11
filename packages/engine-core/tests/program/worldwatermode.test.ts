import assert from 'node:assert/strict';
import {
  columnGridIndex,
  ensureChunkColumnScratch,
  WATER_FLUSH_OFFSET,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import {
  fillDownsampledColumnScratch,
  sampleDownsampledWaterColumn,
  type RegionDownsample,
} from '../../src/export/targets/gltf/world/worldPyramid';
import { parseWorldSource } from '../../src/project/world';
import { worldHorizonStep } from '../../src/project/world/limits';
import { decodePrimitive, parseGlb } from './blockglb';
import { compileWithStdLook } from '../support/look';

const world = compileWithStdLook(
  parseWorldSource(
    `ashfox 1
world coarse_water {
  terrain { size = 128u; chunk_size = 64u; chunk_quads = 64; seed = 9; }
  region basin { landform = basin; at = (0, 0); radius = 60; elevation = -12; climate = temperate; }
}`,
    'coarse_water.ashfox',
  ),
);

const dry = -1e6;
const bed = -12;
const step = worldHorizonStep(world.heightfield.size);
const origin = -step;
const side = 3;
const cases = [
  { rows: [], winner: dry },
  { rows: [1], winner: 1 },
  { rows: [9, 9, 3, 3, 3, 3, 3, 3], winner: 3 },
  { rows: [2, 2, 2, 2, 5, 5, 5, 5], winner: 5 },
  { rows: [5, 5, 5, 5, 2, 2, 2, 2], winner: 5 },
  { rows: [], winner: dry },
  { rows: [], winner: dry },
  { rows: [], winner: dry },
  { rows: [], winner: dry },
] as const;

const cellOrigin = (i: number) =>
  [origin + (i % side) * step, origin + Math.floor(i / side) * step] as const;

const hf = {
  ...world.heightfield,
  heights: new Float32Array(world.heightfield.heights.length).fill(bed),
  waterLevel: new Float32Array(world.heightfield.waterLevel.length).fill(dry),
};
// Each row is eight LOD0 columns. The fixture straddles both chunk seams.
for (const [i, { rows }] of cases.entries()) {
  if (rows.length === 0) continue;
  const [ox, oz] = cellOrigin(i);
  for (let z = 0; z < step; z += 1) {
    const level = rows[z % rows.length]!;
    for (let x = 0; x < step; x += 1) {
      hf.waterLevel[columnGridIndex(hf, ox + x + 0.5, oz + z + 0.5)] = level + 0.5;
    }
  }
}
const product = { ...world, heightfield: hf };
const resolved = (winner: number) => (winner === dry ? dry : winner + WATER_FLUSH_OFFSET);

for (const mode of ['min', 'ceilMax'] as const) {
  const ds: RegionDownsample = { baseStepM: 1, layerM: step, mode };
  const scratch = ensureChunkColumnScratch(null, side * side);
  fillDownsampledColumnScratch(product, origin, origin, step, side, ds, scratch);
  for (const [i, { winner }] of cases.entries()) {
    const [x, z] = cellOrigin(i);
    const waterLevel = resolved(winner);
    const sampled = sampleDownsampledWaterColumn(product, x, z, step, ds);
    assert.equal(sampled.waterLevel, waterLevel, `${mode} water sample at ${x},${z}`);
    assert.equal(scratch.waterTops[i], Math.fround(waterLevel), `${mode} scratch at ${x},${z}`);
  }
}

const cold = { ...product };
const bytes = buildWorldHorizonGlb(cold);
assert.deepEqual(buildWorldHorizonGlb(cold), bytes);
assert.deepEqual(buildWorldHorizonGlb({ ...product }), bytes);
const { doc, bin } = parseGlb(bytes);
const waterNode = doc.nodes.find((node) => node.name === `${product.id}_horizon_water`);
assert.ok(waterNode && waterNode.mesh !== undefined);
const waterMesh = doc.meshes[waterNode.mesh]!;
const surfaceLevels = new Set<number>();
for (let primIdx = 0; primIdx < waterMesh.primitives.length; primIdx += 1) {
  const { positions, normals } = decodePrimitive(doc, bin, waterNode, primIdx);
  for (let i = 0; i < positions.length; i += 3) {
    if (
      normals[i + 1]! > 0.99 &&
      Math.abs(positions[i]!) < step * 3 &&
      Math.abs(positions[i + 2]!) < step * 3
    ) {
      surfaceLevels.add(Math.round(positions[i + 1]! * 100) / 100);
    }
  }
}
assert.deepEqual(
  [...surfaceLevels].sort((a, b) => a - b),
  [1.88, 3.88, 5.88],
);
