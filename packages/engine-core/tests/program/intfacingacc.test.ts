import assert from 'node:assert/strict';
import type { CardinalFacing } from '../../src/project/structure/contract';
import { OPPOSITE } from '../../src/compiler/structure/gridQuery';
import type {
  InteriorPropKind,
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorVolumeSpec,
} from '../../src/compiler/structure/interior/contract';
import {
  evaluateInteriorAccess,
  evaluateStationAccess,
  hasDiningChairEntryAccess,
  hasSeatEntryAccess,
  isWallBackedFrontBlockedWithOpenBack,
} from '../../src/compiler/structure/interior/facingAccess';
import { evaluateInteriorSemanticGates } from '../../src/compiler/structure/interior/facingAudit';
import {
  FACING_DIR,
  backCellsOfRect,
  findFocalAlongRay,
  findPropAtCell,
  frontCellsOfRect,
  propCellRect,
  sideCellsOfRect,
} from '../../src/compiler/structure/interior/facingEnv';
import { solvePropFacings } from '../../src/compiler/structure/interior/facingSolver';
import { compileInteriorProps } from '../../src/compiler/structure/interior/props';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import { structureOf } from '../support/interior';

const FACINGS: readonly CardinalFacing[] = ['north', 'south', 'east', 'west'];

const makeRoom = (
  props: readonly InteriorPropSpec[],
  volumes: readonly InteriorVolumeSpec[] = [],
): InteriorRoomInput => ({
  room_id: 'r1',
  kind: 'living',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [{ id: 'door_s', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
  volumes,
  props,
  stories: [],
  draperies: [],
  seed: 7,
});

const propAt = (
  id: string,
  x: number,
  z: number,
  kind: InteriorPropKind = 'woodpile',
): InteriorPropSpec => ({
  id,
  kind,
  at: [x, 1, z],
  size: [1, 1],
  facing: 'north',
  facing_explicit: true,
});

/** Reachable floor grid matching facingSolver cell-openness (every empty in-bounds cell is open). */
const openGridOf = (room: InteriorRoomInput) => {
  const structure = structureOf(room);
  const { bounds, partitionCells } = structure;
  const props = room.props ?? [];
  const reachable = new Set<number>();
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      const key = packCellKey(x, z);
      if (!partitionCells.has(key) && !findPropAtCell(x, z, bounds.floorY, '', props)) {
        reachable.add(key);
      }
    }
  }
  const open = (x: number, z: number): boolean => reachable.has(packCellKey(x, z));
  return { structure, grid: { bounds, partitionCells, reachable }, open };
};

