import assert from 'node:assert/strict';
import { testStructure } from '../support/interior';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import {
  compileInteriorProps,
  resolveInteriorPropJoins,
} from '../../src/compiler/structure/interior/props';
import { NO_JOINS } from '../../src/compiler/structure/interior/propsGeo';
import {
  findCandidatePlacement,
  markPlacedProp,
} from '../../src/compiler/structure/interior/solverPlace';
import {
  addOccupied,
  boxCellRange16,
  rotatedBoxBounds16,
  type OccupiedMap,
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
  bounds_to: [6, 4, 6],
  openings: [],
  volumes: [],
  seed: 17,
};

const specFor = (kind: 'sofa' | 'terminal' | 'console_terminal'): InteriorPropSpec => ({
  id: 'wide',
  kind,
  at: [2, 1, 2],
  size: [2, 2],
  facing: 'north',
  rotation_deg: 90,
});

const testRotatedGeometryWithinSolverReservation = (): void => {
  // The actual geometry is 2x1, but the authored 2x2 area owns the yaw pivot.
  const expected = [packCellKey(2, 2), packCellKey(3, 2), packCellKey(2, 3), packCellKey(3, 3)];
  const blocked = packCellKey(2, 1);
  const empty: OccupiedMap = new Map();
  const spine = { spineCells: new Set<number>(), lockedMap: empty };
  for (const kind of ['sofa', 'terminal', 'console_terminal'] as const) {
    const spec = specFor(kind);
    const occupied: OccupiedMap = new Map();
    addOccupied(occupied, blocked, 1, 3);
    const at = findCandidatePlacement(
      spec,
      2,
      2,
      room,
      testStructure(room, []),
      { clearance: occupied, bodies: new Map() },
      new Map(),
      empty,
      spine,
    );
    assert.ok(at);
    assert.deepEqual(at, [2, 2], `${kind}: adjacent blocked cell permits authored placement`);

    const reserved: OccupiedMap = new Map();
    markPlacedProp(
      spec,
      spec,
      at[0],
      at[1],
      room,
      testStructure(room, []),
      { clearance: new Map(), bodies: reserved },
      new Map(),
    );
    assert.deepEqual([...reserved.keys()], expected, `${kind}: authored cells remain reserved`);
    assert.equal(reserved.has(blocked), false);

    const compiled = compileInteriorProps([spec], room.style_dna, room.seed);
    assert.ok(compiled.boxes.length > 0);
    assert.ok(compiled.hooks.length > 0);
    for (const hook of compiled.hooks) assert.deepEqual(hook.position, [3, 1, 3]);
    for (const box of compiled.boxes) {
      assert.deepEqual(box.pivot_16, [48, 16, 48], box.id);
      const [x0, z0, x1, z1] = boxCellRange16(box);
      for (let z = z0; z <= z1; z += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const cell = packCellKey(x, z);
          assert.notEqual(cell, blocked, `${box.id} intersects adjacent blocker`);
          assert.ok(reserved.has(cell), `${box.id} escapes reservation at ${x},${z}`);
        }
      }
    }
    addOccupied(occupied, packCellKey(3, 2), 1, 3);
    const moved = findCandidatePlacement(
      spec,
      2,
      2,
      room,
      testStructure(room, []),
      { clearance: occupied, bodies: new Map() },
      new Map(),
      empty,
      spine,
    );
    assert.notDeepEqual(moved, at, `${kind}: blocked occupied cell requires relocation`);
  }
};

const testRotatedJoinsFollowGeometryInAuthoredPose = (): void => {
  for (const kind of ['sofa', 'terminal', 'console_terminal'] as const) {
    const a = specFor(kind);
    const b: InteriorPropSpec = {
      id: 'narrow',
      kind,
      at: [3, 1, 4],
      size: [1, 1],
      facing: 'east',
    };
    assert.deepEqual(resolveInteriorPropJoins([a, b], 'rustic'), [
      { ...NO_JOINS, right: true },
      { ...NO_JOINS, left: true },
    ]);
    const { boxes } = compileInteriorProps([a, b], room.style_dna, room.seed);
    const tag = kind === 'sofa' ? 'base' : 'desk';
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
