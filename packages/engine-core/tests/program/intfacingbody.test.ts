import { socketModel } from '../support/facing';
import assert from 'node:assert/strict';
import type { InteriorPropSpec } from '../../src/compiler/structure/interior/contract';
import { propCellRect } from '../../src/compiler/structure/interior/facingEnv';
import { placedProps } from '../support/facing';
import { propGridConflict } from '../../src/compiler/structure/interior/occupancyQuery';
import {
  propFitsBounds,
  propFootprintCoords,
} from '../../src/compiler/structure/interior/propFootprint';
import { resolveZoneRect } from '../../src/compiler/structure/interior/zoneRect';
import { makeRoom } from '../support/facing';
import { boxProfile, solveRoom, structureOf } from '../support/interior';

const testCandidateFootprintReuse = (): void => {
  let rotationReads = 0;
  const prop: InteriorPropSpec = {
    id: 'bench_mid',
    ...socketModel('std.station', 2, 1),
    at: [4, 1, 4],
    size: [2, 1],
    facing: 'north',
    facing_explicit: false,
    get rotation_deg(): number {
      rotationReads += 1;
      return 15;
    },
  };
  const room = makeRoom([prop]);
  const structure = structureOf(room);
  const rect = propCellRect(prop);

  const bounds = resolveZoneRect(room, prop.zone_id);

  // Precomputed rect/chairs/coords must skip propCellRect across all occupancy checks.
  rotationReads = 0;
  const coords = propFootprintCoords(prop, prop.at[0], prop.at[2], undefined, rect);
  assert.equal(propFitsBounds(prop, prop.at[0], prop.at[2], bounds, rect), true);
  assert.equal(
    propGridConflict(structure, prop, prop.at[0], prop.at[2], { rect, coords }),
    undefined,
  );
  assert.equal(rotationReads, 0, 'Precomputed candidate footprint must not recompute propCellRect');

  // Full placedProps on a non-square floor prop reuses the cached footprint across all checks.
  rotationReads = 0;
  const solved = placedProps(room, [prop], structure);
  assert.equal(solved.length, 1);
  assert.ok(
    rotationReads <= 14,
    `Expected reused candidate footprints during solve, got ${rotationReads} rotation_deg reads`,
  );
};

const testMountedBodyCollisionDuringFacing = (): void => {
  // Wardrobe at (1, 1, 2) backed by west wall x=0 strongly prefers 'east', occupying (1, 2) and (1, 3).
  const wardrobe: InteriorPropSpec = {
    id: 'w1',
    asset_alias: 'unit',
    material: 'wood' as const,
    profile: { ...boxProfile(2, 2), access: ['north'] as const },
    at: [1, 1, 2],
    size: [2, 1],
    facing: 'south',
    facing_explicit: false,
  };
  const ceilingDrop = (y: number, dropB: number): InteriorPropSpec => ({
    id: 'lamp',

    asset_alias: 'drop',
    profile: { ...boxProfile(1, dropB), mount: 'ceiling' },
    mount_on: 'ceiling',
    at: [1, y, 3],
    size: [1, 1],
    facing: 'south',
    facing_explicit: true,
  });

  // Ceiling body hanging down to y=2 intersects wardrobe height span at (1, 3), rejecting 'east'.
  const blockedRoom = makeRoom([ceilingDrop(2, 3), wardrobe]);
  const blockedSolved = placedProps(blockedRoom, blockedRoom.props!, structureOf(blockedRoom));
  assert.notEqual(
    blockedSolved.find((p) => p.id === 'w1')?.facing,
    'east',
    'Must reject preferred rotation when it intersects a ceiling-mounted body',
  );

  // Same XZ overlap with disjoint height span (y=4..5 above wardrobe) allows 'east'.
  const clearRoom = makeRoom([ceilingDrop(4, 1), wardrobe]);
  const clearSolved = placedProps(clearRoom, clearRoom.props!, structureOf(clearRoom));
  assert.equal(
    clearSolved.find((p) => p.id === 'w1')?.facing,
    'east',
    'Must allow XZ overlap with ceiling-mounted body when height spans are disjoint',
  );
};

const testDiningChairBodyBlockerDuringFacing = (): void => {
  // Dining set at (2, 1, 2) facing north occupies table (2..3, 2) and generated chairs including (2, 1).
  const dining: InteriorPropSpec = {
    id: 'din',
    ...socketModel('std.station', 2, 1),
    at: [2, 1, 2],
    size: [2, 1],

    facing: 'north',
    facing_explicit: true,
  };
  const seat: InteriorPropSpec = {
    id: 'seat',
    ...socketModel('std.sit'),
    at: [2, 1, 1],
    facing: 'south',
    facing_explicit: true,
    at_explicit: true,
  };
  const shelfAt = (y: number): InteriorPropSpec => ({
    id: 'sh',
    asset_alias: 'ledge',
    material: 'wood',
    profile: { ...boxProfile(2, 0.5), mount: 'wall' },
    mount_on: 'wall',
    at: [1, y, 1],
    size: [2, 1],
    facing: 'south',
    facing_explicit: false,
  });

  // At y=1, preferred 'south' occupies (1, 1) and (2, 1), intersecting dining chair cell (2, 1).
  const blockedRoom = makeRoom([dining, seat, shelfAt(1)]);
  const blockedSolved = placedProps(blockedRoom, blockedRoom.props!, structureOf(blockedRoom));
  assert.equal(
    blockedSolved.find((p) => p.id === 'sh')?.facing,
    'east',
    'Wall-mounted prop must reject rotation intersecting a generated dining-chair cell',
  );

  // At y=4, height span is disjoint from the dining set, so preferred 'south' is allowed.
  const clearRoom = makeRoom([dining, seat, shelfAt(4)]);
  const clearSolved = placedProps(clearRoom, clearRoom.props!, structureOf(clearRoom));
  assert.equal(
    clearSolved.find((p) => p.id === 'sh')?.facing,
    'south',
    'Wall-mounted prop must allow dining-chair XZ overlap when height spans are disjoint',
  );
};

const testCeilingAttachment = (): void => {
  const rack: InteriorPropSpec = {
    id: 'rack',
    asset_alias: 'rack',
    profile: { ...boxProfile(2), mount: 'ceiling' },
    mount_on: 'ceiling',
    at: [2, 4, 1],
    size: [2, 1],
    facing: 'south',
  };
  const room = makeRoom([rack]);
  const solved = solveRoom(room);
  assert.deepEqual(solved.resolved_room.props?.[0]?.at, rack.at);
  const mount = solved.custom_mounts[0]!;
  assert.equal(mount.mount_on, 'ceiling');
  assert.equal(mount.at_16[1] + 16, room.bounds_to[1] * 16);
  assert.throws(
    () => solveRoom(makeRoom([{ ...rack, profile: { ...boxProfile(2, 0.75), mount: 'ceiling' } }])),
    /no free supported placement/,
  );
};

testCeilingAttachment();
testCandidateFootprintReuse();
testMountedBodyCollisionDuringFacing();
testDiningChairBodyBlockerDuringFacing();

console.log('ashfox interior facing body clearance & footprint reuse tests ok');
