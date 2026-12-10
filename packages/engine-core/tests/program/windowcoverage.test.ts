import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import type { SubVoxelBoxIR } from '../../src/compiler/structure/interior/contract';
import type { TranslucentWindowPane } from '../../src/compiler/structure/interior/types';
import { buildWindowCoverage } from '../../src/compiler/structure/interior/windowCoverage';
import { buildStructureBakedMesh } from '../../src/compiler/structure/mesh/greedyMesh';
import { compileStructureUnits, parseStructureSource } from '../../src/index';

const path = 'window_coverage.ashfox';
const source = `ashfox 1 structure window_coverage {
  size = (9b, 6b, 8b);
  floor ground { y = 0b; height = 5b;
    room hall { from = (1b, 1b); size = (6b, 6b); kind = living;
      interior { dna { arch = rustic; } }
    }
  }
}`;
const built = compileStructureUnits(
  path,
  new Map([[path, parseStructureSource(source, path)]]),
  {},
  (_owner, specifier) => specifier,
);
const room = built.grid.interiors?.[0];
assert.ok(room);

const [w, , d] = built.grid.size;
const cutawayY = 4;
const voxelIndex = (x: number, y: number, z: number): number => (y * d + z) * w + x;

const first: SubVoxelBoxIR = {
  id: 'first',
  from_16: [-3, 16, 32],
  to_16: [64.005, 64, 48],
  layer: 'translucent',
  tile_id: 'glass',
};
const second: SubVoxelBoxIR = {
  ...first,
  id: 'second',
  from_16: [33, 32, 17],
  to_16: [48, 80, 80],
};

let paneReads = 0;
const makePanes = (box: SubVoxelBoxIR, count: number): readonly TranslucentWindowPane[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${box.id}_${i}`,
    opening_id: box.id,
    double_sided: true,
    alpha: 0.28,
    color: '#9ad6eb',
    get box() {
      paneReads += 1;
      return box;
    },
  }));

for (const panesPerRoom of [8, 64]) {
  const interiors = [first, second].map((box) => ({
    ...room,
    room_id: box.id,
    ir: { ...room.ir, room_id: box.id, boxes: [box] },
    window_panes: makePanes(box, panesPerRoom),
  }));
  const voxels = new Int32Array(built.grid.voxels.length);
  const grid: StructureGrid = {
    ...built.grid,
    states: ['minecraft:air', 'minecraft:glass_pane', 'minecraft:iron_bars', 'minecraft:glass'],
    rooms: [],
    interiors,
    voxels: publishReadonly(voxels),
  };

  paneReads = 0;
  const coverage = buildWindowCoverage(grid, cutawayY);
  assert.ok(coverage);
  assert.equal(coverage.length, w * cutawayY * d);
  for (let y = 0; y < cutawayY; y += 1) {
    for (let z = 0; z < d; z += 1) {
      for (let x = 0; x < w; x += 1) {
        const inFirst = x < 4 && y >= 1 && z === 2;
        const inSecond = x === 2 && y >= 2 && z >= 1 && z < 5;
        assert.equal(coverage[voxelIndex(x, y, z)], Number(inFirst || inSecond), `${x},${y},${z}`);
      }
    }
  }
  assert.equal(paneReads, 2 * panesPerRoom);

  const covered = [voxelIndex(0, 1, 2), voxelIndex(2, 3, 2)];
  for (const index of covered) voxels[index] = 1;
  for (let x = 0; x < w; x += 1) voxels[voxelIndex(x, 1, 6)] = 1;
  voxels[voxelIndex(4, 1, 2)] = 1; // Just beyond the first pane's upper X bound.
  voxels[voxelIndex(7, 4, 6)] = 1; // Above the cutaway.
  voxels[voxelIndex(2, 2, 4)] = 2; // Bars and full glass stay even inside a pane box.
  voxels[voxelIndex(0, 3, 2)] = 3;

  paneReads = 0;
  const actual = buildStructureBakedMesh(grid, built.lighting, {}, { cutawayY });
  assert.equal(paneReads, 2 * panesPerRoom, 'A mesh build reads each pane once');
  const expectedVoxels = voxels.slice();
  for (const index of covered) expectedVoxels[index] = 0;
  const expected = buildStructureBakedMesh(
    {
      ...grid,
      interiors: interiors.map((interior) => ({ ...interior, window_panes: [] })),
      voxels: publishReadonly(expectedVoxels),
    },
    built.lighting,
    {},
    { cutawayY },
  );
  assert.deepEqual(actual, expected);
}
