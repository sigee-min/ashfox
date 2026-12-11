import assert from 'node:assert/strict';
import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';
import { generateTranslucentWindowPanes } from '../../src/compiler/structure/interior/sunShaft';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';
import type { CardinalFacing } from '../../src/project/structure/contract';
import { shellOf, snapshotOf, solidsOf } from '../support/interior';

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
  const nbt = lowerInteriorToVanillaNbt(room, ir);
  const audit = evaluateInteriorAudit({
    room,
    ir,
    circulation,
    solids: solidsOf(room),
    sunShafts: [],
    playableMeta: emitPlayableInteriorMeta(room, ir, [], 'timber_room'),
    nbt,
  });
  return { circulation, audit, nbt };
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
        facing_source: 'inherited',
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

const assertOpeningVerdict = (result: ReturnType<typeof auditGeometry>, blocked: boolean): void => {
  const { circulation, audit, nbt } = result;
  assert.equal(nbt.clearance.passed, true);
  assert.equal(nbt.clearance.blocked_opening_count, 0);
  assert.equal(circulation.blocked_opening_count, blocked ? 1 : 0);
  assert.equal(audit.metrics.blocked_opening_count, circulation.blocked_opening_count);
  assert.equal(circulation.passed, !blocked);
  for (const id of ['unblocked_openings', 'canonical_clearance']) {
    assert.equal(audit.hard_gates.find((g) => g.id === id)!.passed, !blocked, id);
  }
  for (const id of ['vanilla_unblocked_openings', 'vanilla_clearance', 'canonical_headroom']) {
    assert.equal(audit.hard_gates.find((g) => g.id === id)!.passed, true, id);
  }
};

const testProjectedDisplayObstruction = (): void => {
  for (const [kind, wall, x, z] of [
    ['window', 'north', 5, 0],
    ['bay_window', 'east', 10, 5],
    ['window', 'south', 5, 10],
    ['bay_window', 'west', 0, 5],
  ] as const) {
    const [dx, dz] = STEP[wall];
    const evaluateNiche = (at_u: number) => {
      const room: InteriorRoomInput = {
        ...BASE_ROOM,
        openings: [{ id: 'win', kind, wall, from: [x, 2, z], to: [x, 3, z] }],
        volumes: [
          {
            id: 'display',
            kind: 'alcove',
            alcove_kind: 'display',
            wall,
            at_u,
            width_b: 1,
            height_b: 2,
          },
        ],
      };
      // A thin wall gets a projected niche, not a carved recess.
      const { boxes, alcove_carve_specs } = buildSculptedVolumes(
        room,
        new Map([['display', false]]),
      );
      assert.deepEqual(alcove_carve_specs, []);
      assert.ok(
        boxes.some((b) => b.id === 'alc_display_bk' && b.layer === 'opaque'),
        wall,
      );
      const panes = generateTranslucentWindowPanes(room).map((p) => p.box);
      const casing = shellOf(room).boxes.filter((b) =>
        b.semantic_tag?.startsWith('molding_window'),
      );
      return auditGeometry(room, [...boxes, ...panes, ...casing]);
    };
    const clear = evaluateNiche(2);
    const blocked = evaluateNiche(4);
    assertOpeningVerdict(clear, false);
    assertOpeningVerdict(blocked, true);
    assert.deepEqual(blocked.circulation.clear_path_cells, clear.circulation.clear_path_cells);
    assert.equal(blocked.circulation.blocked_door_count, 0);
    assert.ok(
      blocked.circulation.clear_path_cells.some(([cx, , cz]) => cx === x - dx && cz === z - dz),
    );
  }
};

const testClippedAlcoveCarveSpecs = (): void => {
  const edge = {
    id: 'edge',
    kind: 'alcove',
    alcove_kind: 'display',
    wall: 'east',
    at_u: 8,
    width_b: 2,
    height_b: 2,
    y_offset_16: 56,
    depth_16: 6,
  } as const;
  const result = buildSculptedVolumes({
    ...BASE_ROOM,
    volumes: [edge, { ...edge, id: 'outside', at_u: 9 }],
  });
  assert.deepEqual(Object.keys(result).sort(), [
    'alcove_carve_specs',
    'boxes',
    'doorway_clearances',
    'sunken_cells',
  ]);
  assert.deepEqual(result.alcove_carve_specs, [{ pos: [10, 4, 9], wall: 'east', depth_16: 6 }]);
  assert.deepEqual(
    result.boxes.map((box) => box.id),
    ['alc_edge_bk', 'alc_edge_lt'],
  );
};

const testDoorApertureObstruction = (): void => {
  for (const [kind, wall, x, z] of [
    ['door', 'north', 5, 0],
    ['arch', 'east', 10, 5],
    ['arcade', 'south', 5, 10],
    ['door', 'west', 0, 5],
  ] as const) {
    const room: InteriorRoomInput = {
      ...BASE_ROOM,
      openings: [{ id: 'entry', kind, wall, from: [x, 1, z], to: [x, 2, z] }],
    };
    const [dx, dz] = STEP[wall];
    const casing = shellOf(room).boxes.filter((b) => b.semantic_tag === 'molding_door');
    const blockerAt = (bx: number, bz: number): SubVoxelBoxIR => ({
      ...beam(bx, bz, 0),
      id: 'opaque_aperture_blocker',
      semantic_tag: 'prop',
      to_16: [(bx + 1) * 16, 48, (bz + 1) * 16],
    });
    // The same wall-cell box touches the side of the aperture, then occupies it.
    const clear = auditGeometry(room, [...casing, blockerAt(x + Math.abs(dz), z + Math.abs(dx))]);
    const blocked = auditGeometry(room, [...casing, blockerAt(x, z)]);
    assertOpeningVerdict(clear, false);
    assertOpeningVerdict(blocked, true);
    assert.deepEqual(blocked.circulation.blocked_door_ids, ['entry']);
    assert.equal(blocked.circulation.blocked_door_count, 1);
    assert.equal(blocked.audit.hard_gates.find((g) => g.id === 'clear_path_bfs')!.passed, false);
    assert.deepEqual(blocked.nbt, clear.nbt, 'vanilla lowering drops the opaque blocker');
    assert.deepEqual(blocked.circulation.clear_path_cells, clear.circulation.clear_path_cells);
    assert.ok(
      blocked.circulation.clear_path_cells.some(([cx, , cz]) => cx === x - dx && cz === z - dz),
    );
  }
};

testWindowApertureAndCeilingClearance();
testWideStationAndStoryAccess();
testProjectedDisplayObstruction();
testClippedAlcoveCarveSpecs();
testDoorApertureObstruction();
