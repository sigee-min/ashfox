import assert from 'node:assert/strict';
import type { WorldCompiledPlacement } from '../../src/compiler/world/contract';
import { isPointInPlacement, placementCorners } from '../../src/compiler/world/footprint';
import { gridWorldCoord } from '../../src/compiler/world/noise';
import {
  sealPlacementPads,
  sealSettlementLaneSteps,
} from '../../src/compiler/world/village/padSeal';
import { collectMergedCaveAndBasementIntervals } from '../../src/export/targets/gltf/world/worldSubCuts';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const sites = [
  ['east', 90, 2.6, 0, -24],
  ['north', 180, 0, 24, 0],
  ['west', 270, -2.6, 0, 24],
] as const;
const source = parseWorldSource(
  `ashfox 1
world reedbank {
  import "./quillery.ashfox" as quillery;
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 80; elevation = 46; climate = temperate; }
  settlement fen {
    at = (0, 0); radius = 45; center = none; infill = false; dressing = low;
    flatten { elevation = 46; }
    buildings {
      ${sites.map(([face, , dy, x, z]) => `quillery as wing_${face} { offset = (${x}, ${dy}, ${z}); facing = ${face}; }`).join('\n')}
    }
  }
}`,
  'reedbank.ashfox',
);
const world = compileTestWorld(source, { quillery: [9, 8, 7] });
const settlement = world.settlements[0]!;
const hf = world.heightfield;
const { gridSize, size, cellSize } = hf;
const grid = (coord: number) => (coord + size / 2) / cellSize;

const assertPad = (p: WorldCompiledPlacement, field = hf.heights): void => {
  let interior = 0;
  for (let z = 0; z < gridSize; z++) {
    for (let x = 0; x < gridSize; x++) {
      if (
        !isPointInPlacement(
          p,
          gridWorldCoord(x, gridSize, size),
          gridWorldCoord(z, gridSize, size),
          0.2,
        )
      )
        continue;
      assert.equal(field[z * gridSize + x], p.padElevation, p.alias);
      interior++;
    }
  }
  assert.ok(interior > 0);
  assert.ok(p.doorThreshold);
  for (const point of [...placementCorners(p), p.doorThreshold]) {
    const [x, z] = point;
    const vertices = (v: number) => {
      const g = grid(v);
      return [Math.floor(g), point === p.doorThreshold ? Math.floor(g) + 1 : Math.ceil(g)];
    };
    for (const gx of vertices(x)) {
      for (const gz of vertices(z)) {
        assert.equal(field[gz * gridSize + gx], p.padElevation, p.alias);
      }
    }
  }
};

for (const [face, degrees, dy] of sites) {
  const p = settlement.placements.find((entry) => entry.alias === `wing_${face}`)!;
  const [x, y, z] = p.position;
  assert.equal(p.facingDeg, degrees);
  assert.equal(p.padElevation, 46);
  assert.equal(y, p.padElevation + Math.round(dy));
  assertPad(p);
  const plinth = settlement.village?.plinths.find((entry) => entry.alias === p.alias);
  assert.equal(plinth?.topY, p.padElevation);
  const columns = world.z3Civil!.foundations.filter((c) => c.ownerId === `fen.${p.alias}`);
  assert.ok(columns.length > 0);
  for (const c of columns) assert.equal(c.maxY + 1, p.padElevation);
  assert.equal(plinth?.basementFloorY, dy < 0 ? y : undefined);
  assert.deepEqual(
    collectMergedCaveAndBasementIntervals(world, x, z),
    dy < 0 ? [[y, p.padElevation]] : [],
  );
}

const heights = new Float32Array(hf.heights.length).fill(35);
const riverMask = new Float32Array(heights.length);
const waterLevel = new Float32Array(heights.length);
const [cx, , cz] = settlement.placements[0]!.position;
const center = Math.round(grid(cz)) * gridSize + Math.round(grid(cx));
const env = {
  ...hf,
  heights,
  baseHeights: heights.slice(),
  riverMask,
  waterLevel,
  lockedPads: new Uint8Array(heights.length),
};
sealPlacementPads({ entries: settlement.placements.map((placement) => ({ placement })) }, env);
for (const p of settlement.placements) assertPad(p, heights);

heights.fill(35);
riverMask[center] = 1;
waterLevel[center + 1] = 36;
sealSettlementLaneSteps([{ ...settlement, village: undefined }], env);
assert.equal(heights[center], 35);
assert.equal(heights[center + 1], 35);
assert.equal(heights[center - 1], 46);