const testWideSeatPartialFrontParity = (): void => {
  const cases = [
    ['focal-dist1-blocked', 'table', false, false, false],
    ['focal-dist1-side-open', 'table', false, true, true],
    ['focal-dist1-back-open', 'table', true, false, true],
    ['nonfocal-partial-front', 'cabinet', false, false, true],
    ['focal-dist2-partial-front', null, false, false, true],
  ] as const;

  for (const kind of ['bench', 'sofa'] as const) {
    for (const facing of FACINGS) {
      for (const [name, frontBlocker, openBack, openSide, expected] of cases) {
        const seat: InteriorPropSpec = {
          id: 'seat',
          kind,
          group_id: 'g1',
          at: [4, 1, 4],
          size: [2, 1],
          facing,
          facing_explicit: true,
        };
        const rect = propCellRect(seat);
        const [fx, fz] = frontCellsOfRect(rect, facing)[0]!;
        const [dx, dz] = FACING_DIR[facing];
        const props: InteriorPropSpec[] = [
          seat,
          frontBlocker !== null
            ? { ...propAt('f0', fx, fz, frontBlocker), group_id: 'g1' }
            : { ...propAt('far', fx + dx, fz + dz, 'table'), group_id: 'g1' },
          ...backCellsOfRect(rect, facing)
            .filter((_, i) => !(openBack && i === 0))
            .map(([x, z], i) => propAt(`b_${i}`, x, z)),
          ...sideCellsOfRect(rect, facing)
            .filter((_, i) => !(openSide && i === 0))
            .map(([x, z], i) => propAt(`s_${i}`, x, z)),
        ];
        const room = makeRoom(props);
        const { structure, grid, open } = openGridOf(room);
        const focal = findFocalAlongRay(rect, facing, 1, seat.id, { room, ...structure }, props, 1);
        const policyOk = hasSeatEntryAccess(rect, facing, focal !== null, open);
        const auditOk = !evaluateInteriorAccess(room, grid).blocked_seat_ids.includes(seat.id);
        assert.equal(policyOk, expected, `${kind}/${facing}/${name} policy`);
        assert.equal(auditOk, expected, `${kind}/${facing}/${name} audit`);
      }
    }
  }

  // Wide seat with fully blocked non-focal front rotates away to an accessible facing.
  const seat: InteriorPropSpec = {
    id: 'seat',
    kind: 'bench',
    at: [4, 1, 4],
    size: [2, 1],
    facing: 'north',
    facing_explicit: false,
  };
  const room = makeRoom([seat, propAt('b0', 4, 3), propAt('b1', 5, 3)]);
  const solved = solvePropFacings(room, room.props!, structureOf(room));
  assert.notEqual(solved[0]?.facing, 'north');
  const solvedRoom = makeRoom(solved);
  assert.deepEqual(
    evaluateInteriorAccess(solvedRoom, openGridOf(solvedRoom).grid).blocked_seat_ids,
    [],
  );

  // Competing-candidate regression: adjacent same-group focal + partially open north front used to
  // win despite blocked back/side entry; solver must pick the accessible east-facing alternative.
  const wideSeat: InteriorPropSpec = {
    id: 'wide_seat',
    kind: 'sofa',
    group_id: 'g1',
    at: [4, 1, 4],
    size: [2, 2],
    facing: 'north',
    facing_explicit: false,
  };
  const competingProps: InteriorPropSpec[] = [
    wideSeat,
    { ...propAt('focal_n', 4, 3, 'table'), group_id: 'g1' },
    propAt('focal_e', 6, 4, 'table'),
    propAt('e1', 6, 5),
    propAt('s0', 4, 6),
    propAt('s1', 5, 6),
    propAt('w0', 3, 4),
    propAt('w1', 3, 5),
  ];
  const competingInitial = makeRoom(competingProps);
  const { grid: initialGrid, open: initialOpen } = openGridOf(competingInitial);
  assert.equal(
    hasSeatEntryAccess(propCellRect(wideSeat), 'north', true, initialOpen),
    false,
    'north facing with adjacent focal and blocked back/sides is inaccessible',
  );
  assert.deepEqual(evaluateInteriorAccess(competingInitial, initialGrid).blocked_seat_ids, [
    'wide_seat',
  ]);
  const competingSolved = solvePropFacings(
    competingInitial,
    competingProps,
    structureOf(competingInitial),
  );
  assert.equal(competingSolved[0]?.facing, 'east');
  const competingRoom = makeRoom(competingSolved);
  assert.deepEqual(
    evaluateInteriorAccess(competingRoom, openGridOf(competingRoom).grid).blocked_seat_ids,
    [],
  );
  const competingCompiled = compileInteriorProps(
    competingSolved,
    competingRoom.style_dna,
    competingRoom.seed,
  );
  const competingSnapshot = buildCirculationSnapshot(
    competingRoom,
    structureOf(competingRoom),
    competingCompiled.boxes,
  );
  const seatEntryGate = evaluateInteriorSemanticGates(competingRoom, competingSnapshot).find(
    (g) => g.id === 'blocked_seat_entry',
  );
  assert.ok(seatEntryGate && seatEntryGate.passed, `wide_seat: ${seatEntryGate?.message}`);
};

