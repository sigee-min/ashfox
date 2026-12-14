import { testStructure } from '../support/interior';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { diningSeats } from '../support/facing';
import { socketModel } from '../support/facing';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';

import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';

import { generateTranslucentWindowPanes } from '../../src/compiler/structure/interior/sunShaft';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';
import type { CardinalFacing } from '../../src/project/structure/contract';
import { shellOf, snapshotOf, solidsOf, solidBoxFlags } from '../support/interior';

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
  ...solidBoxFlags,
  tile_id: 'oak_planks',
  layer: 'opaque',
  semantic_tag: 'ceiling_beam',
});

const auditGeometry = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) => {
  const mounts = compileInteriorProps(room.props ?? []).custom_mounts;
  const circulation = buildCirculationSnapshot(room, testStructure(room, []), boxes, mounts);
  const ir = {
    room_id: room.room_id,
    units_per_block: 16 as const,
    boxes,
    clear_path_cells: circulation.clear_path_cells,
    corbel_blocked_cells: [],
  };
  const nbt = lowerInteriorToVanillaNbt(testStructureCatalog.blocks, room, ir);
  const audit = evaluateInteriorAudit(testStructureCatalog, {
    room,
    ir,
    mounts,
    circulation,
    solids: solidsOf(room),
    sunShafts: [],
    playableMeta: emitPlayableInteriorMeta(testStructureCatalog, room, ir, [], 'timber_room'),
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
    const ceiling: SubVoxelBoxIR = { ...aboveWindow, fixture: 'overhead' };
    assert.ok(auditGeometry(room, [ceiling]).circulation.passed, wall);
    const throughAperture = auditGeometry(room, [beam(x, z, 40)]);
    assert.equal(throughAperture.circulation.blocked_opening_count, 1, wall);
    const furniture = auditGeometry(room, [{ ...aboveWindow, semantic_tag: 'ceiling_beam' }]);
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
    props: [
      {
        id: 'table',
        ...socketModel('std.station', 3, 1, ['north']),
        at: [4, 1, 4],
        size: [3, 1],
        facing: 'north',
      },
    ],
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
        testStructureCatalog,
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
  const result = buildSculptedVolumes(testStructureCatalog, {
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

const solidBox = (
  id: string,
  x: number,
  z: number,
  fromY16: number,
  toY16: number,
  semantic_tag = 'prop',
): SubVoxelBoxIR => ({
  id,
  from_16: [x * 16, fromY16, z * 16],
  to_16: [(x + 1) * 16, toY16, (z + 1) * 16],
  ...solidBoxFlags,
  tile_id: 'oak_planks',
  layer: 'opaque',
  semantic_tag,
});

const compileRoomBoxes = (room: InteriorRoomInput): SubVoxelBoxIR[] => [
  ...buildSculptedVolumes(testStructureCatalog, room).boxes,
];

const MEZ_LOFT = {
  kind: 'mezzanine',
  id: 'loft',
  on: 'north',
  depth: 4,
  y_offset_b: 3,
  railing: 'timber',
} as const;

const testMezzanineOverheadAndSupportAccess = (): void => {
  for (const facing of ['north', 'east', 'south', 'west'] as const) {
    const [dx, dz] = STEP[facing];
    const room: InteriorRoomInput = {
      ...BASE_ROOM,
      bounds_to: [10, 7, 10],
      volumes: [MEZ_LOFT],
      props: [
        {
          id: 'seat',
          ...socketModel('std.sit', 1, 1),
          zone_id: 'loft',
          at: [3, 4, 2],
          facing,
          facing_explicit: true,
        },
        {
          id: 'desk',
          ...socketModel('std.station', 3, 1, ['north']),
          zone_id: 'loft',
          at: [7, 4, 2],
          facing,
          facing_explicit: true,
        },
      ],
      stories: [
        {
          id: 'notes',
          kind: 'tavern_meal',
          on_target: 'desk',
          surface_y_16: 80,
          center_xz_16: [120, 40],
          facing,
          facing_source: 'inherited',
        },
      ],
    };

    const base = [...buildSculptedVolumes(testStructureCatalog, room).boxes];
    const clear = auditGeometry(room, [
      ...base,
      solidBox('bm_s', 3 + dx, 2 + dz, 96, 112, 'ceiling_beam'),
      solidBox('bm_d', 7 + dx, 2 + dz, 96, 112, 'ceiling_beam'),
    ]);
    assert.deepEqual(clear.circulation.blocked_seat_ids, [], facing);
    assert.deepEqual(clear.circulation.blocked_station_ids, [], facing);
    assert.deepEqual(clear.circulation.blocked_story_ids, [], facing);
    assert.equal(clear.circulation.passed, true, facing);
    const blocked = auditGeometry(room, [
      ...base,
      solidBox('bm_s', 3 + dx, 2 + dz, 95, 112, 'ceiling_beam'),
      solidBox('bm_d', 7 + dx, 2 + dz, 95, 112, 'ceiling_beam'),
    ]);
    assert.deepEqual(blocked.circulation.blocked_seat_ids, ['seat'], facing);
    assert.deepEqual(blocked.circulation.blocked_station_ids, ['desk'], facing);
    assert.deepEqual(blocked.circulation.blocked_story_ids, ['notes'], facing);
    assert.equal(blocked.circulation.passed, false, facing);
    const noDeck = auditGeometry(room, []);
    assert.deepEqual(noDeck.circulation.blocked_seat_ids, ['seat'], `${facing} unsupported`);
    assert.deepEqual(noDeck.circulation.blocked_station_ids, ['desk'], `${facing} unsupported`);
  }
};

const testMezzanineSiblingDiningChairBlocking = (): void => {
  const mez = { ...MEZ_LOFT, depth: 5 } as const;
  for (const facing of ['north', 'east', 'south', 'west'] as const) {
    const dine = {
      id: 'dine',
      ...socketModel('std.station', 2, 1),
      zone_id: 'loft',
      at: [4, 4, 3] as [number, number, number],
      size: [2, 1] as [number, number],

      facing,
      facing_explicit: true,
    };
    const room: InteriorRoomInput = {
      ...BASE_ROOM,
      bounds_to: [10, 7, 10],
      volumes: [mez],
      props: [dine, ...diningSeats(dine, 4)],
    };
    const baseBoxes = compileRoomBoxes(room);
    assert.deepEqual(auditGeometry(room, baseBoxes).circulation.blocked_seat_ids, [], facing);
    const chairs = diningSeats(dine, 4).map((c) => ({
      cx: c.at[0],
      cz: c.at[2],
      facing: c.facing,
    }));
    const c0 = chairs[0]!;
    const [cx, cz] = [Math.floor(c0.cx), Math.floor(c0.cz)];
    const [fdx, fdz] = STEP[c0.facing];
    const siblings = new Set(chairs.slice(1).map((c) => `${Math.floor(c.cx)},${Math.floor(c.cz)}`));
    const blockers = (Object.values(STEP) as readonly (readonly [number, number])[])
      .filter(([dx, dz]) => !(dx === fdx && dz === fdz) && !siblings.has(`${cx + dx},${cz + dz}`))
      .map(([dx, dz], i) => solidBox(`blk_${i}`, cx + dx, cz + dz, 64, 96));
    assert.equal(blockers.length, 2, `${facing}: chair_0 must share one approach with sibling`);
    const trapped = auditGeometry(room, [...baseBoxes, ...blockers]);
    assert.ok(trapped.circulation.blocked_seat_ids.includes('dine:chair_0'), facing);
    assert.equal(trapped.circulation.passed, false, facing);
  }
};

const testPlatformAndSunkenHeadroomAccess = (): void => {
  const edge_plan = { step: 'south', rail: 'north' } as const;
  const platRoom: InteriorRoomInput = {
    ...BASE_ROOM,
    volumes: [
      { kind: 'platform', id: 'dais', from: [4, 4], size: [3, 3], height_16: 8, edge_plan },
    ],
    props: [
      {
        id: 'p_seat',
        ...socketModel('std.sit', 1, 1),
        zone_id: 'dais',
        at: [5, 1.5, 5],
        facing: 'north',
        facing_explicit: true,
      },
    ],
  };
  const platBase = compileRoomBoxes(platRoom);
  const hi = auditGeometry(platRoom, [...platBase, solidBox('hi', 5, 4, 56, 80, 'ceiling_beam')]);
  assert.deepEqual(hi.circulation.blocked_seat_ids, []);
  const lo = auditGeometry(platRoom, [...platBase, solidBox('lo', 5, 4, 55, 80, 'ceiling_beam')]);
  assert.deepEqual(lo.circulation.blocked_seat_ids, ['p_seat']);
  assert.equal(lo.circulation.passed, false);

  const pitRoom: InteriorRoomInput = {
    ...BASE_ROOM,
    volumes: [{ kind: 'sunken', id: 'pit', from: [4, 4], size: [3, 3], height_16: -8, edge_plan }],
    props: [
      {
        id: 's_seat',
        ...socketModel('std.sit', 1, 1),
        zone_id: 'pit',
        at: [5, 0.5, 5],
        facing: 'north',
        facing_explicit: true,
      },
    ],
  };
  const pitBase = compileRoomBoxes(pitRoom);
  assert.deepEqual(auditGeometry(pitRoom, pitBase).circulation.blocked_seat_ids, []);
  const pitBlocked = auditGeometry(pitRoom, [...pitBase, solidBox('low_obs', 5, 4, 8, 18)]);
  assert.deepEqual(pitBlocked.circulation.blocked_seat_ids, ['s_seat']);
  assert.equal(pitBlocked.circulation.passed, false);
};

const testMezzanineReachabilityIsolation = (): void => {
  const room: InteriorRoomInput = {
    ...BASE_ROOM,
    bounds_to: [10, 7, 10],
    volumes: [{ ...MEZ_LOFT, stair_at: [2, 2] }],
    props: [
      {
        id: 'loft_seat',
        ...socketModel('std.sit', 1, 1),
        zone_id: 'loft',
        at: [7, 4, 2],
        facing: 'east',
        facing_explicit: true,
      },
    ],
  };
  const baseBoxes = compileRoomBoxes(room);
  assert.deepEqual(auditGeometry(room, baseBoxes).circulation.blocked_seat_ids, []);
  const wall = [1, 2, 3, 4].map((z) => solidBox(`div_${z}`, 5, z, 64, 96));
  const cutOff = auditGeometry(room, [...baseBoxes, ...wall]);
  assert.deepEqual(cutOff.circulation.blocked_seat_ids, ['loft_seat']);
  assert.equal(cutOff.circulation.passed, false);

  const detached: InteriorRoomInput = { ...room, volumes: [{ ...MEZ_LOFT, stair_at: [2, 6] }] };
  const detachedBoxes = compileRoomBoxes(detached);
  const noLanding = snapshotOf(detached, detachedBoxes);
  assert.ok(noLanding.clear_path_cells.some(([x, y, z]) => x === 2 && y === 1 && z === 6));
  assert.deepEqual(noLanding.blocked_seat_ids, ['loft_seat']);
  assert.equal(noLanding.blocked_stair_count, 1);
  assert.equal(noLanding.passed, false);

  const withUpperDoor: InteriorRoomInput = {
    ...detached,
    openings: [{ id: 'upper', kind: 'door', wall: 'north', from: [2, 4, 0], to: [2, 5, 0] }],
  };
  const upperEntry = snapshotOf(withUpperDoor, detachedBoxes);
  assert.deepEqual(upperEntry.blocked_seat_ids, []);
  assert.equal(upperEntry.blocked_stair_count, 0);
  assert.equal(upperEntry.passed, true);
};

testWindowApertureAndCeilingClearance();
testWideStationAndStoryAccess();
testProjectedDisplayObstruction();
testClippedAlcoveCarveSpecs();
testDoorApertureObstruction();
testMezzanineOverheadAndSupportAccess();
testMezzanineSiblingDiningChairBlocking();
testPlatformAndSunkenHeadroomAccess();
testMezzanineReachabilityIsolation();
