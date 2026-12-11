import assert from 'node:assert/strict';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { planPropPlacements } from '../../src/compiler/structure/interior/solverPlace';
import { solveRoom, structureOf } from '../support/interior';

const makeRoom = (x: number, z: number): InteriorRoomInput => ({
  room_id: 'hall',
  kind: 'hall',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [x, 5, z],
  openings: [],
  volumes: [],
  seed: 5,
});

const testFinalMountClearsDoorway = (): void => {
  const mount: InteriorPropSpec = {
    id: 'corner_cabinet',
    kind: 'cabinet',
    at: [1, 1, 1],
    size: [2, 1],
    mount_on: 'wall',
    facing: 'east',
    facing_explicit: false,
  };
  const room: InteriorRoomInput = {
    ...makeRoom(5, 5),
    openings: [{ id: 'entry', kind: 'door', wall: 'north', from: [2, 1, 0], to: [2, 2, 0] }],
    volumes: [
      {
        kind: 'partition',
        id: 'screen',
        style: 'screen',
        axis: 'x',
        at_pos: 2,
        span_from: 2,
        span_to: 2,
        doorway_at: 2,
        doorway_width: 0,
      },
    ],
    props: [mount],
  };
  const layout = solveRoom(room);
  const resolved = layout.resolved_room.props?.[0];
  assert.deepEqual(resolved?.at, mount.at);
  assert.equal(resolved?.facing, 'east');
  const cabinet = layout.boxes.filter((box) => box.id.startsWith('corner_cabinet:'));
  assert.ok(cabinet.length > 0);
  assert.ok(cabinet.every((box) => box.to_16[0] <= 32));
};

const testGroupKeepsDistinctReservations = (): void => {
  const room = makeRoom(3, 3);
  const mount: InteriorPropSpec = {
    id: 'corner_cabinet',
    kind: 'cabinet',
    at: [1, 1, 1],
    size: [2, 1],
    mount_on: 'wall',
    facing: 'east',
    facing_explicit: false,
    group_id: 'pair',
  };
  const chair: InteriorPropSpec = {
    id: 'chair',
    kind: 'chair',
    at: [1, 1, 2],
    facing: 'north',
    group_id: 'pair',
  };
  const result = planPropPlacements([mount, chair], room, structureOf(room));
  assert.equal(result.kind, 'placed');
  assert.equal(result.specs.get(mount)?.facing, 'south');
  assert.deepEqual(result.specs.get(chair)?.at, chair.at);
};

const testGroupPrunesEquivalentReservations = (): void => {
  const room = makeRoom(2, 62);
  const shelves = Array.from({ length: 30 }, (_, i): InteriorPropSpec => ({
    id: `shelf_${i}`,
    kind: 'wall_shelf',
    at: [1, 2, 2 * i + 1],
    size: [1, 1],
    mount_on: 'wall',
    facing: 'east',
    facing_explicit: false,
    group_id: 'furniture',
  }));
  const chair: InteriorPropSpec = {
    id: 'first_chair',
    kind: 'chair',
    at: [1, 1, 61],
    facing: 'north',
    group_id: 'furniture',
  };
  const last = { ...chair, id: 'overlapping_chair' };
  const group = [...shelves, chair, last];
  const base = structureOf(room);
  let supportChecks = 0;
  const structure: typeof base = {
    ...base,
    solidAt: (...cell) => {
      assert.ok(++supportChecks <= 10_000, 'equivalent mount facings must share suffix searches');
      return base.solidAt(...cell);
    },
  };
  const expected = { kind: 'unplaceable', prop: last, group };
  assert.deepEqual(planPropPlacements(group, room, structure), expected);
  const firstChecks = supportChecks;
  supportChecks = 0;
  assert.deepEqual(planPropPlacements(group, room, structure), expected);
  assert.equal(supportChecks, firstChecks, 'retry follows the same bounded search');
};

testFinalMountClearsDoorway();
testGroupKeepsDistinctReservations();
testGroupPrunesEquivalentReservations();
