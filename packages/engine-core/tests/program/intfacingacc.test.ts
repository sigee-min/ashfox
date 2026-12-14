import assert from 'node:assert/strict';
import type { CardinalFacing } from '../../src/project/structure/contract';
import { OPPOSITE } from '../../src/compiler/structure/gridQuery';
import type {
  InteriorPropKind,
  InteriorPropSpec,
} from '../../src/compiler/structure/interior/contract';
import {
  evaluateInteriorAccess,
  evaluateStationAccess,
  hasDiningChairEntryAccess,
  hasSeatEntryAccess,
} from '../../src/compiler/structure/interior/facingAccess';
import {
  FACING_DIR,
  backCellsOfRect,
  facingOccupancyFor,
  findFocalAlongRay,
  frontCellsOfRect,
  propCellRect,
  sideCellsOfRect,
} from '../../src/compiler/structure/interior/facingEnv';
import { placedProps } from '../support/facing';
import { makeRoom, openGridOf, propAt } from '../support/facing';
import { boxProfile, structureOf } from '../support/interior';

const FACINGS: readonly CardinalFacing[] = ['north', 'south', 'east', 'west'];

const testWideSeatPartialFrontParity = (): void => {
  const cases = [
    ['focal-dist1-blocked', 'table', false, false, false],
    ['focal-dist1-side-open', 'table', false, true, true],
    ['focal-dist1-back-open', 'table', true, false, true],
    ['nonfocal-partial-front', undefined, false, false, true],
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
        const focal = findFocalAlongRay(
          rect,
          facing,
          1,
          seat.id,
          { room, ...structure },
          facingOccupancyFor(props),
          1,
        );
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
  const solved = placedProps(room, room.props!, structureOf(room));
  assert.notEqual(solved[0]?.facing, 'north');
  const solvedRoom = makeRoom(solved);
  assert.deepEqual(
    evaluateInteriorAccess(solvedRoom, openGridOf(solvedRoom).grid).blocked_seat_ids,
    [],
  );
};

const testPairedSeatDeskCounterExceptions = (): void => {
  const deskKinds: readonly InteriorPropKind[] = ['counter'];
  const cases = [
    ['seat-blocked-sides', 'chair', true, 'blocked', false],
    ['seat-open-side', 'chair', false, 'paired_seat_side_open', true],
    ['nonseat-open-side', undefined, false, 'blocked', false],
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
        const res = evaluateStationAccess(station, rect, facing, facingOccupancyFor(props), open);
        const auditOk = !evaluateInteriorAccess(room, grid).blocked_station_ids.includes(
          station.id,
        );
        assert.equal(res.mode, expectedMode, `${kind}/${facing}/${name} mode`);
        assert.equal(res.accessible, expectedAccess, `${kind}/${facing}/${name} policy`);
        assert.equal(auditOk, expectedAccess, `${kind}/${facing}/${name} audit`);

        const solved = placedProps(room, props, structure);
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
    propAt('seat', 4, 3, 'chair'),
    propAt('s0', 3, 4),
    propAt('s1', 6, 4),
  ]);
  const { grid, open } = openGridOf(wideRoom);
  assert.deepEqual(
    evaluateStationAccess(
      wideCounter,
      propCellRect(wideCounter),
      'north',
      facingOccupancyFor(wideRoom.props!),
      open,
    ),
    { accessible: true, mode: 'front_open', pairedSeat: true },
  );
  assert.deepEqual(evaluateInteriorAccess(wideRoom, grid).blocked_station_ids, []);
};

