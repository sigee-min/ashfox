import assert from 'node:assert/strict';
import { emitCeiling } from '../../src/compiler/structure/interior/ceilingTrim';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type CeilingStyle,
  type SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import type { TileTuple } from '../../src/compiler/structure/interior/shellTrim';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import type { IntVec3 } from '../../src/project/structure/contract';

const U = SUBVOXEL_UNITS_PER_BLOCK;
const TILES: TileTuple = [
  'oak_planks',
  'spruce_planks',
  'dark_oak_planks',
  'cobblestone',
  'stone_bricks',
  'plaster_white',
];
const STRIP = '#fff0c8';

const maskOf = (cells: readonly (readonly [number, number])[]): ReadonlySet<number> =>
  new Set(cells.map(([x, z]) => packCellKey(x, z)));

const boxIntersectsCell = (box: SubVoxelBoxIR, cx: number, cz: number): boolean => {
  const [x0, , z0] = box.from_16;
  const [x1, , z1] = box.to_16;
  return x0 < (cx + 1) * U && x1 > cx * U && z0 < (cz + 1) * U && z1 > cz * U;
};

const assertNoHeadroomIntersection = (
  boxes: readonly SubVoxelBoxIR[],
  cells: readonly (readonly [number, number])[],
  label: string,
): void => {
  for (const box of boxes) {
    assert.ok(box.to_16[0] > box.from_16[0], `${label}: ${box.id} must have positive X width`);
    assert.ok(box.to_16[2] > box.from_16[2], `${label}: ${box.id} must have positive Z depth`);
    for (const [cx, cz] of cells) {
      assert.equal(
        boxIntersectsCell(box, cx, cz),
        false,
        `${label}: box ${box.id} (${box.from_16.join(',')}..${box.to_16.join(',')}) intersects headroom (${cx},${cz})`,
      );
    }
  }
};

const byPrefix = (boxes: readonly SubVoxelBoxIR[], prefix: string): readonly SubVoxelBoxIR[] =>
  boxes.filter((b) => b.id === prefix || b.id.startsWith(`${prefix}_`));

// 1. Coffered coves: unmasked baseline, middle split, opposite east end, and west start.
{
  const from: IntVec3 = [0, 0, 0];
  const to: IntVec3 = [6, 4, 6]; // interior x=1..5, z=1..5 -> ix0=16, ix1=96, iz0=16, iz1=96

  const baseline = emitCeiling(from, to, 'coffered', TILES, 'window_glow', STRIP);
  assert.deepEqual(
    byPrefix(baseline, 'cl_cove_n').map((b) => [b.id, b.from_16[0], b.to_16[0]]),
    [['cl_cove_n', 20, 92]],
    'unmasked north cove spans full inset strip',
  );
  assert.deepEqual(
    byPrefix(baseline, 'cl_cove_s').map((b) => [b.id, b.from_16[0], b.to_16[0]]),
    [['cl_cove_s', 20, 92]],
    'unmasked south cove spans full inset strip',
  );

  // Middle cell of north cove blocked -> splits into two deterministic segments.
  const midCells = [[3, 1]] as const;
  const midBoxes = emitCeiling(from, to, 'coffered', TILES, 'window_glow', STRIP, maskOf(midCells));
  assertNoHeadroomIntersection(midBoxes, midCells, 'coffered mid');
  assert.deepEqual(
    byPrefix(midBoxes, 'cl_cove_n').map((b) => [b.id, b.from_16[0], b.to_16[0]]),
    [
      ['cl_cove_n_1', 20, 48],
      ['cl_cove_n_4', 64, 92],
    ],
    'north cove splits around middle headroom cell',
  );
  assert.deepEqual(
    byPrefix(midBoxes, 'cl_cove_s').map((b) => [b.id, b.from_16[0], b.to_16[0]]),
    [['cl_cove_s_1', 20, 92]],
    'unblocked south cove stays intact across x=1..5',
  );

  // Opposite east end blocked on both north and south coves -> clips off cell 5.
  const eastCells = [
    [5, 1],
    [5, 5],
  ] as const;
  const eastBoxes = emitCeiling(
    from,
    to,
    'coffered',
    TILES,
    'window_glow',
    STRIP,
    maskOf(eastCells),
  );
  assertNoHeadroomIntersection(eastBoxes, eastCells, 'coffered east end');
  assert.deepEqual(
    byPrefix(eastBoxes, 'cl_cove_n').map((b) => [b.id, b.from_16[0], b.to_16[0]]),
    [['cl_cove_n_1', 20, 80]],
    'north cove clips opposite east end',
  );
  assert.deepEqual(
    byPrefix(eastBoxes, 'cl_cove_s').map((b) => [b.id, b.from_16[0], b.to_16[0]]),
    [['cl_cove_s_1', 20, 80]],
    'south cove clips opposite east end',
  );

  // West start cell blocked -> clips cell 1 and preserves cells 2..5.
  const westCells = [[1, 1]] as const;
  const westBoxes = emitCeiling(
    from,
    to,
    'coffered',
    TILES,
    'window_glow',
    STRIP,
    maskOf(westCells),
  );
  assertNoHeadroomIntersection(westBoxes, westCells, 'coffered west start');
  assert.deepEqual(
    byPrefix(westBoxes, 'cl_cove_n').map((b) => [b.id, b.from_16[0], b.to_16[0]]),
    [['cl_cove_n_2', 32, 92]],
    'north cove clips start cell without dropping remaining span',
  );
}

