import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import {
  SUBVOXEL_UNITS_PER_BLOCK as U,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
  type WainscotStyle,
} from '../../src/compiler/structure/interior/contract';
import { resolveStyleDna } from '../../src/compiler/structure/interior/lowerAst';
import {
  openingVerticalSpan,
  openingWallCellSpan,
} from '../../src/compiler/structure/interior/shellTrim';
import type { CardinalFacing, IntVec3 } from '../../src/project/structure/contract';
import { shellOf } from '../support/interior';

const makeTallRoom = (
  wainscot: WainscotStyle,
  openings: readonly InteriorOpeningSpan[],
  toY = 6,
): InteriorRoomInput => ({
  room_id: `clip_${wainscot}`,
  kind: 'hall',
  style_dna: resolveStyleDna(testStructureCatalog, {
    arch: 'japanese',
    furn: 'japanese',
    mood: 'warm_hearth',
  }),
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot,
    molding: 'none',
    ceiling: 'flat',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [8, toY, 8],
  openings,
  volumes: [],
  seed: 19,
});

const cellWainscot = (
  boxes: readonly SubVoxelBoxIR[],
  wall: CardinalFacing,
  u: number,
): readonly SubVoxelBoxIR[] =>
  boxes.filter(
    (b) => b.semantic_tag?.startsWith('wainscot_') && b.id.startsWith(`ws_${wall}_${u}_`),
  );

const assertNoVoidIntersection = (
  boxes: readonly SubVoxelBoxIR[],
  openings: readonly InteriorOpeningSpan[],
  label: string,
): void => {
  const seen = new Set<string>();
  for (const b of boxes) {
    assert.equal(seen.has(b.id), false, `${label}: duplicate box id ${b.id}`);
    seen.add(b.id);
    assert.ok(b.to_16[1] > b.from_16[1], `${label}: non-positive height on ${b.id}`);
  }
  const wainscot = boxes.filter((b) => b.semantic_tag?.startsWith('wainscot_'));
  for (const op of openings) {
    const ax = op.wall === 'north' || op.wall === 'south';
    const [opU0, opU1] = openingWallCellSpan(op, ax);
    const [opY0, opY1] = openingVerticalSpan(op);
    for (let u = opU0; u <= opU1; u += 1) {
      for (const b of cellWainscot(wainscot, op.wall, u)) {
        const overlapsY = b.from_16[1] < opY1 && b.to_16[1] > opY0;
        assert.equal(
          overlapsY,
          false,
          `${label}: ${b.id} [${b.from_16[1]},${b.to_16[1]}] intersects ${op.id} [${opY0},${opY1}]`,
        );
      }
    }
  }
};

const highWindowForWall = (wall: CardinalFacing): InteriorOpeningSpan => {
  switch (wall) {
    case 'north':
      return { id: 'w_n', kind: 'window', wall, from: [3, 3, 0], to: [4, 4, 0] };
    case 'south':
      return { id: 'w_s', kind: 'window', wall, from: [3, 3, 8], to: [4, 4, 8] };
    case 'west':
      return { id: 'w_w', kind: 'window', wall, from: [0, 3, 3], to: [0, 4, 4] };
    case 'east':
      return { id: 'w_e', kind: 'window', wall, from: [8, 3, 3], to: [8, 4, 4] };
  }
};

const testHighWindowAllWallsAndStyles = (): void => {
  const walls: readonly CardinalFacing[] = ['north', 'south', 'west', 'east'];
  const tallStyles: readonly WainscotStyle[] = ['shoji_lattice', 'tech_ribbed'];
  const lowStyles: readonly WainscotStyle[] = ['paneled', 'stone_dado', 'brick_dado'];
  const [fy, baseH, cy] = [1 * U, 2, 6 * U];
  const [winY0, winY1] = [3 * U, 5 * U];

  for (const wall of walls) {
    const win = highWindowForWall(wall);
    for (const style of tallStyles) {
      const { boxes } = shellOf(makeTallRoom(style, [win], 6));
      assertNoVoidIntersection(boxes, [win], `${wall}/${style}`);
      const atWin = cellWainscot(boxes, wall, 3);
      const splitPrefixes = style === 'shoji_lattice' ? ['b', 's'] : ['1', '2'];
      for (const suf of splitPrefixes) {
        const low = atWin.find((b) => b.id === `ws_${wall}_3_${suf}_0`);
        const high = atWin.find((b) => b.id === `ws_${wall}_3_${suf}_1`);
        assert.ok(low && high, `${wall}/${style}/${suf}: split around high window`);
        assert.deepEqual([low.from_16[1], low.to_16[1]], [fy + baseH, winY0]);
        assert.deepEqual([high.from_16[1], high.to_16[1]], [winY1, cy - 3]);
      }
      const rail = atWin.find(
        (b) => b.id === `ws_${wall}_3_${style === 'shoji_lattice' ? 't' : 'h'}`,
      );
      assert.ok(rail, `${wall}/${style}: low horizontal rail preserved below high window`);
      const clearCell = cellWainscot(boxes, wall, 2);
      assert.ok(
        clearCell.some((b) => b.id === `ws_${wall}_2_${splitPrefixes[0]}`),
        `${wall}/${style}: non-opening cell stays unsplit`,
      );
    }
    for (const style of lowStyles) {
      const { boxes } = shellOf(makeTallRoom(style, [win], 6));
      assertNoVoidIntersection(boxes, [win], `${wall}/${style}`);
      const atWin = cellWainscot(boxes, wall, 3);
      assert.equal(atWin.length, 3, `${wall}/${style}: low dado remains intact below high window`);
    }
  }
};