const testNonQualifyingFrontAccessProps = (): void => {
  const nonQualifying = ['shelving', 'cabinet', 'fireplace', 'wardrobe'] as const;

  for (const kind of nonQualifying) {
    for (const facing of FACINGS) {
      const prop: InteriorPropSpec = {
        id: 'st',
        ...(kind !== 'fireplace'
          ? {
              asset_alias: kind,
              profile: {
                ...boxProfile(1, kind === 'wardrobe' ? 2 : 1.5),
                access: ['north'] as const,
              },
            }
          : { kind }),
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
        evaluateStationAccess(prop, rect, facing, facingOccupancyFor(props), open),
        { accessible: false, mode: 'blocked', pairedSeat: false },
        `${kind}/${facing}`,
      );
      assert.ok(evaluateInteriorAccess(room, grid).blocked_station_ids.includes(prop.id));

      const solved = placedProps(room, props, structure);
      assert.notEqual(solved[0]?.facing, facing, `${kind}/${facing} avoids seat-blocked front`);
      const solvedRoom = makeRoom(solved);
      assert.deepEqual(
        evaluateInteriorAccess(solvedRoom, openGridOf(solvedRoom).grid).blocked_station_ids,
        [],
      );
    }
  }

  for (const contact of ['wood', 'metal'] as const) {
    const prop: InteriorPropSpec = {
      id: 'wide_nq',
      asset_alias: 'fixture',
      profile: { ...boxProfile(2), contact, access: ['north'] },
      at: [4, 1, 4],
      size: [2, 1],
      facing: 'north',
      facing_explicit: true,
    };
    const room = makeRoom([prop, propAt('c', 4, 3, 'chair'), propAt('l', 3, 4), propAt('r', 6, 4)]);
    const { grid, open } = openGridOf(room);
    assert.deepEqual(
      evaluateStationAccess(
        prop,
        propCellRect(prop),
        'north',
        facingOccupancyFor(room.props!),
        open,
      ),
      {
        accessible: true,
        mode: 'front_open',
        pairedSeat: false,
      },
    );
    assert.deepEqual(evaluateInteriorAccess(room, grid).blocked_station_ids, []);
    const both: InteriorPropSpec = {
      ...prop,
      profile: { ...prop.profile!, access: ['north', 'east'] },
    };
    assert.equal(
      evaluateStationAccess(
        both,
        propCellRect(both),
        'north',
        facingOccupancyFor(room.props!),
        open,
      ).accessible,
      false,
    );
  }
};

const testPerimeterRotationDiningAndAuditParity = (): void => {
  for (const kind of ['cooking_stove'] as const) {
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
      evaluateStationAccess(
        prop,
        propCellRect(prop),
        'east',
        facingOccupancyFor(sideOpen.props!),
        oOpen,
      ),
      { accessible: true, mode: 'perimeter_open', pairedSeat: false },
    );
    assert.deepEqual(evaluateInteriorAccess(sideOpen, oGrid).blocked_station_ids, []);

    const boxed = makeRoom([prop, propAt('f', 2, 4), propAt('n', 1, 3), propAt('s', 1, 5)]);
    const { grid: bGrid, open: bOpen } = openGridOf(boxed);
    assert.deepEqual(
      evaluateStationAccess(
        prop,
        propCellRect(prop),
        'east',
        facingOccupancyFor(boxed.props!),
        bOpen,
      ),
      {
        accessible: false,
        mode: 'blocked',
        pairedSeat: false,
      },
    );
    assert.deepEqual(evaluateInteriorAccess(boxed, bGrid).blocked_station_ids, ['wb']);
  }

  {
    const kind = 'table';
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
    assert.deepEqual(
      evaluateStationAccess(
        mid,
        propCellRect(mid),
        'north',
        facingOccupancyFor(boxed.props!),
        bOpen,
      ),
      {
        accessible: false,
        mode: 'blocked',
        pairedSeat: false,
      },
    );
    assert.deepEqual(evaluateInteriorAccess(boxed, bGrid).blocked_station_ids, ['perim']);

    const openSide = makeRoom([mid, ...blockers.slice(0, -1)]);
    const { grid: oGrid, open: oOpen } = openGridOf(openSide);
    assert.deepEqual(
      evaluateStationAccess(
        mid,
        propCellRect(mid),
        'north',
        facingOccupancyFor(openSide.props!),
        oOpen,
      ),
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
  const rotSolved = placedProps(rotRoom, rotProps, structureOf(rotRoom));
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
};

testWideSeatPartialFrontParity();
testPairedSeatDeskCounterExceptions();
testNonQualifyingFrontAccessProps();
testPerimeterRotationDiningAndAuditParity();
console.log('ashfox interior facing entry policy parity tests ok');
