import assert from 'node:assert/strict';
import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import type { CardinalFacing } from '../../src/project/structure/contract';
import { snapshotOf, solidsOf } from '../support/interior';

const BASE_ROOM: InteriorRoomInput = {
  room_id: 'r',
  kind: 'hall',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [],
  volumes: [],
  seed: 1,
};

const STEP: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const beam = (x: number, z: number, bottom16: number): SubVoxelBoxIR => ({
  id: `beam_${x}_${z}`,
  from_16: [x * 16, 16 + bottom16, z * 16],
  to_16: [(x + 1) * 16, 64, (z + 1) * 16],
  tile_id: 'oak_planks',
  layer: 'opaque',
  semantic_tag: 'ceiling_beam',
});

const auditGeometry = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) => {
  const circulation = snapshotOf(room, boxes);
  const ir = {
    room_id: room.room_id,
    units_per_block: 16 as const,
    boxes,
    clear_path_cells: circulation.clear_path_cells,
    corbel_blocked_cells: [],
  };
  const audit = evaluateInteriorAudit({
    room,
    ir,
    circulation,
    solids: solidsOf(room),
    sunShafts: [],
    playableMeta: emitPlayableInteriorMeta(room, ir, []),
  });
  return { circulation, audit };
};

const testWindowApertureAndCeilingClearance = (): void => {
  for (const [wall, x, z] of [
    ['north', 5, 0],
    ['east', 10, 5],
    ['south', 5, 10],
    ['west', 0, 5],
  ] as const) {
    const room: InteriorRoomInput = {
      ...BASE_ROOM,
      bounds_to: [10, 4, 10],
      stairs: [],
      openings: [{ id: 'win', kind: 'window', wall, from: [x, 2, z], to: [x, 3, z] }],
    };
    const [dx, dz] = STEP[wall];
    const aboveWindow = beam(x - dx, z - dz, 40);
    const ceiling: SubVoxelBoxIR = { ...aboveWindow, semantic_tag: 'ceiling_beamed' };
    assert.ok(auditGeometry(room, [ceiling]).circulation.passed, wall);
    const throughAperture = auditGeometry(room, [beam(x, z, 40)]);
    assert.equal(throughAperture.circulation.blocked_opening_count, 1, wall);
    const furniture = auditGeometry(room, [{ ...aboveWindow, semantic_tag: 'prop' }]);
    assert.equal(furniture.circulation.blocked_opening_count, 1, wall);
    assert.equal(
      furniture.audit.hard_gates.find((g) => g.id === 'canonical_clearance')!.passed,
      false,
    );
  }
};

const testWideStationAndStoryAccess = (): void => {
  const room: InteriorRoomInput = {
    ...BASE_ROOM,
    stairs: [],
    openings: [],
    props: [{ id: 'table', kind: 'table', at: [4, 1, 4], size: [3, 1], facing: 'north' }],
    stories: [
      {
        id: 'meal',
        kind: 'tavern_meal',
        on_target: 'table',
        surface_y_16: 32,
        center_xz_16: [88, 72],
        facing: 'north',
      },
    ],
  };
  const solid = (x: number, z: number): SubVoxelBoxIR => ({
    ...beam(x, z, 0),
    semantic_tag: 'prop',
  });
  const table = [solid(4, 4), solid(5, 4), solid(6, 4)];
  const centralCellsBlocked = [...table, solid(5, 3), solid(5, 5)];
  const open = auditGeometry(room, centralCellsBlocked);
  assert.equal(open.circulation.blocked_seat_count, 0);
  assert.ok(open.circulation.passed);
  const closed = auditGeometry(room, [
    ...centralCellsBlocked,
    solid(4, 3),
    solid(4, 5),
    solid(6, 3),
    solid(6, 5),
    solid(3, 4),
    solid(7, 4),
  ]);
  assert.equal(closed.circulation.blocked_seat_count, 2);
  assert.deepEqual(closed.circulation.blocked_station_ids, ['table']);
  assert.deepEqual(closed.circulation.blocked_story_ids, ['meal']);
  const gate = closed.audit.hard_gates.find((g) => g.id === 'canonical_clearance')!;
  assert.equal(gate.passed, false);
  assert.match(gate.message, /2 blocked seat\/station/);
  assert.match(gate.message, /0 blocked opening/);
  assert.match(gate.message, /headroom/);
  assert.match(gate.message, /reachable cell/);
};

testWindowApertureAndCeilingClearance();
testWideStationAndStoryAccess();
