import assert from 'node:assert/strict';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorVolumeSpec,
} from '../../src/compiler/structure/interior/contract';
import {
  evaluateInteriorAccess,
  evaluateStationAccess,
  hasSeatEntryAccess,
  isWallBackedFrontBlockedWithOpenBack,
} from '../../src/compiler/structure/interior/facingAccess';
import { evaluateInteriorSemanticGates } from '../../src/compiler/structure/interior/facingAudit';
import { facingOccupancyFor, propCellRect } from '../../src/compiler/structure/interior/facingEnv';
import { placedProps } from '../support/facing';

import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import { makeRoom, openGridOf, propAt } from '../support/facing';
import { boxProfile, structureOf } from '../support/interior';

const testWideSeatSemanticGate = (): void => {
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
  // Keep the circulation spine clear of the south blockers during placement.
  const competingInitial: InteriorRoomInput = {
    ...makeRoom(competingProps),
    bounds_to: [10, 5, 14],
    openings: [{ id: 'door_s', kind: 'door', wall: 'south', from: [5, 1, 14], to: [5, 2, 14] }],
  };
  const { grid: initialGrid, open: initialOpen } = openGridOf(competingInitial);
  assert.equal(
    hasSeatEntryAccess(propCellRect(wideSeat), 'north', true, initialOpen),
    false,
    'north facing with adjacent focal and blocked back/sides is inaccessible',
  );
  assert.deepEqual(evaluateInteriorAccess(competingInitial, initialGrid).blocked_seat_ids, [
    'wide_seat',
  ]);
  const competingSolved = placedProps(
    competingInitial,
    competingProps,
    structureOf(competingInitial),
  );
  assert.deepEqual(
    competingSolved.map((prop) => prop.at),
    competingProps.map((prop) => prop.at),
    'all blockers must still occupy their intended cells when facing is scored',
  );
  assert.equal(competingSolved[0]?.facing, 'east');
  const competingRoom = { ...competingInitial, props: competingSolved };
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

const testStationSemanticGates = (): void => {
  // Full semantic audit gate passes after placedProps on previously divergent rooms.
  for (const [id, contact, blockSides] of [
    ['desk_c', undefined, true],
    ['rack_b', 'wood', false],
    ['holo_h', 'metal', false],
  ] as const) {
    const props: InteriorPropSpec[] = [
      {
        id,
        ...(contact
          ? {
              asset_alias: id,
              material: contact,
              profile: { ...boxProfile(), access: ['north'] as const },
            }
          : { kind: 'counter' as const }),
        at: [4, 1, 4],
        size: [1, 1],
        facing: 'north',
        facing_explicit: false,
      },
      propAt('seat_n', 4, 3, 'chair'),
      ...(blockSides ? [propAt('side_w', 3, 4), propAt('side_e', 5, 4)] : []),
    ];
    const initial = makeRoom(props);
    const solved = placedProps(initial, props, structureOf(initial));
    const room = makeRoom(solved);
    const compiled = compileInteriorProps(solved, room.style_dna, room.seed);
    const snapshot = buildCirculationSnapshot(
      room,
      structureOf(room),
      compiled.boxes,
      compiled.custom_mounts,
    );
    const gate = evaluateInteriorSemanticGates(room, snapshot).find(
      (g) => g.id === 'blocked_station_access',
    );
    assert.ok(gate && gate.passed, `${id}: ${gate?.message}`);
  }

  // A blocked declared front is inaccessible even with an open rear cell.
  const stove: InteriorPropSpec = {
    id: 'stove_wb',
    asset_alias: 'stove',
    material: 'stone',
    profile: { ...boxProfile(2, 1, 2), access: ['north'] },
    against: 'wall',
    at: [4, 1, 4],
    size: [2, 2],
    facing: 'north',
    facing_explicit: false,
  };
  const stoveProps: InteriorPropSpec[] = [stove, propAt('front_w', 4, 3), propAt('front_e', 5, 3)];
  const stoveVolumes: InteriorVolumeSpec[] = [
    {
      kind: 'partition',
      id: 'part_back',
      style: 'screen',
      axis: 'x',
      at_pos: 6,
      span_from: 4,
      span_to: 4,
      doorway_at: 4,
      doorway_width: 0,
    },
  ];
  // The west wall supports the entire two-cell edge, unlike the partial partition.
  const stoveInitial: InteriorRoomInput = {
    ...makeRoom(stoveProps, stoveVolumes),
    bounds_from: [3, 0, 0],
  };
  const { structure: stoveStruct, open: stoveOpen } = openGridOf(stoveInitial);
  assert.equal(stoveStruct.partitionCells.has(packCellKey(4, 6)), true);
  assert.equal(stoveStruct.partitionCells.has(packCellKey(5, 6)), false);
  assert.deepEqual(
    evaluateStationAccess(
      stove,
      propCellRect(stove),
      'north',
      facingOccupancyFor(stoveProps),
      stoveOpen,
    ),
    { accessible: false, mode: 'blocked', pairedSeat: false },
  );
  assert.equal(
    isWallBackedFrontBlockedWithOpenBack(stove, propCellRect(stove), 'north', stoveOpen),
    true,
  );
  const stoveSolved = placedProps(stoveInitial, stoveProps, stoveStruct);
  const stoveFacing = stoveSolved[0]?.facing;
  assert.ok(
    stoveFacing === 'east' || stoveFacing === 'west',
    `expected open-front east/west facing, got ${stoveFacing}`,
  );
  const stoveRoom = { ...stoveInitial, props: stoveSolved };
  const stoveCompiled = compileInteriorProps(stoveSolved, stoveRoom.style_dna, stoveRoom.seed);
  const stoveSnapshot = buildCirculationSnapshot(
    stoveRoom,
    structureOf(stoveRoom),
    stoveCompiled.boxes,
    stoveCompiled.custom_mounts,
  );
  const stoveGates = evaluateInteriorSemanticGates(stoveRoom, stoveSnapshot);
  for (const gateId of ['backwards_wall_furniture', 'blocked_station_access'] as const) {
    const gate = stoveGates.find((g) => g.id === gateId);
    assert.ok(gate && gate.passed, `${gateId}: ${gate?.message}`);
  }
};

testWideSeatSemanticGate();
testStationSemanticGates();
console.log('ashfox interior facing solver semantic gate tests ok');
