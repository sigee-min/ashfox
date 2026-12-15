import { socketModel } from '../support/facing';
import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { propFootprintCoords } from '../../src/compiler/structure/interior/propFootprint';

import { planPropPlacements } from '../../src/compiler/structure/interior/groupPlacement';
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
    asset_alias: 'unit',
    material: 'wood' as const,
    profile: { ...boxProfile(2, 1.5), access: [] as const },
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
  const cabinet = layout.custom_mounts.find((m) => m.id === mount.id)!.colliders;
  assert.ok(cabinet.length > 0);
  assert.ok(cabinet.every((box) => box.to[0] <= 2));
};

const testGroupKeepsDistinctReservations = (): void => {
  const room = makeRoom(3, 3);
  const mount: InteriorPropSpec = {
    id: 'corner_cabinet',
    asset_alias: 'unit',
    material: 'wood' as const,
    profile: { ...boxProfile(2, 1.5), access: [] as const },
    at: [1, 1, 1],
    size: [2, 1],
    mount_on: 'wall',
    facing: 'east',
    facing_explicit: false,
    group_id: 'pair',
  };
  const chair: InteriorPropSpec = {
    id: 'chair',
    ...socketModel('std.sit', 1, 1),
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
    asset_alias: 'ledge',
    material: 'wood',
    profile: { ...boxProfile(1, 0.5), mount: 'wall' },
    at: [1, 2, 2 * i + 1],
    size: [1, 1],
    mount_on: 'wall',
    facing: 'east',
    facing_explicit: false,
    group_id: 'furniture',
  }));
  const chair: InteriorPropSpec = {
    id: 'first_chair',
    ...socketModel('std.sit', 1, 1),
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

const wardrobe: InteriorPropSpec = {
  id: 'wardrobe',
  asset_alias: 'unit',
  material: 'wood' as const,
  profile: { ...boxProfile(2, 2), access: ['north'] as const },
  at: [1, 1, 2],
  size: [2, 1],
  facing: 'south',
  facing_explicit: false,
};

const assertTurn = (room: InteriorRoomInput, turns: boolean): void => {
  const props = solveRoom(room).resolved_room.props!;
  const pose = props.find(({ id }) => id === wardrobe.id)!;
  assert.deepEqual(pose.at, wardrobe.at);
  assert.equal(pose.facing === 'east', turns);
  assert.deepEqual(
    propFootprintCoords(pose, pose.at[0], pose.at[2]),
    turns
      ? [
          [1, 2],
          [1, 3],
        ]
      : [
          [1, 2],
          [2, 2],
        ],
  );
};

const windowRoom: InteriorRoomInput = {
  ...makeRoom(8, 8),
  props: [wardrobe],
  openings: [
    {
      id: 'entry',
      kind: 'door',
      wall: 'south',
      from: [5, 1, 8],
      to: [5, 2, 8],
    },
  ],
};
assertTurn(windowRoom, true);
assertTurn(
  {
    ...windowRoom,
    openings: [
      ...windowRoom.openings,
      {
        id: 'west',
        kind: 'window',
        wall: 'west',
        from: [0, 1, 3],
        to: [0, 2, 3],
      },
    ],
  },
  false,
);

// A cabinet reserves (1,3) for its own group. A different group must keep that front clear.
const cabinet: InteriorPropSpec = {
  id: 'cabinet',
  asset_alias: 'unit',
  material: 'wood' as const,
  profile: { ...boxProfile(1, 1.5), access: ['north'] as const },
  at: [1, 1, 4],
  size: [1, 1],
  facing: 'north',
  facing_explicit: true,
  group_id: 'storage',
};
for (const group_id of ['storage', 'other']) {
  const companion: InteriorPropSpec = {
    id: 'pair',
    ...socketModel('std.sit', 1, 1),
    at: [3, 1, 2],
    facing: 'north',
    group_id,
  };
  assertTurn(
    { ...windowRoom, props: [cabinet, { ...wardrobe, group_id }, companion] },
    group_id === 'storage',
  );
}

// The east wall blocks the authored width. The only supported footprint runs south.
const anchored: InteriorPropSpec = {
  ...wardrobe,
  at: [1, 1, 1],
  at_explicit: true,
  group_id: 'storage',
};
const assertAnchoredTurn = (room: InteriorRoomInput, props: readonly InteriorPropSpec[]): void => {
  const result = planPropPlacements(props, room, structureOf(room));
  assert.equal(result.kind, 'placed');
  const pose = result.specs.get(anchored)!;
  assert.deepEqual(pose.at, anchored.at);
  assert.equal(pose.facing, 'east');
  assert.deepEqual(propFootprintCoords(pose, pose.at[0], pose.at[2]), [
    [1, 1],
    [1, 2],
  ]);
};

assertAnchoredTurn(makeRoom(2, 3), [anchored]);

// South fits initially, but the next member needs the eastern cell.
const seat: InteriorPropSpec = {
  id: 'seat',
  ...socketModel('std.sit', 1, 1),
  at: [2, 1, 1],
  facing: 'south',
  group_id: anchored.group_id,
};
assertAnchoredTurn(makeRoom(3, 3), [anchored, seat]);
