import { socketModel } from '../support/facing';
import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import { testStructure } from '../support/interior';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { resolveInteriorPropJoins } from '../../src/compiler/structure/interior/props';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { NO_JOINS } from '../../src/compiler/structure/interior/propsGeo';

import { planPropPlacements } from '../../src/compiler/structure/interior/groupPlacement';
import {
  cloneOccupied,
  type StructuralOccupancy,
} from '../../src/compiler/structure/interior/occupancy';
import { addOccupied } from '../../src/compiler/structure/interior/zoneRect';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';

const room: InteriorRoomInput = {
  room_id: 'rotated_furniture',
  kind: 'tavern',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'stone_plinth',
    wainscot: 'paneled',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [8, 4, 8],
  // Keep the doorway corridor away from the furniture and probe cells.
  openings: [{ id: 'entry', kind: 'door', wall: 'south', from: [4, 1, 8], to: [4, 2, 8] }],
  volumes: [],
  seed: 17,
};

const specFor = (kind: 'sofa' | 'panel'): InteriorPropSpec => ({
  id: 'wide',
  asset_alias: kind,
  material: kind === 'panel' ? 'metal' : 'wood',
  profile: { ...boxProfile(2, 1, 2), join: 'run' },
  at: [2, 1, 2],
  size: [2, 2],
  facing: 'north',
  rotation_deg: 90,
});

// The geometry is 2x1, but the authored 2x2 area owns the yaw pivot.
const authoredFootprint = [
  [2, 2],
  [3, 2],
  [2, 3],
  [3, 3],
] as const;
const adjacentCell = [2, 1] as const;

const withBlocker = (
  structure: StructuralOccupancy,
  cell: readonly [number, number],
): StructuralOccupancy => {
  const solids = cloneOccupied(structure.solids);
  addOccupied(solids, packCellKey(...cell), 1, 3);
  return { ...structure, solids };
};

const assertGeometryWithinFootprint = (spec: InteriorPropSpec): void => {
  const mount = compileInteriorProps([spec]).custom_mounts[0]!;
  assert.deepEqual(mount.at_16, [64, 16, 32]);
  assert.deepEqual(mount.colliders, [{ from: [2, 1, 2], to: [4, 2, 4], material: spec.material }]);
};
const probePlacement = (
  spec: InteriorPropSpec,
  structure: StructuralOccupancy,
  [x, z]: readonly [number, number],
) => {
  const probe: InteriorPropSpec = {
    id: 'probe',
    ...socketModel('std.sit', 1, 1),
    at: [x, 1, z],
    size: [1, 1],
    facing: 'north',
  };
  const alone = planPropPlacements([probe], room, structure);
  assert.equal(alone.kind, 'placed');
  assert.deepEqual(alone.specs.get(probe)?.at, probe.at);

  const together = planPropPlacements([spec, probe], room, structure);
  assert.equal(together.kind, 'placed');
  assert.deepEqual(together.specs.get(spec)?.at, spec.at);
  const placed = together.specs.get(probe);
  assert.ok(placed);
  return placed.at;
};

const testRotatedGeometryWithinSolverReservation = (): void => {
  const structure = testStructure(room, []);
  const adjacentBlocked = withBlocker(structure, adjacentCell);
  const footprintBlocked = withBlocker(adjacentBlocked, [3, 2]);
  for (const kind of ['sofa', 'panel'] as const) {
    const spec = specFor(kind);
    const placement = planPropPlacements([spec], room, adjacentBlocked);
    assert.equal(placement.kind, 'placed');
    const placed = placement.specs.get(spec);
    assert.ok(placed);
    assert.deepEqual(placed.at, spec.at, `${kind}: adjacent blocker permits authored placement`);
    assertGeometryWithinFootprint(placed);

    for (const cell of authoredFootprint) {
      const [x, z] = cell;
      assert.notDeepEqual(
        probePlacement(spec, structure, cell),
        [x, 1, z],
        `${kind}: authored cell ${x},${z} remains reserved`,
      );
    }
    assert.deepEqual(probePlacement(spec, structure, adjacentCell), [2, 1, 1]);

    const moved = planPropPlacements([spec], room, footprintBlocked);
    assert.equal(moved.kind, 'placed');
    const relocated = moved.specs.get(spec);
    assert.ok(relocated);
    assert.notDeepEqual(relocated.at, spec.at, `${kind}: blocker requires relocation`);
  }
};

const testRotatedJoinsFollowGeometryInAuthoredPose = (): void => {
  for (const kind of ['sofa', 'panel'] as const) {
    const a = specFor(kind);
    const b: InteriorPropSpec = {
      id: 'narrow',
      asset_alias: kind,
      material: a.material!,
      profile: { ...boxProfile(1, 1, 2), join: 'run' },
      at: [2, 1, 4],
      size: [1, 2],
      facing: 'east',
    };
    assert.deepEqual(resolveInteriorPropJoins([a, b]), [
      { ...NO_JOINS, right: true },
      { ...NO_JOINS, left: true },
    ]);
    const { custom_mounts } = compileInteriorProps([a, b]);
    {
      assert.deepEqual(
        custom_mounts.map((m) => [m.colliders[0]!.from, m.colliders[0]!.to]),
        [
          [
            [2, 1, 2],
            [4, 2, 4],
          ],
          [
            [2, 1, 4],
            [4, 2, 5],
          ],
        ],
      );
      assert.deepEqual(resolveInteriorPropJoins([a, { ...b, at: [2.5, 1, 4] }]), [
        NO_JOINS,
        NO_JOINS,
      ]);
    }
    const misaligned = { ...b, at: [2.5, 1, 3.5] } as const;
    assert.deepEqual(resolveInteriorPropJoins([a, misaligned]), [NO_JOINS, NO_JOINS]);
  }
};

testRotatedGeometryWithinSolverReservation();
testRotatedJoinsFollowGeometryInAuthoredPose();
console.log('ashfox interior prop pose and solver occupancy tests ok');
