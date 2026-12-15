import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { shellOf, solveRoom } from '../support/interior';

const DECOR_TAGS = new Set(['wall_sconce', 'wall_frame', 'wall_shelf', 'wall_frame_ladder']);

const isWallDecor = (box: SubVoxelBoxIR): boolean =>
  box.semantic_tag !== undefined && DECOR_TAGS.has(box.semantic_tag);

const makeRoom = (
  overrides: Partial<
    Pick<
      InteriorRoomInput,
      'room_id' | 'kind' | 'bounds_to' | 'openings' | 'stairs' | 'volumes' | 'props' | 'program'
    >
  > = {},
): InteriorRoomInput => ({
  room_id: 'hearth_room',
  kind: 'living',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0.5 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'stone_plinth',
    wainscot: 'paneled',
    molding: 'timber_cornice',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [11, 5, 9],
  openings: [{ id: 'd_south', kind: 'door', wall: 'south', from: [5, 1, 9], to: [5, 2, 9] }],
  volumes: [],
  props: [],
  stories: [],
  draperies: [],
  seed: 17,
  ...overrides,
});

const focalCenterU = (prop: InteriorPropSpec, alongX: boolean): number => {
  const [wB, dB] = prop.size ?? [1, 1];
  const [rw, rd] = prop.facing === 'east' || prop.facing === 'west' ? [dB, wB] : [wB, dB];
  return Math.floor(alongX ? prop.at[0] + rw * 0.5 : prop.at[2] + rd * 0.5);
};

const testShellIsPlacementInvariant = (): void => {
  const room = makeRoom({
    props: [
      {
        id: 'fp',
        asset_alias: 'fire',
        material: 'stone',
        profile: { ...boxProfile(2, 37 / 16), access: ['north'] },
        against: 'wall',
        at: [5, 1, 1],
        size: [2, 1],
        facing: 'south',
      },
    ],
  });
  const shell = shellOf(room);
  assert.equal(
    shell.boxes.some(isWallDecor),
    false,
    'placement-invariant shell must not emit furniture-dependent wall decor',
  );
};

const testNudgedFireplaceAlignsFocalAndFlankingDecor = (): void => {
  // North door at x=4 reserves x=4, z=1..2; fireplace authored at x=4, z=1 must nudge.
  const room = makeRoom({
    bounds_to: [13, 5, 9],
    openings: [
      { id: 'd_south', kind: 'door', wall: 'south', from: [6, 1, 9], to: [6, 2, 9] },
      { id: 'd_north', kind: 'door', wall: 'north', from: [4, 1, 0], to: [4, 2, 0] },
    ],
    props: [
      {
        id: 'fp',
        asset_alias: 'fire',
        material: 'stone',
        profile: { ...boxProfile(2, 37 / 16), access: ['north'] },
        against: 'wall',
        at: [4, 1, 1],
        size: [2, 1],
        facing: 'south',
      },
    ],
  });
  const shell = shellOf(room);
  const solved = solveRoom(room, shell.boxes);
  const placed = solved.placed_props.find((p) => p.id === 'fp');
  assert.ok(placed, 'expected placed fireplace');
  assert.equal(placed.nudged, true, 'fireplace must be nudged away from north door clearance');

  const resolved = solved.resolved_room.props?.find((p) => p.id === 'fp');
  assert.ok(resolved, 'expected resolved fireplace spec');
  assert.notEqual(resolved.at[0], 4, 'resolved fireplace X should differ from authored X');

  const resolvedCenter = focalCenterU(resolved, true);
  const boxIds = new Set(solved.boxes.map((b) => b.id));
  assert.ok(
    boxIds.has(`wt_north_${resolvedCenter}_fr`),
    `expected focal tapestry at resolved center u=${resolvedCenter}`,
  );
  assert.equal(
    boxIds.has('wt_north_5_fr'),
    false,
    'obsolete authored fireplace center must not receive focal tapestry',
  );
  const expectedFlanks = [resolvedCenter - 2, resolvedCenter + 2].filter(
    (u) => u >= 2 && u <= 11 && u !== 4,
  );
  assert.ok(expectedFlanks.length > 0, 'expected at least one unobstructed flank around fireplace');
  for (const flank of expectedFlanks) {
    assert.ok(
      boxIds.has(`ws_north_${flank}_bp`),
      `expected flanking sconce at resolved flank u=${flank}`,
    );
  }
  assert.equal(solved.circulation.blocked_opening_count, 0);
};