// 2. Tall vault corbels: adjacent Z-1 headroom must mask corbels straddling z*U - 1.2 .. z*U + 1.2.
{
  const from: IntVec3 = [0, 0, 0];
  const to: IntVec3 = [6, 5, 6]; // cy - fy = 80 - 16 = 64 >= 48 (tall vault)

  const baseline = emitCeiling(from, to, 'vault', TILES, 'window_glow');
  const baseIds = new Set(baseline.map((b) => b.id));
  for (const id of ['cl_vcw_2', 'cl_vce_2', 'cl_vcw_4', 'cl_vce_4']) {
    assert.ok(baseIds.has(id), `baseline tall vault emits ${id}`);
  }

  // Headroom at (x=1, z=1) is adjacent to nominal z=2 west corbel (zb+0.3 = 30.8 is in z=1).
  // Headroom at (x=5, z=3) is adjacent to nominal z=4 east corbel (zb+0.3 = 62.8 is in z=3).
  const adjCells = [
    [1, 1],
    [5, 3],
  ] as const;
  const masked = emitCeiling(from, to, 'vault', TILES, 'window_glow', undefined, maskOf(adjCells));
  assertNoHeadroomIntersection(masked, adjCells, 'vault adjacent Z corbels');
  const maskedIds = new Set(masked.map((b) => b.id));
  assert.equal(maskedIds.has('cl_vcw_2'), false, 'west corbel at z=2 masked by adjacent z=1 cell');
  assert.equal(maskedIds.has('cl_vce_2'), true, 'opposite east corbel at z=2 remains unmasked');
  assert.equal(maskedIds.has('cl_vce_4'), false, 'east corbel at z=4 masked by adjacent z=3 cell');
  assert.equal(maskedIds.has('cl_vcw_4'), true, 'opposite west corbel at z=4 remains unmasked');

  // Nominal Z cell (x=1, z=2) also masks cl_vcw_2.
  const nomCells = [[1, 2]] as const;
  const nomMasked = emitCeiling(
    from,
    to,
    'vault',
    TILES,
    'window_glow',
    undefined,
    maskOf(nomCells),
  );
  assertNoHeadroomIntersection(nomMasked, nomCells, 'vault nominal Z corbel');
  assert.equal(
    nomMasked.some((b) => b.id === 'cl_vcw_2'),
    false,
    'west corbel at z=2 masked by nominal z=2 cell',
  );
}