const testPairedSeatDeskCounterExceptions = (): void => {
  const deskKinds: readonly InteriorPropKind[] = [
    'counter',
    'l_counter',
    'terminal',
    'console_terminal',
  ];
  const cases = [
    ['seat-blocked-sides', 'chair', true, 'blocked', false],
    ['seat-open-side', 'chair', false, 'paired_seat_side_open', true],
    ['nonseat-open-side', 'cabinet', false, 'blocked', false],
  ] as const;

  for (const kind of deskKinds) {
    for (const facing of FACINGS) {
      for (const [name, frontKind, blockSides, expectedMode, expectedAccess] of cases) {
        const station: InteriorPropSpec = {
          id: 'st',
          kind,
          at: [4, 1, 4],
          size: [1, 1],
          facing,
          facing_explicit: false,
        };
        const rect = propCellRect(station);
        const [fx, fz] = frontCellsOfRect(rect, facing)[0]!;
        const props: InteriorPropSpec[] = [
          station,
          propAt('front', fx, fz, frontKind),
          ...(blockSides
            ? sideCellsOfRect(rect, facing).map(([x, z], i) => propAt(`side_${i}`, x, z))
            : []),
        ];
        const room = makeRoom(props);
        const { structure, grid, open } = openGridOf(room);
        const res = evaluateStationAccess(station, rect, facing, props, open);
        const auditOk = !evaluateInteriorAccess(room, grid).blocked_station_ids.includes(
          station.id,
        );
        assert.equal(res.mode, expectedMode, `${kind}/${facing}/${name} mode`);
        assert.equal(res.accessible, expectedAccess, `${kind}/${facing}/${name} policy`);
        assert.equal(auditOk, expectedAccess, `${kind}/${facing}/${name} audit`);

        const solved = solvePropFacings(room, props, structure);
        const next = solved[0]!.facing;
        if (expectedAccess) assert.equal(next, facing, `${kind}/${facing}/${name} keeps facing`);
        else if (blockSides)
          assert.equal(next, OPPOSITE[facing], `${kind}/${facing}/${name} flips`);
        else assert.notEqual(next, facing, `${kind}/${facing}/${name} avoids blocked front`);
        const solvedRoom = makeRoom(solved);
        assert.equal(
          evaluateInteriorAccess(
            solvedRoom,
            openGridOf(solvedRoom).grid,
          ).blocked_station_ids.includes(station.id),
          false,
          `${kind}/${facing}/${name} solved passes audit`,
        );
      }
    }
  }

  // Wide counter with paired seat on one front cell and open second front cell is front_open.
  const wideCounter: InteriorPropSpec = {
    id: 'wide_c',
    kind: 'counter',
    at: [4, 1, 4],
    size: [2, 1],
    facing: 'north',
    facing_explicit: true,
  };
  const wideRoom = makeRoom([
    wideCounter,
    propAt('stool', 4, 3, 'stool'),
    propAt('s0', 3, 4),
    propAt('s1', 6, 4),
  ]);
  const { grid, open } = openGridOf(wideRoom);
  assert.deepEqual(
    evaluateStationAccess(wideCounter, propCellRect(wideCounter), 'north', wideRoom.props!, open),
    { accessible: true, mode: 'front_open', pairedSeat: true },
  );
  assert.deepEqual(evaluateInteriorAccess(wideRoom, grid).blocked_station_ids, []);
};

const testNonQualifyingFrontAccessProps = (): void => {
  const nonQualifying: readonly InteriorPropKind[] = [
    'barrel_rack',
    'holo_screen',
    'shelving',
    'cabinet',
    'fireplace',
    'wardrobe',
    'nightstand',
    'display_case',
  ];

  for (const kind of nonQualifying) {
    for (const facing of FACINGS) {
      const prop: InteriorPropSpec = {
        id: 'st',
        kind,
        at: [4, 1, 4],
        size: [1, 1],
        facing,
        facing_explicit: false,
      };
      const rect = propCellRect(prop);
      const [fx, fz] = frontCellsOfRect(rect, facing)[0]!;
      const props = [prop, propAt('seat', fx, fz, 'chair')];
      const room = makeRoom(props);
      const { structure, grid, open } = openGridOf(room);
      assert.deepEqual(
        evaluateStationAccess(prop, rect, facing, props, open),
        { accessible: false, mode: 'blocked', pairedSeat: false },
        `${kind}/${facing}`,
      );
      assert.ok(evaluateInteriorAccess(room, grid).blocked_station_ids.includes(prop.id));

      const solved = solvePropFacings(room, props, structure);
      assert.notEqual(solved[0]?.facing, facing, `${kind}/${facing} avoids seat-blocked front`);
      const solvedRoom = makeRoom(solved);
      assert.deepEqual(
        evaluateInteriorAccess(solvedRoom, openGridOf(solvedRoom).grid).blocked_station_ids,
        [],
      );
    }
  }

  for (const kind of ['barrel_rack', 'holo_screen'] as const) {
    const prop: InteriorPropSpec = {
      id: 'wide_nq',
      kind,
      at: [4, 1, 4],
      size: [2, 1],
      facing: 'north',
      facing_explicit: true,
    };
    const room = makeRoom([prop, propAt('c', 4, 3, 'chair'), propAt('l', 3, 4), propAt('r', 6, 4)]);
    const { grid, open } = openGridOf(room);
    assert.deepEqual(evaluateStationAccess(prop, propCellRect(prop), 'north', room.props!, open), {
      accessible: true,
      mode: 'front_open',
      pairedSeat: false,
    });
    assert.deepEqual(evaluateInteriorAccess(room, grid).blocked_station_ids, []);
  }
};

