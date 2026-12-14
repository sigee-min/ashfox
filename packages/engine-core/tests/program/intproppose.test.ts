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
import {
  addOccupied,
  boxCellRange16,
  rotatedBoxBounds16,
} from '../../src/compiler/structure/interior/zoneRect';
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
  ...(kind === 'panel'
    ? { asset_alias: kind, material: 'metal', profile: { ...boxProfile(2, 1, 2), join: 'run' } }
    : { kind }),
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
  const footprint = new Set(authoredFootprint.map(([x, z]) => packCellKey(x, z)));
  const compiled = compileInteriorProps([spec], room.style_dna, room.seed);
  if (spec.profile) {
    const mount = compiled.custom_mounts[0]!;
    assert.deepEqual(mount.at_16, [64, 16, 32]);
    assert.deepEqual(mount.colliders, [{ from: [2, 1, 2], to: [4, 2, 4], material: 'metal' }]);
    return;
  }
  assert.ok(compiled.boxes.length > 0);
  assert.ok(compiled.hooks.length > 0);
  for (const hook of compiled.hooks) assert.deepEqual(hook.position, [3, 1, 3]);
  for (const box of compiled.boxes) {
    assert.deepEqual(box.pivot_16, [48, 16, 48], box.id);
    const [x0, z0, x1, z1] = boxCellRange16(box);
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1) {
        assert.ok(footprint.has(packCellKey(x, z)), `${box.id} escapes reservation at ${x},${z}`);
      }
    }
  }
};

const probePlacement = (
  spec: InteriorPropSpec,
  structure: StructuralOccupancy,
  [x, z]: readonly [number, number],
) => {
  const probe: InteriorPropSpec = {
    id: 'probe',
    kind: 'chair',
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
      ...(kind === 'panel'
        ? {
            asset_alias: kind,
            material: 'metal',
            profile: { ...boxProfile(1, 1, 2), join: 'run' } as const,
            at: [2, 1, 4] as const,
            size: [1, 2] as const,
          }
        : { kind, at: [3, 1, 4] as const, size: [1, 1] as const }),
      facing: 'east',
    };
    assert.deepEqual(resolveInteriorPropJoins([a, b], 'rustic'), [
      { ...NO_JOINS, right: true },
      { ...NO_JOINS, left: true },
    ]);
    const { boxes, custom_mounts } = compileInteriorProps([a, b], room.style_dna, room.seed);
    if (kind === 'panel') {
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
      assert.deepEqual(resolveInteriorPropJoins([a, { ...b, at: [2.5, 1, 4] }], 'rustic'), [
        NO_JOINS,
        NO_JOINS,
      ]);
      continue;
    }
    const tag = 'base';
    const boxA = boxes.find((box) => box.id.startsWith(`wide:${tag}:`));
    const boxB = boxes.find((box) => box.id.startsWith(`narrow:${tag}:`));
    assert.ok(boxA && boxB);
    const [ax0, , ax1, az1] = rotatedBoxBounds16(boxA);
    const [bx0, bz0, bx1] = rotatedBoxBounds16(boxB);
    assert.equal(az1, bz0);
    assert.equal(ax0, bx0);
    assert.equal(ax1, bx1);
    const misaligned = { ...b, at: [2.5, 1, 3.5] } as const;
    assert.deepEqual(resolveInteriorPropJoins([a, misaligned], 'rustic'), [NO_JOINS, NO_JOINS]);
  }
};

testRotatedGeometryWithinSolverReservation();
testRotatedJoinsFollowGeometryInAuthoredPose();
console.log('ashfox interior prop pose and solver occupancy tests ok');
