import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, type StructureGrid } from '../../src/index';
import type { CardinalFacing, IntVec3 } from '../../src/project/structure/contract';

const WALLS = ['north', 'south', 'west', 'east'] as const;
const WALL_POSITION = { north: 2, south: 12, west: 2, east: 12 };
const BACK_POSITION = { north: 1, south: 13, west: 1, east: 13 };

const cell = (wall: CardinalFacing, u: number, y: number, depth: number): IntVec3 =>
  wall === 'north' || wall === 'south' ? [u, y, depth] : [depth, y, u];

const point = (p: IntVec3): string => `(${p.map((n) => `${n}b`).join(', ')})`;

const backing = (wall: CardinalFacing, incomplete: boolean): string => {
  const fixed = BACK_POSITION[wall];
  const from = point(cell(wall, 3, 1, fixed));
  const to = point(cell(wall, 6, 8, fixed));
  const hole = point(cell(wall, 5, 4, fixed));
  return `box { from = ${from}; to = ${to}; block = stone; }
    ${incomplete ? `carve { from = ${hole}; to = ${hole}; }` : ''}`;
};

const compile = (offset: number | null, incomplete = false, at = 2): StructureGrid => {
  const alcoves =
    offset === null
      ? ''
      : WALLS.map(
          (wall) =>
            `alcove a_${wall} { kind = display; wall = ${wall}; at = ${at}; width = 2; height = 2; y_offset = ${offset}b; }`,
        ).join('\n');
  const windows = WALLS.filter((wall) => wall !== 'south')
    .map(
      (wall) =>
        `facade r.${wall} { window { at = center; width = 1b; height = 2b; y_offset = 1b; glass = glass; } }`,
    )
    .join('\n');
  const source = `ashfox 1 structure alcoves {
    size = (15b, 10b, 15b);
    palette {
      stone = "minecraft:stone_bricks";
      oak = "minecraft:oak_planks";
      glass = "minecraft:glass_pane";
      door = "minecraft:oak_door[facing=south,half=lower,hinge=left,open=false]";
    }
    ${WALLS.map((wall) => backing(wall, incomplete)).join('\n')}
    floor f { y = 1b; height = 7b;
      room r { from = (2b, 2b); size = (11b, 11b); kind = living;
        floor = oak; wall = oak; ceiling = oak;
        interior { dna { arch = rustic; } ${alcoves} }
      }
      ${windows}
      facade r.south { door { at = center; width = 1b; height = 2b; block = door; } }
    }
  }`;
  const file = 'alcoves.ashfox';
  return compileStructureUnits(
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    {},
    (_, spec) => spec,
  ).grid;
};

const index = (grid: StructureGrid, [x, y, z]: IntVec3): number =>
  (y * grid.size[2] + z) * grid.size[0] + x;

const stateAt = (grid: StructureGrid, i: number): string => grid.states[grid.voxels[i]!]!;

const assertGridCarves = (
  baseline: StructureGrid,
  actual: StructureGrid,
  rows: readonly number[],
): void => {
  const expected = new Set<number>();
  for (const wall of WALLS) {
    for (const u of [5, 6]) {
      for (const y of rows) {
        const i = index(baseline, cell(wall, u, y, WALL_POSITION[wall]));
        assert.equal(stateAt(baseline, i), 'minecraft:oak_planks');
        expected.add(i);
      }
    }
  }
  // Compare every cell, including the floor, ceiling, outward backing and nearby openings.
  for (let i = 0; i < baseline.voxels.length; i += 1) {
    assert.equal(
      stateAt(actual, i),
      expected.has(i) ? 'minecraft:air' : stateAt(baseline, i),
      `cell ${i}`,
    );
  }
  assert.deepEqual(actual.openings, baseline.openings);
};

const assertRecessBounds = (grid: StructureGrid, low: number, high: number): void => {
  for (const wall of WALLS) {
    const boxes = grid.interiors![0]!.ir.boxes.filter((box) => box.id.startsWith(`alc_a_${wall}_`));
    const back = boxes.find((box) => box.id.endsWith('_bk'));
    assert.ok(back, wall);
    assert.equal(back.from_16[1], low, wall);
    assert.equal(back.to_16[1], high, wall);
    const lintel = boxes.find((box) => box.id.endsWith('_lt'));
    assert.ok(lintel, wall);
    assert.equal(lintel.from_16[1], Math.max(low, high - 3), wall);
    assert.equal(lintel.to_16[1], high, wall);
    const normal = wall === 'north' || wall === 'south' ? 2 : 0;
    const inner = WALL_POSITION[wall] * 16;
    assert.ok(back.from_16[normal] >= inner && back.to_16[normal] <= inner + 16, wall);
  }
};

const baseline = compile(null);
assert.equal(baseline.openings.length, 4);
for (const [offset, rows, low, high] of [
  [0, [2, 3], 32, 64],
  [1, [3, 4], 48, 80],
  [0.5, [2, 3, 4], 40, 72],
  [0.0625, [2, 3, 4], 33, 65],
  [-0.5, [2, 3], 32, 56],
  [-1.9375, [2], 32, 33],
  [5.5, [7], 120, 128],
  [5.9375, [7], 127, 128],
] as const) {
  const actual = compile(offset);
  assertGridCarves(baseline, actual, rows);
  assertRecessBounds(actual, low, high);
}

const outside = compile(6);
assertGridCarves(baseline, outside, []);
assert.equal(
  outside.interiors![0]!.ir.boxes.some((box) => box.id.startsWith('alc_a_')),
  false,
);

// Only the upper partial row lacks backing. Qualification must reject the whole recess.
const incomplete = compile(0.5, true);
assertGridCarves(compile(null, true), incomplete, []);
for (const wall of WALLS) {
  const boxes = incomplete.interiors![0]!.ir.boxes.filter((box) =>
    box.id.startsWith(`alc_a_${wall}_`),
  );
  assert.ok(
    boxes.some((box) => box.id.endsWith('_jl')),
    wall,
  );
}

// The opening column is protected even when the requested niche intersects it.
assertGridCarves(baseline, compile(0.5, false, 4), []);
