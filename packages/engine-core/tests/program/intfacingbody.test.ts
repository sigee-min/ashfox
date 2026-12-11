import assert from 'node:assert/strict';
import type { InteriorPropSpec } from '../../src/compiler/structure/interior/contract';
import { facingOccupancyFor, propCellRect } from '../../src/compiler/structure/interior/facingEnv';
import { solvePropFacings } from '../../src/compiler/structure/interior/facingSolver';
import { propGridConflict } from '../../src/compiler/structure/interior/occupancyQuery';
import {
  diningChairPoses,
  propFitsBounds,
  propFootprintCoords,
} from '../../src/compiler/structure/interior/propFootprint';
import { resolveZoneRect } from '../../src/compiler/structure/interior/zoneRect';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import { makeRoom } from '../support/facing';
import { structureOf } from '../support/interior';

const testCandidateFootprintReuse = (): void => {
  let rotationReads = 0;
  const prop: InteriorPropSpec = {
    id: 'bench_mid',
    kind: 'table',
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
  const chairs = diningChairPoses(prop);
  const bounds = resolveZoneRect(room, prop.zone_id);

  // Precomputed rect/chairs/coords must skip propCellRect across all occupancy checks.
  rotationReads = 0;
  const coords = propFootprintCoords(prop, prop.at[0], prop.at[2], undefined, rect, chairs);
  assert.equal(propFitsBounds(prop, prop.at[0], prop.at[2], bounds, rect, chairs), true);
  assert.equal(
    propGridConflict(structure, prop, prop.at[0], prop.at[2], { rect, coords }),
    undefined,
  );
  assert.equal(rotationReads, 0, 'Precomputed candidate footprint must not recompute propCellRect');

  // Full solvePropFacings on a non-square floor prop reuses the cached footprint across all checks.
  rotationReads = 0;
  const solved = solvePropFacings(room, [prop], structure);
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
    kind: 'wardrobe',
    at: [1, 1, 2],
    size: [2, 1],
    facing: 'south',
    facing_explicit: false,
  };
  const ceilingDrop = (y: number, dropB: number): InteriorPropSpec => ({
    id: 'lamp',
    kind: 'custom_prop',
    mount_on: 'ceiling',
    at: [1, y, 3],
    size: [1, 1],
    drop_b: dropB,
    facing: 'south',
    facing_explicit: true,
  });

  // Ceiling body hanging down to y=2 intersects wardrobe height span at (1, 3), rejecting 'east'.
  const blockedRoom = makeRoom([wardrobe, ceilingDrop(2, 3)]);
  const blockedSolved = solvePropFacings(blockedRoom, blockedRoom.props!, structureOf(blockedRoom));
  assert.notEqual(
    blockedSolved.find((p) => p.id === 'w1')?.facing,
    'east',
    'Must reject preferred rotation when it intersects a ceiling-mounted body',
  );

  // Same XZ overlap with disjoint height span (y=4..5 above wardrobe) allows 'east'.
  const clearRoom = makeRoom([wardrobe, ceilingDrop(4, 1)]);
  const clearSolved = solvePropFacings(clearRoom, clearRoom.props!, structureOf(clearRoom));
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
    kind: 'dining_set',
    at: [2, 1, 2],
    size: [2, 1],
    seat_count: 4,
    facing: 'north',
    facing_explicit: true,
  };
  const shelfAt = (y: number): InteriorPropSpec => ({
    id: 'sh',
    kind: 'wall_shelf',
    mount_on: 'wall',
    at: [1, y, 1],
    size: [2, 1],
    facing: 'south',
    facing_explicit: false,
  });

  // At y=1, preferred 'south' occupies (1, 1) and (2, 1), intersecting dining chair cell (2, 1).
  const blockedRoom = makeRoom([dining, shelfAt(1)]);
  const blockedSolved = solvePropFacings(blockedRoom, blockedRoom.props!, structureOf(blockedRoom));
  assert.equal(
    blockedSolved.find((p) => p.id === 'sh')?.facing,
    'east',
    'Wall-mounted prop must reject rotation intersecting a generated dining-chair cell',
  );

  // At y=4, height span is disjoint from the dining set, so preferred 'south' is allowed.
  const clearRoom = makeRoom([dining, shelfAt(4)]);
  const clearSolved = solvePropFacings(clearRoom, clearRoom.props!, structureOf(clearRoom));
  assert.equal(
    clearSolved.find((p) => p.id === 'sh')?.facing,
    'south',
    'Wall-mounted prop must allow dining-chair XZ overlap when height spans are disjoint',
  );
};