const testNudgedStoveAndFacingChangeAlignDecor = (): void => {
  // Stove authored at a north stair landing must nudge; kitchen rack must follow resolved center.
  const room = makeRoom({
    room_id: 'kitchen_hearth',
    kind: 'kitchen',
    program: { tags: [], slots: [], finish: { hanging_rail: true } },
    bounds_to: [11, 5, 11],
    openings: [{ id: 'd_south', kind: 'door', wall: 'south', from: [5, 1, 11], to: [5, 2, 11] }],
    stairs: [
      {
        id: 'st_north',
        style: 'straight',
        y_from: 1,
        y_to: 4,
        facing: 'south',
        exit_facing: 'south',
        step_cells: [[4, 1, 1]],
        entry_cells: [[4, 1, 2]],
        exit_cells: [],
      },
    ],
    props: [
      {
        id: 'stove',
        asset_alias: 'stove',
        material: 'stone',
        profile: { ...boxProfile(2), access: ['north'] },
        against: 'wall',
        at: [4, 1, 1],
        size: [2, 1],
        facing: 'north',
        facing_explicit: false,
      },
    ],
  });
  const solved = solveRoom(room, shellOf(room).boxes);
  const resolved = solved.resolved_room.props?.find((p) => p.id === 'stove');
  assert.ok(resolved, 'expected resolved cooking_stove');
  assert.equal(resolved.facing, 'south', 'wall-backed stove facing should resolve into room');
  assert.notEqual(resolved.at[0], 4, 'stove should nudge off stair shaft cell');

  const resolvedCenter = focalCenterU(resolved, true);
  const boxIds = new Set(solved.boxes.map((b) => b.id));
  assert.ok(
    boxIds.has(`wkr_north_${resolvedCenter}_bar`),
    `expected kitchen rack at resolved stove center u=${resolvedCenter}`,
  );
  assert.equal(
    solved.boxes.some((b) => isWallDecor(b) && b.id.includes('_north_4_')),
    false,
    'stair shaft cell must remain excluded from wall decor',
  );
};

const testDoorStairAndVolumeExclusionsRemainConsistent = (): void => {
  const room = makeRoom({
    bounds_to: [12, 5, 10],
    openings: [
      { id: 'd_south', kind: 'door', wall: 'south', from: [6, 1, 10], to: [6, 2, 10] },
      { id: 'w_north', kind: 'window', wall: 'north', from: [3, 2, 0], to: [3, 3, 0] },
    ],
    stairs: [
      {
        id: 'st_east',
        style: 'straight',
        y_from: 1,
        y_to: 4,
        facing: 'north',
        exit_facing: 'north',
        step_cells: [[11, 1, 5]],
        entry_cells: [[11, 1, 4]],
        exit_cells: [],
      },
    ],
    volumes: [
      {
        kind: 'alcove',
        id: 'alc_north',
        alcove_kind: 'display',
        wall: 'north',
        at_u: 6,
        width_b: 2,
        height_b: 2,
      },
      {
        kind: 'mezzanine',
        id: 'mez_west',
        on: 'west',
        depth: 2,
        y_offset_b: 3,
        railing: 'timber',
      },
    ],
    props: [
      {
        id: 'bed',
        asset_alias: 'sleep',
        against: 'wall',
        profile: boxProfile(2, 1, 2),
        at: [4, 1, 1],
        size: [2, 2],
        facing: 'south',
      },
    ],
  });

  const first = solveRoom(room, shellOf(room).boxes);
  const second = solveRoom(room, shellOf(room).boxes);
  assert.deepEqual(
    first.boxes.filter(isWallDecor),
    second.boxes.filter(isWallDecor),
    'resolved wall decor must be deterministic',
  );

  const decorIds = first.boxes.filter(isWallDecor).map((b) => b.id);
  // Window on north wall at u=3 (flank of bed at u=5 -> 5-2=3) must be skipped.
  assert.equal(
    decorIds.some((id) => id.includes('_north_3_')),
    false,
    'window cell on north wall must remain excluded',
  );
  // Alcove on north wall spans baseU+at_u = 1+6 = 7..8 (flank of bed at u=5 -> 5+2=7) must be skipped.
  assert.equal(
    decorIds.some((id) => id.includes('_north_7_') || id.includes('_north_8_')),
    false,
    'alcove cells on north wall must remain excluded',
  );
  // Mezzanine on west wall must exclude all west wall decor.
  assert.equal(
    decorIds.some((id) => id.includes('_west_')),
    false,
    'mezzanine wall must remain excluded from wall decor',
  );
  // Stair shaft (u=5) and landing (u=4) on east wall must remain excluded.
  assert.equal(
    decorIds.some((id) => id.includes('_east_4_') || id.includes('_east_5_')),
    false,
    'stair shaft and landing cells must remain excluded from wall decor',
  );
  assert.equal(first.circulation.blocked_opening_count, 0);
};

testShellIsPlacementInvariant();
testNudgedFireplaceAlignsFocalAndFlankingDecor();
testNudgedStoveAndFacingChangeAlignDecor();
testDoorStairAndVolumeExclusionsRemainConsistent();
console.log('ashfox resolved interior wall decor regression tests ok');