const testPerimeterRotationDiningAndAuditParity = (): void => {
  for (const kind of ['bed', 'cooking_stove', 'washstand'] as const) {
    const prop: InteriorPropSpec = {
      id: 'wb',
      kind,
      at: [1, 1, 4],
      size: [1, 1],
      facing: 'east',
      facing_explicit: true,
    };
    const sideOpen = makeRoom([prop, propAt('f', 2, 4)]);
    const { grid: oGrid, open: oOpen } = openGridOf(sideOpen);
    assert.deepEqual(
      evaluateStationAccess(prop, propCellRect(prop), 'east', sideOpen.props!, oOpen),
      { accessible: true, mode: 'perimeter_open', pairedSeat: false },
    );
    assert.deepEqual(evaluateInteriorAccess(sideOpen, oGrid).blocked_station_ids, []);

    const boxed = makeRoom([prop, propAt('f', 2, 4), propAt('n', 1, 3), propAt('s', 1, 5)]);
    const { grid: bGrid, open: bOpen } = openGridOf(boxed);
    assert.deepEqual(evaluateStationAccess(prop, propCellRect(prop), 'east', boxed.props!, bOpen), {
      accessible: false,
      mode: 'blocked',
      pairedSeat: false,
    });
    assert.deepEqual(evaluateInteriorAccess(boxed, bGrid).blocked_station_ids, ['wb']);
  }

  for (const kind of ['table', 'low_table', 'loom', 'quench_trough', 'anvil'] as const) {
    const mid: InteriorPropSpec = {
      id: 'perim',
      kind,
      at: [4, 1, 4],
      size: [2, 1],
      facing: 'north',
      facing_explicit: true,
    };
    const blockers = [
      propAt('n0', 4, 3),
      propAt('n1', 5, 3),
      propAt('s0', 4, 5),
      propAt('s1', 5, 5),
      propAt('w0', 3, 4),
      propAt('e0', 6, 4),
    ];
    const boxed = makeRoom([mid, ...blockers]);
    const { grid: bGrid, open: bOpen } = openGridOf(boxed);
    assert.deepEqual(evaluateStationAccess(mid, propCellRect(mid), 'north', boxed.props!, bOpen), {
      accessible: false,
      mode: 'blocked',
      pairedSeat: false,
    });
    assert.deepEqual(evaluateInteriorAccess(boxed, bGrid).blocked_station_ids, ['perim']);

    const openSide = makeRoom([mid, ...blockers.slice(0, -1)]);
    const { grid: oGrid, open: oOpen } = openGridOf(openSide);
    assert.deepEqual(
      evaluateStationAccess(mid, propCellRect(mid), 'north', openSide.props!, oOpen),
      { accessible: true, mode: 'perimeter_open', pairedSeat: false },
    );
    assert.deepEqual(evaluateInteriorAccess(openSide, oGrid).blocked_station_ids, []);
  }

  // Rotated counter (+90deg: north -> east) flips away from seat-blocked east front with blocked sides.
  const rotProps: InteriorPropSpec[] = [
    {
      id: 'rot_c',
      kind: 'counter',
      at: [4, 1, 4],
      size: [1, 1],
      facing: 'north',
      rotation_deg: 90,
      facing_explicit: false,
    },
    propAt('seat_e', 5, 4, 'chair'),
    propAt('side_n', 4, 3),
    propAt('side_s', 4, 5),
  ];
  const rotRoom = makeRoom(rotProps);
  const rotSolved = solvePropFacings(rotRoom, rotProps, structureOf(rotRoom));
  assert.equal(rotSolved[0]?.facing, 'south');
  const rotDone = makeRoom(rotSolved);
  assert.deepEqual(
    evaluateInteriorAccess(rotDone, openGridOf(rotDone).grid).blocked_station_ids,
    [],
  );

  for (const facing of FACINGS) {
    const [dx, dz] = FACING_DIR[facing];
    assert.equal(
      hasDiningChairEntryAccess(4, 4, facing, (x, z) => x === 4 + dx && z === 4 + dz),
      false,
    );
    assert.equal(
      hasDiningChairEntryAccess(4, 4, facing, (x, z) => x === 4 - dx && z === 4 - dz),
      true,
    );
  }

  // Full semantic audit gate passes after solvePropFacings on previously divergent rooms.
  for (const [id, kind, blockSides] of [
    ['desk_c', 'counter', true],
    ['rack_b', 'barrel_rack', false],
    ['holo_h', 'holo_screen', false],
  ] as const) {
    const props: InteriorPropSpec[] = [
      { id, kind, at: [4, 1, 4], size: [1, 1], facing: 'north', facing_explicit: false },
      propAt('seat_n', 4, 3, 'chair'),
      ...(blockSides
        ? [propAt('side_w', 3, 4, 'woodpile'), propAt('side_e', 5, 4, 'woodpile')]
        : []),
    ];
    const initial = makeRoom(props);
    const solved = solvePropFacings(initial, props, structureOf(initial));
    const room = makeRoom(solved);
    const compiled = compileInteriorProps(solved, room.style_dna, room.seed);
    const snapshot = buildCirculationSnapshot(room, structureOf(room), compiled.boxes);
    const gate = evaluateInteriorSemanticGates(room, snapshot).find(
      (g) => g.id === 'blocked_station_access',
    );
    assert.ok(gate && gate.passed, `${id}: ${gate?.message}`);
  }

  // Partially wall-backed perimeter station (2x2 stove) with blocked north front and one open
  // south-back cell preserves perimeter_open access while rotating away from north so
  // backwards_wall_furniture and blocked_station_access both pass.
  const stove: InteriorPropSpec = {
    id: 'stove_wb',
    kind: 'cooking_stove',
    at: [4, 1, 4],
    size: [2, 2],
    facing: 'north',
    facing_explicit: false,
  };
  const stoveProps: InteriorPropSpec[] = [
    stove,
    propAt('front_w', 4, 3, 'woodpile'),
    propAt('front_e', 5, 3, 'woodpile'),
  ];
  const stoveVolumes: InteriorVolumeSpec[] = [
    {
      kind: 'partition',
      id: 'part_back',
      style: 'screen',
      axis: 'x',
      at_pos: 6,
      span_from: 4,
      span_to: 4,
      doorway_width: 0,
    },
  ];
  const stoveInitial = makeRoom(stoveProps, stoveVolumes);
  const { structure: stoveStruct, open: stoveOpen } = openGridOf(stoveInitial);
  assert.equal(stoveStruct.partitionCells.has(packCellKey(4, 6)), true);
  assert.equal(stoveStruct.partitionCells.has(packCellKey(5, 6)), false);
  assert.deepEqual(
    evaluateStationAccess(stove, propCellRect(stove), 'north', stoveProps, stoveOpen),
    { accessible: true, mode: 'perimeter_open', pairedSeat: false },
  );
  assert.equal(
    isWallBackedFrontBlockedWithOpenBack(stove, propCellRect(stove), 'north', stoveOpen),
    true,
  );
  const stoveSolved = solvePropFacings(stoveInitial, stoveProps, stoveStruct);
  const stoveFacing = stoveSolved[0]?.facing;
  assert.ok(
    stoveFacing === 'east' || stoveFacing === 'west',
    `expected open-front east/west facing, got ${stoveFacing}`,
  );
  const stoveRoom = makeRoom(stoveSolved, stoveVolumes);
  const stoveCompiled = compileInteriorProps(stoveSolved, stoveRoom.style_dna, stoveRoom.seed);
  const stoveSnapshot = buildCirculationSnapshot(
    stoveRoom,
    structureOf(stoveRoom),
    stoveCompiled.boxes,
  );
  const stoveGates = evaluateInteriorSemanticGates(stoveRoom, stoveSnapshot);
  for (const gateId of ['backwards_wall_furniture', 'blocked_station_access'] as const) {
    const gate = stoveGates.find((g) => g.id === gateId);
    assert.ok(gate && gate.passed, `${gateId}: ${gate?.message}`);
  }
};

testWideSeatPartialFrontParity();
testPairedSeatDeskCounterExceptions();
testNonQualifyingFrontAccessProps();
testPerimeterRotationDiningAndAuditParity();
console.log('ashfox interior facing entry policy parity tests ok');