const PARITY_PROPS: readonly InteriorPropSpec[] = [
  { id: 'rug', kind: 'rug', at: [2, 1, 1], size: [2, 2], facing: 'north', facing_explicit: true },
  {
    id: 'ceil_low',
    kind: 'custom_prop',
    mount_on: 'ceiling',
    at: [1, 2, 3],
    size: [1, 1],
    drop_b: 3,
    facing: 'south',
    facing_explicit: true,
  },
  {
    id: 'ceil_high',
    kind: 'custom_prop',
    mount_on: 'ceiling',
    at: [1, 4, 4],
    size: [1, 1],
    drop_b: 1,
    facing: 'south',
    facing_explicit: true,
  },
  {
    id: 'din',
    kind: 'dining_set',
    at: [2, 1, 2],
    size: [2, 1],
    seat_count: 4,
    facing: 'north',
    facing_explicit: true,
  },
];

const PARITY_CANDIDATES: readonly InteriorPropSpec[] = [
  { id: 'w1', kind: 'wardrobe', at: [1, 1, 2], size: [2, 1], facing: 'east' },
  {
    id: 'sh_low',
    kind: 'wall_shelf',
    mount_on: 'wall',
    at: [1, 1, 1],
    size: [2, 1],
    facing: 'south',
  },
  {
    id: 'sh_high',
    kind: 'wall_shelf',
    mount_on: 'wall',
    at: [1, 4, 1],
    size: [2, 1],
    facing: 'south',
  },
];

const isMountedSpec = (spec: InteriorPropSpec): boolean =>
  spec.mount_on === 'wall' || spec.mount_on === 'ceiling';

const refHasBodyAt = (
  props: readonly InteriorPropSpec[],
  cand: InteriorPropSpec,
  x: number,
  z: number,
  propBodySpan: ReturnType<typeof structureOf>['propBodySpan'],
): boolean => {
  const span = propBodySpan(cand);
  const candMounted = isMountedSpec(cand);
  return props.some((p) => {
    if (p.id === cand.id || p.kind === 'rug') return false;
    if (!candMounted && !isMountedSpec(p)) return false;
    if (!propFootprintCoords(p, p.at[0], p.at[2]).some(([px, pz]) => px === x && pz === z))
      return false;
    const other = propBodySpan(p);
    return other.y0 < span.y1 - 1e-3 && span.y0 < other.y1 - 1e-3;
  });
};

const testIndexedHasBodyAtParity = (): void => {
  const room = makeRoom(PARITY_PROPS);
  const { propBodySpan } = structureOf(room);
  const index = facingOccupancyFor(PARITY_PROPS);
  for (const cand of PARITY_CANDIDATES) {
    const span = propBodySpan(cand);
    for (let x = 1; x <= 4; x += 1) {
      for (let z = 1; z <= 4; z += 1) {
        assert.equal(
          index.hasBodyAt(packCellKey(x, z), cand, span, propBodySpan),
          refHasBodyAt(PARITY_PROPS, cand, x, z, propBodySpan),
          `hasBodyAt parity mismatch for ${cand.id} at (${x}, ${z})`,
        );
      }
    }
  }
};

testCandidateFootprintReuse();
testMountedBodyCollisionDuringFacing();
testDiningChairBodyBlockerDuringFacing();
testIndexedHasBodyAtParity();
console.log('ashfox interior facing body parity & footprint reuse tests ok');
