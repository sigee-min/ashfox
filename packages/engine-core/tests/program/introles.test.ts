import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import {
  mountAnchors,
  interactionForAnchor,
} from '../../src/compiler/structure/interior/instanceHooks';
import { diningSeats } from '../support/facing';
import { socketModel } from '../support/facing';
import { compileFurnishedRoom } from '../support/camera';
import assert from 'node:assert/strict';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import { OPPOSITE } from '../../src/compiler/structure/gridQuery';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
  StyleDna,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorSemanticGates } from '../../src/compiler/structure/interior/facingAudit';
import {
  isFocalProp,
  isSeat,
  facingOccupancyFor,
  findFocalAlongRay,
  propCellRect,
} from '../../src/compiler/structure/interior/facingEnv';
import { relativePlacement } from '../../src/compiler/structure/interior/arrange/group';
import { convertPropAst } from '../../src/compiler/structure/interior/lowerProps';
import { propFitsBounds } from '../../src/compiler/structure/interior/propFootprint';
import { boxProfile, testStructure } from '../support/interior';

import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';

const roomMeta: StructureRoomMeta = {
  name: 'room',
  kind: 'living',
  acousticSpace: 'timber_room',
  from: [0, 0, 0],
  to: [10, 5, 10],
  enclosed: true,
};
const style: StyleDna = { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 };