// 3. Beamed ceiling corbels & spans along both X-primary and Z-primary axes, including opposite ends.
{
  // X-primary: ix1 - ix0 (64) <= iz1 - iz0 (96) -> beams run along X at z=2,4,6.
  const fromX: IntVec3 = [0, 0, 0];
  const toX: IntVec3 = [5, 5, 7];
  const cellsX = [
    [1, 1], // adjacent to z=2 end A (west)
    [4, 3], // adjacent to z=4 end B (east opposite end)
  ] as const;
  const boxesX = emitCeiling(fromX, toX, 'beamed', TILES, 'window_glow', undefined, maskOf(cellsX));
  assertNoHeadroomIntersection(boxesX, cellsX, 'beamed X-primary');
  const idsX = new Set(boxesX.map((b) => b.id));
  assert.equal(idsX.has('cl_cb_a_2'), false, 'X-primary end A corbel masked by adjacent z-1');
  assert.equal(idsX.has('cl_cb_b_2'), true, 'X-primary end B corbel at z=2 unmasked');
  assert.equal(idsX.has('cl_cb_b_4'), false, 'X-primary opposite end B corbel masked by z-1');
  assert.equal(idsX.has('cl_cb_a_4'), true, 'X-primary end A corbel at z=4 unmasked');

  // Z-primary: ix1 - ix0 (96) > iz1 - iz0 (64) -> beams run along Z at x=2,4,6.
  const fromZ: IntVec3 = [0, 0, 0];
  const toZ: IntVec3 = [7, 5, 5];
  const cellsZ = [
    [1, 4], // adjacent to x=2 end B (south opposite end)
    [4, 1], // nominal x=4 end A (north)
  ] as const;
  const boxesZ = emitCeiling(fromZ, toZ, 'beamed', TILES, 'window_glow', undefined, maskOf(cellsZ));
  assertNoHeadroomIntersection(boxesZ, cellsZ, 'beamed Z-primary');
  const idsZ = new Set(boxesZ.map((b) => b.id));
  assert.equal(idsZ.has('cl_cb_b_2'), false, 'Z-primary opposite end B corbel masked by x-1');
  assert.equal(idsZ.has('cl_cb_a_2'), true, 'Z-primary end A corbel at x=2 unmasked');
  assert.equal(idsZ.has('cl_cb_a_4'), false, 'Z-primary end A corbel masked by nominal x=4');
  assert.equal(idsZ.has('cl_cb_b_4'), true, 'Z-primary opposite end B corbel at x=4 unmasked');
}

// 4. Exhaustive sweep across all ceiling styles, both axes, partial spans, and determinism.
{
  const styles: readonly CeilingStyle[] = [
    'flat',
    'beamed',
    'coffered',
    'vault',
    'slatted',
    'open_truss',
  ];
  const rooms: readonly (readonly [
    string,
    IntVec3,
    IntVec3,
    readonly (readonly [number, number])[],
  ])[] = [
    [
      'tall-x-primary',
      [0, 0, 0],
      [6, 5, 8],
      [
        [1, 1],
        [3, 4],
        [5, 7],
        [5, 1],
      ],
    ],
    [
      'tall-z-primary',
      [0, 0, 0],
      [8, 5, 6],
      [
        [1, 5],
        [4, 3],
        [7, 1],
        [7, 5],
      ],
    ],
  ];
  for (const style of styles) {
    for (const [name, from, to, cells] of rooms) {
      const mask = maskOf(cells);
      const first = emitCeiling(from, to, style, TILES, 'window_glow', STRIP, mask);
      const second = emitCeiling(from, to, style, TILES, 'window_glow', STRIP, mask);
      assertNoHeadroomIntersection(first, cells, `${style}/${name}`);
      assert.deepEqual(first, second, `${style}/${name}: deterministic output`);
    }
  }
}

console.log('ashfox ceiling headroom mask tests ok');
