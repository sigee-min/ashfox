import { frozenGeometry } from '../support/interior';
import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { roomWallCoords, wallStripBox } from '../../src/compiler/structure/interior/shellTrim';
import { emitAlcove, type VolCtx } from '../../src/compiler/structure/interior/volumeOps';
import { compileStructureUnits, parseStructureSource, type StructureGrid } from '../../src/index';
import type { CardinalFacing, IntVec3 } from '../../src/project/structure/contract';

const WALLS = ['north', 'south', 'west', 'east'] as const;
const WALL_POSITION = { north: 2, south: 12, west: 2, east: 12 };
const BACK_POSITION = { north: 1, south: 13, west: 1, east: 13 };

const cell = (wall: CardinalFacing, u: number, y: number, depth: number): IntVec3 =>
  wall === 'north' || wall === 'south' ? [u, y, depth] : [depth, y, u];

const point = (p: IntVec3): string => `(${p.map((n) => `${n}b`).join(', ')})`;

type BackingMode = 'standard' | 'incomplete' | 'none' | 'wide';

interface CompileOptions {
  readonly backing?: BackingMode;
  readonly at?: number;
  readonly kind?: 'display' | 'fireplace' | 'altar';
  readonly depth?: string;
}

const backing = (wall: CardinalFacing, mode: BackingMode): string => {
  if (mode === 'none') return '';
  const fixed = BACK_POSITION[wall];
  const from = point(cell(wall, 3, 1, fixed));
  const to = point(cell(wall, mode === 'wide' ? 8 : 6, 8, fixed));
  const hole = point(cell(wall, 5, 4, fixed));
  return `box { from = ${from}; to = ${to}; block = stone; }
    ${mode === 'incomplete' ? `carve { from = ${hole}; to = ${hole}; }` : ''}`;
};

const compile = (offset: number | null, options: CompileOptions = {}): StructureGrid => {
  const { backing: backingMode = 'standard', at = 2, kind = 'display', depth } = options;
  const depthAttr = depth !== undefined ? ` depth = ${depth};` : '';
  const alcoves =
    offset === null
      ? ''
      : WALLS.map(
          (wall) =>
            `alcove a_${wall} { kind = ${kind}; wall = ${wall}; at = ${at}; width = 2; height = 2; y_offset = ${offset}b;${depthAttr} }`,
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
      ${backingMode === 'none' ? '' : 'stone = "minecraft:stone_bricks";'}
      oak = "minecraft:oak_planks";
      glass = "minecraft:glass_pane";
      door = "minecraft:oak_door[facing=south,half=lower,hinge=left,open=false]";
    }
    ${WALLS.map((wall) => backing(wall, backingMode)).join('\n')}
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
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    {},
    (_, spec) => spec,
  ).grid;
};

const index = (grid: StructureGrid, [x, y, z]: IntVec3): number =>
  (y * grid.size[2] + z) * grid.size[0] + x;

const stateAt = (grid: StructureGrid, i: number): string | undefined =>
  grid.states[grid.voxels[i]!] ? literal(grid.states[grid.voxels[i]!]!) : undefined;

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

const assertProjectedBounds = (
  grid: StructureGrid,
  low: number,
  high: number,
  expectEmitted: boolean,
): void => {
  for (const wall of WALLS) {
    const boxes = grid.interiors![0]!.ir.boxes.filter((box) => box.id.startsWith(`alc_a_${wall}_`));
    if (!expectEmitted) {
      assert.equal(boxes.length, 0, `${wall}: expected projection to be declined`);
      continue;
    }
    assert.ok(boxes.length > 0, `${wall}: expected projected boxes`);
    const uAxis = wall === 'north' || wall === 'south' ? 0 : 2;
    const nAxis = wall === 'north' || wall === 'south' ? 2 : 0;
    const inwardMin = wall === 'north' || wall === 'west' ? (WALL_POSITION[wall] + 1) * 16 : 48;
    const inwardMax = wall === 'north' || wall === 'west' ? 192 : WALL_POSITION[wall] * 16;
    for (const box of boxes) {
      for (let axis = 0; axis < 3; axis += 1) {
        assert.ok(
          box.from_16[axis]! < box.to_16[axis]!,
          `${box.id} axis ${axis}: ${box.from_16[axis]} < ${box.to_16[axis]}`,
        );
      }
      assert.ok(box.from_16[1] >= low && box.to_16[1] <= high, `${box.id} y bounds`);
      assert.ok(box.from_16[uAxis]! >= 48 && box.to_16[uAxis]! <= 192, `${box.id} u bounds`);
      assert.ok(
        box.from_16[nAxis]! >= inwardMin && box.to_16[nAxis]! <= inwardMax,
        `${box.id} normal bounds`,
      );
    }
  }
};

