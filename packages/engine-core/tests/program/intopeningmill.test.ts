import assert from 'node:assert/strict';
import type {
  InteriorOpeningSpan,
  InteriorRoomInput,
  InteriorStairSpan,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import type { CardinalFacing, IntVec3 } from '../../src/project/structure/contract';
import { shellOf } from '../support/interior';

const U = 16;

const BASE_ROOM: InteriorRoomInput = {
  room_id: 'hall_mill',
  kind: 'hall',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    molding: 'timber_cornice',
    ceiling: 'flat',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [],
  volumes: [],
  seed: 7,
};

const stairLandingAt = (cells: readonly IntVec3[]): InteriorStairSpan => ({
  id: 'st_mask',
  style: 'straight',
  y_from: 1,
  y_to: 4,
  facing: 'north',
  exit_facing: 'north',
  step_cells: [[8, 2, 8]],
  entry_cells: cells,
  exit_cells: [],
});

const boxOverlapsCellXZ = (box: SubVoxelBoxIR, cx: number, cz: number): boolean =>
  box.from_16[0] < (cx + 1) * U &&
  box.to_16[0] > cx * U &&
  box.from_16[2] < (cz + 1) * U &&
  box.to_16[2] > cz * U;

const openingBoxes = (boxes: readonly SubVoxelBoxIR[], opId: string): readonly SubVoxelBoxIR[] =>
  boxes.filter((b) => b.id.startsWith(`op_${opId}_`));

const wallTrimBoxes = (boxes: readonly SubVoxelBoxIR[]): readonly SubVoxelBoxIR[] =>
  boxes.filter(
    (b) =>
      b.semantic_tag?.startsWith('baseboard_') ||
      b.semantic_tag?.startsWith('wainscot_') ||
      b.semantic_tag?.startsWith('molding_'),
  );

const assertNoOverlap = (
  boxes: readonly SubVoxelBoxIR[],
  reserved: readonly IntVec3[],
  label: string,
): void => {
  for (const [cx, , cz] of reserved) {
    const hits = boxes.filter((b) => boxOverlapsCellXZ(b, cx, cz));
    assert.deepEqual(
      hits.map((b) => b.id),
      [],
      `${label}: reserved cell (${cx},${cz}) must not be overlapped`,
    );
  }
};

const testWideDoorEndReserved = (): void => {
  for (const hinge of ['left', 'right'] as const) {
    const reserved: IntVec3[] = [[4, 1, 1]];
    const door: InteriorOpeningSpan = {
      id: 'd_end',
      kind: 'door',
      wall: 'north',
      from: [4, 1, 0],
      to: [6, 3, 0],
      hinge,
    };
    const room: InteriorRoomInput = {
      ...BASE_ROOM,
      openings: [door],
      stairs: [stairLandingAt(reserved)],
    };
    const boxes = shellOf(room).boxes;
    assertNoOverlap(wallTrimBoxes(boxes), reserved, `door end reserved (${hinge})`);
    const mill = openingBoxes(boxes, 'd_end');
    const byId = new Map(mill.map((b) => [b.id, b]));
    assert.equal(byId.has('op_d_end_jl'), false, 'left jamb on reserved cell must be omitted');
    assert.ok(byId.has('op_d_end_jr'), 'right jamb on safe cell must remain');
    const hd = byId.get('op_d_end_hd');
    const thr = byId.get('op_d_end_thr');
    assert.ok(hd && thr, 'safe header and threshold must remain');
    assert.equal(hd.from_16[0], 5 * U, 'header clips flush to unreserved run start');
    assert.equal(hd.to_16[0], 7 * U + 2.2, 'header keeps safe right overhang');
    assert.equal(thr.from_16[0], 5 * U, 'threshold clips to unreserved cells 5..6');
    assert.equal(thr.to_16[0], 7 * U);
    assert.equal(
      byId.has('op_d_end_hg0'),
      hinge === 'right',
      `hinge hardware kept only when hinge side is unreserved (${hinge})`,
    );
    assert.equal(byId.has('op_d_end_hg1'), hinge === 'right');
  }
};

const testWideDoorMidpointReserved = (): void => {
  const reserved: IntVec3[] = [[5, 1, 1]];
  const room: InteriorRoomInput = {
    ...BASE_ROOM,
    openings: [
      { id: 'd_mid', kind: 'door', wall: 'north', from: [4, 1, 0], to: [6, 3, 0], hinge: 'left' },
    ],
    stairs: [stairLandingAt(reserved)],
  };
  const boxes = shellOf(room).boxes;
  assertNoOverlap(wallTrimBoxes(boxes), reserved, 'door midpoint reserved');
  const byId = new Map(openingBoxes(boxes, 'd_mid').map((b) => [b.id, b]));
  assert.ok(byId.has('op_d_mid_jl') && byId.has('op_d_mid_jr'), 'both safe jambs remain');
  assert.ok(byId.has('op_d_mid_hg0') && byId.has('op_d_mid_hg1'), 'safe left hinges remain');
  const hd0 = byId.get('op_d_mid_hd_0');
  const hd1 = byId.get('op_d_mid_hd_1');
  const thr0 = byId.get('op_d_mid_thr_0');
  const thr1 = byId.get('op_d_mid_thr_1');
  assert.ok(hd0 && hd1 && thr0 && thr1, 'header and threshold split around reserved midpoint');
  assert.deepEqual([hd0.from_16[0], hd0.to_16[0]], [4 * U - 2.2, 5 * U]);
  assert.deepEqual([hd1.from_16[0], hd1.to_16[0]], [6 * U, 7 * U + 2.2]);
  assert.deepEqual([thr0.from_16[0], thr0.to_16[0]], [4 * U, 5 * U]);
  assert.deepEqual([thr1.from_16[0], thr1.to_16[0]], [6 * U, 7 * U]);
};

const testWideWindowAndSillPropsClipped = (): void => {
  const reserved: IntVec3[] = [[4, 1, 1]];
  const room: InteriorRoomInput = {
    ...BASE_ROOM,
    openings: [{ id: 'w_end', kind: 'window', wall: 'north', from: [4, 2, 0], to: [6, 3, 0] }],
    stairs: [stairLandingAt(reserved)],
  };
  const boxes = shellOf(room).boxes;
  assertNoOverlap(wallTrimBoxes(boxes), reserved, 'window end reserved');
  const mill = openingBoxes(boxes, 'w_end');
  const byId = new Map(mill.map((b) => [b.id, b]));
  assert.equal(byId.has('op_w_end_jl'), false);
  assert.ok(byId.has('op_w_end_jr'));
  assert.equal(byId.get('op_w_end_sill')!.from_16[0], 5 * U);
  assert.equal(byId.get('op_w_end_apron')!.from_16[0], 5 * U);
  assert.equal(byId.get('op_w_end_hd')!.from_16[0], 5 * U);
  const sillProps = mill.filter((b) => b.semantic_tag === 'molding_window_sill');
  assert.ok(sillProps.length > 0, 'sill props relocate to the unreserved sill run');
  for (const prop of sillProps) {
    assert.ok(prop.from_16[0] >= 5 * U && prop.to_16[0] <= 6 * U, 'sill prop stays in safe cell 5');
  }
};

const testFlankingOverhangClampedAndFullSkip = (): void => {
  const flankReserved: IntVec3[] = [
    [3, 1, 1],
    [6, 1, 1],
  ];
  const flankRoom: InteriorRoomInput = {
    ...BASE_ROOM,
    openings: [{ id: 'd_flk', kind: 'door', wall: 'north', from: [4, 1, 0], to: [5, 3, 0] }],
    stairs: [stairLandingAt(flankReserved)],
  };
  const flankBoxes = shellOf(flankRoom).boxes;
  assertNoOverlap(wallTrimBoxes(flankBoxes), flankReserved, 'flanking reserved cells');
  const byId = new Map(openingBoxes(flankBoxes, 'd_flk').map((b) => [b.id, b]));
  assert.deepEqual(
    [byId.get('op_d_flk_hd')!.from_16[0], byId.get('op_d_flk_hd')!.to_16[0]],
    [4 * U, 6 * U],
  );
  assert.deepEqual(
    [byId.get('op_d_flk_jl')!.from_16[0], byId.get('op_d_flk_jl')!.to_16[0]],
    [4 * U, 4 * U + 0.4],
  );
  assert.deepEqual(
    [byId.get('op_d_flk_jr')!.from_16[0], byId.get('op_d_flk_jr')!.to_16[0]],
    [6 * U - 0.4, 6 * U],
  );

  const allReserved: IntVec3[] = [
    [4, 1, 1],
    [5, 1, 1],
  ];
  const fullSkipRoom: InteriorRoomInput = {
    ...BASE_ROOM,
    openings: [{ id: 'd_all', kind: 'door', wall: 'north', from: [4, 1, 0], to: [5, 3, 0] }],
    stairs: [stairLandingAt(allReserved)],
  };
  assert.deepEqual(openingBoxes(shellOf(fullSkipRoom).boxes, 'd_all'), []);
};

const testAllFourCardinalWalls = (): void => {
  const cases: readonly {
    wall: CardinalFacing;
    from: IntVec3;
    to: IntVec3;
    reserved: IntVec3;
  }[] = [
    { wall: 'north', from: [4, 1, 0], to: [6, 3, 0], reserved: [4, 1, 1] },
    { wall: 'south', from: [4, 1, 10], to: [6, 3, 10], reserved: [6, 1, 9] },
    { wall: 'west', from: [0, 1, 4], to: [0, 3, 6], reserved: [1, 1, 4] },
    { wall: 'east', from: [10, 1, 4], to: [10, 3, 6], reserved: [9, 1, 6] },
  ];
  for (const c of cases) {
    const room: InteriorRoomInput = {
      ...BASE_ROOM,
      openings: [{ id: `d_${c.wall}`, kind: 'door', wall: c.wall, from: c.from, to: c.to }],
      stairs: [stairLandingAt([c.reserved])],
    };
    const boxes = shellOf(room).boxes;
    assertNoOverlap(wallTrimBoxes(boxes), [c.reserved], `wall ${c.wall}`);
    const mill = openingBoxes(boxes, `d_${c.wall}`);
    assert.ok(mill.length >= 3, `${c.wall}: safe cells keep clipped header, threshold, and jamb`);
  }
};

testWideDoorEndReserved();
testWideDoorMidpointReserved();
testWideWindowAndSillPropsClipped();
testFlankingOverhangClampedAndFullSkip();
testAllFourCardinalWalls();