const testLowSillWindowPreservesDado = (): void => {
  const win: InteriorOpeningSpan = {
    id: 'w_low',
    kind: 'window',
    wall: 'north',
    from: [3, 2, 0],
    to: [4, 3, 0],
  };
  const paneled = shellOf(makeTallRoom('paneled', [win], 5)).boxes;
  assertNoVoidIntersection(paneled, [win], 'low-sill/paneled');
  const pAt = cellWainscot(paneled, 'north', 3);
  assert.equal(pAt.length, 3, 'paneled dado stays below y=2 window sill');
  const cap = pAt.find((b) => b.id === 'ws_north_3_c');
  assert.ok(cap);
  assert.deepEqual([cap.from_16[1], cap.to_16[1]], [30.5, 32]);

  const tech = shellOf(makeTallRoom('tech_ribbed', [win], 5)).boxes;
  assertNoVoidIntersection(tech, [win], 'low-sill/tech_ribbed');
  const tAt = cellWainscot(tech, 'north', 3);
  assert.equal(
    tAt.find((b) => b.id.startsWith('ws_north_3_h')),
    undefined,
    'tech horizontal bar inside window void [32,64] is omitted',
  );
  const ribLow = tAt.find((b) => b.id === 'ws_north_3_1_0');
  const ribHigh = tAt.find((b) => b.id === 'ws_north_3_1_1');
  assert.ok(ribLow && ribHigh);
  assert.deepEqual([ribLow.from_16[1], ribLow.to_16[1]], [18, 32]);
  assert.deepEqual([ribHigh.from_16[1], ribHigh.to_16[1]], [64, 5 * U - 3]);
};

const testStackedAndFullHeightOpenings = (): void => {
  // Unsorted openings on the same column: clerestory listed before door.
  const openings: readonly InteriorOpeningSpan[] = [
    { id: 'w_hi', kind: 'window', wall: 'east', from: [8, 4, 3], to: [8, 4, 3] },
    { id: 'd_lo', kind: 'door', wall: 'east', from: [8, 1, 3], to: [8, 2, 3] },
    { id: 'd_full', kind: 'arch', wall: 'west', from: [0, 1, 3], to: [0, 6, 3] },
  ];
  const room = makeTallRoom('shoji_lattice', openings, 7);
  const first = shellOf(room).boxes;
  const second = shellOf(room).boxes;
  assert.equal(JSON.stringify(first), JSON.stringify(second), 'output must be deterministic');
  assertNoVoidIntersection(first, openings, 'stacked/shoji_lattice');

  const eastAt = cellWainscot(first, 'east', 3);
  const mid = eastAt.find((b) => b.id === 'ws_east_3_b_0');
  const top = eastAt.find((b) => b.id === 'ws_east_3_b_1');
  assert.ok(mid && top, 'shoji backing clips into spandrel and clerestory-top segments');
  assert.deepEqual([mid.from_16[1], mid.to_16[1]], [48, 64]);
  assert.deepEqual([top.from_16[1], top.to_16[1]], [80, 7 * U - 3]);
  assert.equal(
    eastAt.find((b) => b.id.startsWith('ws_east_3_t')),
    undefined,
    'transom inside door void is omitted',
  );
  assert.equal(cellWainscot(first, 'west', 3).length, 0, 'full-height arch emits no wainscot');

  const paneled = shellOf(makeTallRoom('paneled', openings, 7)).boxes;
  assertNoVoidIntersection(paneled, openings, 'stacked/paneled');
  assert.equal(cellWainscot(paneled, 'east', 3).length, 0, 'low dado inside door void is omitted');
};

const testWindowMillworkUsesSameVerticalSpan = (): void => {
  const win: InteriorOpeningSpan = {
    id: 'w_mill',
    kind: 'window',
    wall: 'south',
    from: [3, 3, 8] as IntVec3,
    to: [4, 4, 8] as IntVec3,
  };
  const { boxes } = shellOf(makeTallRoom('shoji_lattice', [win], 6));
  const [y0, y1] = openingVerticalSpan(win);
  const jambL = boxes.find((b) => b.id === 'op_w_mill_jl');
  const sill = boxes.find((b) => b.id === 'op_w_mill_sill');
  const header = boxes.find((b) => b.id === 'op_w_mill_hd');
  assert.ok(jambL && sill && header);
  assert.deepEqual([jambL.from_16[1], jambL.to_16[1]], [y0, y1]);
  assert.deepEqual([sill.from_16[1], sill.to_16[1]], [y0 - 1.6, y0 + 0.6]);
  assert.deepEqual([header.from_16[1], header.to_16[1]], [y1 - 0.3, y1 + 1.8]);
};

testHighWindowAllWallsAndStyles();
testLowSillWindowPreservesDado();
testStackedAndFullHeightOpenings();
testWindowMillworkUsesSameVerticalSpan();