const roomWith = (props: readonly InteriorPropSpec[]): InteriorRoomInput => ({
  room_id: roomMeta.name,
  kind: roomMeta.kind,
  style_dna: style,
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: roomMeta.from,
  bounds_to: roomMeta.to,
  openings: [{ id: 'door', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
  volumes: [],
  props,
  seed: 42,
});

const hooksFor = (props: readonly InteriorPropSpec[]) =>
  mountAnchors(roomWith(props), compileInteriorProps(props).custom_mounts).anchors.flatMap(
    interactionForAnchor,
  );
const relative = (
  anchor: InteriorPropSpec,
  child: InteriorPropSpec,
  at: 'beside' | 'around',
  index: number,
) =>
  relativePlacement(
    anchor,
    child,
    {
      query: { all: ['seat'], any: [], none: [] },
      at,
      count: [1, 1],
      density: undefined,
      facing: 'anchor',
    },
    index,
    [],
    'pair',
    false,
  );
const fits = (p: InteriorPropSpec) =>
  propFitsBounds(p, p.at[0], p.at[2], { x0: 1, x1: 9, z0: 1, z1: 9 });

const alignmentGate = (props: readonly InteriorPropSpec[]) => {
  const room = roomWith(props);
  const snapshot = buildCirculationSnapshot(room, testStructure(room, []), []);
  const result = evaluateInteriorSemanticGates(room, snapshot).find(
    (gate) => gate.id === 'unpaired_seat_misaligned',
  );
  assert.ok(result);
  return result;
};

const stoveRoom = compileFurnishedRoom(
  'kitchen',
  `ashfox 1 structure kitchen {
 import "std/asset/furniture/basalt_stove" as appliance;
 size=(11b,7b,11b);
 palette { oak="minecraft:oak_planks"; }
 floor f { y=0b; height=6b; room prep { from=(0b,0b);size=(11b,11b);floor=oak;wall=oak;ceiling=oak;
 interior { place stove { asset = appliance; against = wall; } }
 } }
}`,
).grid.interiors![0]!;
const appliance = stoveRoom.input.props![0]!;
const assertPairedRoles = (seatKind: 'chair' | 'bench', focalKind: 'table' | 'place') => {
  const props = (['nw', 'se'] as const).flatMap((on, index) => {
    const id = 'focal@' + on + '_' + index;
    const base = convertPropAst(
      { id, kind: 'place', model: focalKind, size: [2, 1], facing: 'north' },
      roomMeta,
      on,
      1,
      undefined,
      undefined,
      id,
    );
    const anchor =
      focalKind === 'place'
        ? { ...appliance, ...base }
        : { ...base, ...socketModel('std.station', 2, 1) };
    const seat = {
      ...socketModel('std.sit'),
      ...convertPropAst(
        { id: 'seat@' + on + '_' + index, kind: 'place', model: seatKind, size: [1, 1] },
        roomMeta,
        on,
        1,
      ),
    };
    assert.equal(fits(relative(anchor, seat, 'beside', 0)), on === 'nw');
    return [anchor, relative(anchor, seat, 'beside', index)];
  });
  const seats = props.filter((p) => isSeat(p));
  const focals = props.filter(isFocalProp);
  assert.equal(seats.length, 2);
  assert.equal(focals.length, 2);
  assert.deepEqual(
    seats.map((p) => [p.id, p.at, p.facing]),
    [
      ['seat@nw_0', [3, 1, 1], 'west'],
      // At the southeast corner only the west side fits this pair.
      ['seat@se_1', [7, 1, 9], 'east'],
    ],
  );
  const room = roomWith(props);
  const env = { room, ...testStructure(room, []) };
  const occupancy = facingOccupancyFor(props);
  for (const seat of seats) {
    const focal = focals.find((p) => p.group_id === seat.group_id);
    assert.ok(focal);
    assert.deepEqual(
      findFocalAlongRay(propCellRect(seat), seat.facing, 1, seat.id, env, occupancy),
      {
        prop: focal,
        dist: 1,
      },
    );
    const hooks = hooksFor([seat]);
    assert.deepEqual(
      hooks.map((h) => h.kind),
      ['sit'],
    );
    assert.equal(hooks[0]?.kind === 'sit' && hooks[0].facing, seat.facing);
  }
  assert.equal(alignmentGate(props).passed, true);
  const reversed = props.map((p) => (isSeat(p) ? { ...p, facing: OPPOSITE[p.facing] } : p));
  const failed = alignmentGate(reversed);
  assert.equal(failed.passed, false);
  assert.deepEqual(
    failed.targets,
    seats.map((p) => p.id),
  );
};

for (const seat of ['chair', 'bench'] as const) {
  for (const focal of ['table', 'place'] as const) assertPairedRoles(seat, focal);
}

// A wide bench fits north of the stove but cannot fit on its east side.
const stove = {
  ...appliance,
  ...convertPropAst(
    { id: 'stove', kind: 'place', size: [2, 1], facing: 'north' },
    roomMeta,
    'se',
    1,
    undefined,
    undefined,
    'stove',
  ),
};
const seat = {
  ...socketModel('std.sit', 2),
  ...convertPropAst({ id: 'bench', kind: 'place', size: [2, 1] }, roomMeta, 'se', 1),
};
assert.ok(!fits(relative(stove, seat, 'beside', 0)));
const wide = [stove, relative(stove, seat, 'around', 0)];
assert.deepEqual(wide[1]?.size, [2, 1]);
assert.deepEqual(wide[1]?.at, [8, 1, 8]);
assert.equal(wide[1]?.facing, 'south');
assert.equal(alignmentGate(wide).passed, true);

// Validate the emitted footprint, not the inferred facing on the preferred east side.
for (const { focalAt, facing, rotation_deg, expectedRect } of [
  {
    focalAt: [8, 1, 4],
    facing: 'north',
    rotation_deg: undefined,
    expectedRect: { x0: 8, x1: 9, z0: 5, z1: 5 },
  },
  {
    focalAt: [7, 1, 4],
    facing: 'west',
    rotation_deg: 90,
    expectedRect: { x0: 7, x1: 9, z0: 5, z1: 6 },
  },
] as const) {
  const table = {
    id: 'table',
    ...socketModel('std.station'),
    size: [1, 1] as const,
    at: focalAt,
    facing: 'north' as const,
    group_id: 'table',
  };
  const bench = {
    id: 'bench',
    ...socketModel('std.sit', 2),
    size: [2, 1] as const,
    at: [8, 1, 5] as const,
    facing,
    facing_explicit: true,
    rotation_deg,
    group_id: 'table',
  };
  const props = [table, bench];
  assert.ok(fits(bench));
  assert.ok(!fits({ ...bench, at: [9, 1, 5] }));
  assert.ok(table && bench);
  assert.equal(table.id, 'table');
  assert.deepEqual(table.at, focalAt);
  assert.equal(bench.id, 'bench');
  assert.deepEqual(bench.size, [2, 1]);
  assert.deepEqual(bench.at, [8, 1, 5]);
  assert.equal(bench.facing, facing);
  assert.equal(bench.facing_explicit, true);
  assert.equal(bench.rotation_deg, rotation_deg);
  // The south fallback fits inside 1..9 in both axes and faces the unchanged table.
  assert.deepEqual(propCellRect(bench), expectedRect);
  assert.equal(alignmentGate(props).passed, true);
}

// Authored seat positions are not deferred, and access-only furniture is not a focal prop.
const explicit = [
  convertPropAst(
    { id: 'manual', kind: 'place', model: 'seat', at: [5, 1, 5], facing: 'north' },
    roomMeta,
    'nw',
    1,
  ),
];
assert.equal(explicit[0]?.id, 'manual');
assert.deepEqual(explicit[0]?.at, [5, 1, 5]);
assert.equal(explicit[0]?.facing, 'north');

const accessOnly = [
  {
    ...convertPropAst({ id: 'shelf', kind: 'place', size: [2, 1] }, roomMeta, 'nw', 1),
    asset_alias: 'shelf',
    material: 'wood',
    profile: { ...boxProfile(2, 28 / 16), access: ['north'] },
  } as const,
  convertPropAst(
    { id: 'bench', kind: 'place', model: 'sample', size: [2, 1], on: 'east' },
    roomMeta,
    'nw',
    1,
  ),
];
assert.equal(accessOnly[1]?.id, 'bench');
assert.deepEqual(accessOnly[1]?.at, [9, 1, 4]);
assert.equal(accessOnly[1]?.facing, 'west');

// Station access and hook emission are independent, and a dining set is a focal, not a seat.
assert.deepEqual(accessOnly[0]!.profile?.access, ['north']);
assert.ok(!isFocalProp(accessOnly[0]!));
assert.deepEqual(hooksFor([accessOnly[0]!]), []);
assert.deepEqual(appliance.profile!.access, ['north']);
assert.equal(appliance.against, 'wall');
assert.deepEqual(
  stoveRoom.playable_meta.hooks
    .filter((h) => h.id.startsWith('prep:stove:'))
    .map((h) => h.kind)
    .sort(),
  ['audio_emitter', 'station', 'toggle_light'],
);
const table: InteriorPropSpec = {
  id: 'dining',
  ...socketModel('std.station', 3),
  at: [4, 1, 4],
  size: [3, 1],
  facing: 'north',
};
assert.ok(isFocalProp(table) && !isSeat(table));
assert.deepEqual(
  hooksFor([table, ...diningSeats(table, 2)]).map((h) => h.kind),
  ['station', 'sit', 'sit'],
);
console.log('ashfox interior role profile and grouped seat/focal regressions ok');