// Only the upper partial row lacks backing. Qualification must reject the whole recess.
const incomplete = compile(0.5, { backing: 'incomplete' });
assertGridCarves(compile(null, { backing: 'incomplete' }), incomplete, []);
assertProjectedBounds(incomplete, 40, 72, true);
for (const wall of WALLS) {
  const boxes = incomplete.interiors![0]!.ir.boxes.filter((box) =>
    box.id.startsWith(`alc_a_${wall}_`),
  );
  assert.ok(
    boxes.some((box) => box.id.endsWith('_jl')),
    wall,
  );
}

// Clipped spans that cannot fit must decline projection rather than emit inverted/out-of-bounds boxes.
const unbackedBaseline = compile(null, { backing: 'none' });
for (const kind of ['display', 'fireplace', 'altar'] as const) {
  for (const offset of [5.9375, -1.9375] as const) {
    const zeroDepth = compile(offset, { kind, depth: '0b' });
    assertGridCarves(baseline, zeroDepth, []);
    assertProjectedBounds(zeroDepth, 32, 128, false);

    const noBacking = compile(offset, { kind, backing: 'none' });
    assertGridCarves(unbackedBaseline, noBacking, []);
    assertProjectedBounds(noBacking, 32, 128, false);
  }
}

// A half-block ceiling clip (8 subvoxels) fits a projected display niche, but declines fireplace/altar.
const clippedDisplay = compile(5.5, { kind: 'display', depth: '0b' });
assertGridCarves(baseline, clippedDisplay, []);
assertProjectedBounds(clippedDisplay, 120, 128, true);

for (const kind of ['fireplace', 'altar'] as const) {
  const clippedHearth = compile(5.5, { kind, depth: '0b' });
  assertGridCarves(baseline, clippedHearth, []);
  assertProjectedBounds(clippedHearth, 120, 128, false);
}

// Clipped fireplace and altar spans that do fit must stay within the clipped bounds with positive boxes.
const clippedFireplace = compile(4.5, { kind: 'fireplace', depth: '0b' });
assertGridCarves(baseline, clippedFireplace, []);
assertProjectedBounds(clippedFireplace, 104, 128, true);

const clippedAltar = compile(4, { kind: 'altar', backing: 'none' });
assertGridCarves(unbackedBaseline, clippedAltar, []);
assertProjectedBounds(clippedAltar, 96, 128, true);

// Corner-adjacent projected niches clamp horizontal trim within the room interior.
const cornerDisplay = compile(0, { kind: 'display', at: 0, depth: '0b' });
assertGridCarves(baseline, cornerDisplay, []);
assertProjectedBounds(cornerDisplay, 32, 64, true);

// The opening column is protected even when columns 7 and 8 have full solid backing.
const openingBaseline = compile(null, { backing: 'wide' });
assertGridCarves(openingBaseline, compile(0.5, { backing: 'wide', at: 4 }), []);

// Capture the complete emitted geometry (including row order, materials and fractional bounds)
// before consolidating wall frames. The asymmetric translated room makes an X/Z swap observable.
const emitAllWalls = (
  kind: 'display' | 'fireplace' | 'altar',
  depth_16: number,
  carved: boolean,
  y_offset_16 = -4,
): VolCtx => {
  const c: VolCtx = {
    room: {
      ...baseline.interiors![0]!.input,
      bounds_from: [-6, 1, -3],
      bounds_to: [7, 8, 12],
    },
    tile: 'stone_bricks',
    boxes: [],
    carveSpecs: [],
    doorways: [],
    sunken: [],
  };
  for (const wall of WALLS) {
    emitAlcove(
      c,
      {
        kind: 'alcove',
        id: wall,
        alcove_kind: kind,
        wall,
        at_u: 1,
        width_b: 3,
        height_b: 3,
        depth_16,
        y_offset_16,
      },
      carved,
    );
  }
  return c;
};

for (const [kind, projectedDigest, carvedDigest] of [
  [
    'display',
    '4a11a352beac2c6574bd8690f57de67c968b8b400198c59590f9cece3a9fccaa',
    '3425ad01748534ee0036453e14f130e3d2e9a43ee3564f21384b49f9d0dc55f6',
  ],
  [
    'fireplace',
    'c761368ef1a5639ee8fa6283ee38dcee48fa616ca52b53ffbf2e84e8c079815e',
    'c97bf8f9a8ec74915734a7e0ccdea4616235d90fc5be65bb660d9e6011618e43',
  ],
  [
    'altar',
    'c55f29989a499b6c75b667cffc417805457798a6237f4e305472feb7cabe4809',
    '6712a4f3b68eaba903a2345db6c94e39a94afa2ef611f59953bf461ceb21a6a1',
  ],
] as const) {
  for (const [carved, digest] of [
    [false, projectedDigest],
    [true, carvedDigest],
  ] as const) {
    const { boxes, carveSpecs } = emitAllWalls(kind, 7.25, carved);
    const carves = carveSpecs.map((spec) => spec.pos);
    const bytes = JSON.stringify({ boxes, carves, carveSpecs }, frozenGeometry);
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      digest,
      `${kind}, carved=${carved}`,
    );
  }
  // A zero depth forces the same projection path, even with a qualified backing wall.
  const zeroDepth = emitAllWalls(kind, 0, true);
  assert.ok(zeroDepth.boxes.length > 0, kind);
  assert.deepEqual(zeroDepth.boxes, emitAllWalls(kind, 0, false).boxes);
  assert.deepEqual(zeroDepth.carveSpecs, []);
  // Clipping to a single subvoxel at the ceiling cannot produce a projected form.
  const declined = emitAllWalls(kind, 0, true, 95);
  assert.deepEqual(declined.boxes, []);
  assert.deepEqual(declined.carveSpecs, []);
}

// Trim and millwork use ordered signed depth intervals relative to the same interior wall faces.
const walls = roomWallCoords([-6, 1, -3], [7, 8, 12]);
for (const [off, depth, bounds] of [
  [
    0,
    3,
    [
      [-32, -29],
      [189, 192],
      [-80, -77],
      [109, 112],
    ],
  ],
  [
    -2,
    0,
    [
      [-34, -32],
      [192, 194],
      [-82, -80],
      [112, 114],
    ],
  ],
  [
    -2,
    3,
    [
      [-34, -29],
      [189, 194],
      [-82, -77],
      [109, 114],
    ],
  ],
  [
    1.25,
    3.75,
    [
      [-30.75, -28.25],
      [188.25, 190.75],
      [-78.75, -76.25],
      [108.25, 110.75],
    ],
  ],
  [
    -3,
    -1,
    [
      [-35, -33],
      [193, 195],
      [-83, -81],
      [113, 115],
    ],
  ],
  [
    2,
    2,
    [
      [-30, -30],
      [190, 190],
      [-78, -78],
      [110, 110],
    ],
  ],
] as const) {
  for (const [i, wall] of walls.entries()) {
    const [d0, d1] = bounds[i]!;
    const box = wallStripBox('test', wall, [16, 28, 40, 48, depth, off], 'oak', 'trim');
    assert.deepEqual(box.from_16, i < 2 ? [16, 40, d0] : [d0, 40, 16], wall.wall);
    assert.deepEqual(box.to_16, i < 2 ? [28, 48, d1] : [d1, 48, 28], wall.wall);
  }
}
