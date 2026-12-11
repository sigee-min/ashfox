import assert from 'node:assert/strict';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import { OPPOSITE } from '../../src/compiler/structure/gridQuery';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
  LoweredInteriorProp,
  StyleDna,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorSemanticGates } from '../../src/compiler/structure/interior/facingAudit';
import {
  FOCAL_PROP_KINDS,
  FRONT_ACCESS_KINDS,
  SEAT_PROP_KINDS,
  STATION_ACCESS_KINDS,
  WALL_BACKED_KINDS,
  facingOccupancyFor,
  findFocalAlongRay,
  propCellRect,
} from '../../src/compiler/structure/interior/facingEnv';
import { lowerGroupProps } from '../../src/compiler/structure/interior/lowerItems';
import { testStructure } from '../support/interior';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import type { InteriorGroupAst } from '../../src/project/structure/interiorDef';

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

const lower = (items: InteriorGroupAst['items'], on: InteriorGroupAst['on']) => {
  const props: LoweredInteriorProp[] = [];
  lowerGroupProps({ kind: 'centerpiece', id: 'pair', on, items }, roomMeta, [], props, []);
  return props;
};

const alignmentGate = (props: readonly InteriorPropSpec[]) => {
  const room = roomWith(props);
  const snapshot = buildCirculationSnapshot(room, testStructure(room, []), []);
  const result = evaluateInteriorSemanticGates(room, snapshot).find(
    (gate) => gate.id === 'unpaired_seat_misaligned',
  );
  assert.ok(result);
  return result;
};

const assertPairedRoles = (seatKind: 'chair' | 'bench', focalKind: 'table' | 'cooking_stove') => {
  // Both kinds use the same relative placement, even when authored before the focal prop.
  const props = lower(
    [
      { item: 'prop', spec: { id: 'seat', kind: seatKind, on: 'east', size: [1, 1] } },
      { item: 'prop', spec: { id: 'focal', kind: focalKind, size: [2, 1] } },
    ],
    ['nw', 'se'],
  );
  const seats = props.filter((p) => SEAT_PROP_KINDS.has(p.kind));
  const focals = props.filter((p) => FOCAL_PROP_KINDS.has(p.kind));
  assert.equal(seats.length, 2);
  assert.equal(focals.length, 2);
  assert.deepEqual(
    seats.map((p) => [p.id, p.at, p.facing]),
    [
      ['seat@nw_0', [3, 1, 1], 'west'],
      // The east and south sides are out of bounds; the seat uses the west side.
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
    const hooks = compileInteriorProp(seat, style, 42).hooks;
    assert.deepEqual(
      hooks.map((h) => h.kind),
      ['sit'],
    );
    assert.equal(hooks[0]?.kind === 'sit' && hooks[0].facing, seat.facing);
  }
  assert.equal(alignmentGate(props).passed, true);
  const reversed = props.map((p) =>
    SEAT_PROP_KINDS.has(p.kind) ? { ...p, facing: OPPOSITE[p.facing] } : p,
  );
  const failed = alignmentGate(reversed);
  assert.equal(failed.passed, false);
  assert.deepEqual(
    failed.targets,
    seats.map((p) => p.id),
  );
};

for (const seat of ['chair', 'bench'] as const) {
  for (const focal of ['table', 'cooking_stove'] as const) assertPairedRoles(seat, focal);
}

// Benches retain their actual two-block footprint when falling back to another focal side.
const wide = lower(
  [
    { item: 'prop', spec: { id: 'bench', kind: 'bench', on: 'east' } },
    { item: 'prop', spec: { id: 'stove', kind: 'cooking_stove' } },
  ],
  ['se'],
);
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
  const props = lower(
    [
      { item: 'prop', spec: { id: 'bench', kind: 'bench', on: 'east', facing, rotation_deg } },
      { item: 'prop', spec: { id: 'table', kind: 'table', size: [1, 1], at: focalAt } },
    ],
    ['center'],
  );
  const [table, bench] = props;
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
const explicit = lower(
  [
    { item: 'prop', spec: { id: 'manual', kind: 'bench', at: [5, 1, 5], facing: 'north' } },
    { item: 'prop', spec: { id: 'stove', kind: 'cooking_stove' } },
  ],
  ['nw'],
);
assert.equal(explicit[0]?.id, 'manual');
assert.deepEqual(explicit[0]?.at, [5, 1, 5]);
assert.equal(explicit[0]?.facing, 'north');

const accessOnly = lower(
  [
    { item: 'prop', spec: { id: 'bench', kind: 'bench', on: 'east' } },
    { item: 'prop', spec: { id: 'shelf', kind: 'shelving' } },
  ],
  ['nw'],
);
assert.equal(accessOnly[1]?.id, 'bench');
assert.deepEqual(accessOnly[1]?.at, [9, 1, 4]);
assert.equal(accessOnly[1]?.facing, 'west');

// Station access and hook emission are independent, and a dining set is a focal, not a seat.
assert.ok(STATION_ACCESS_KINDS.has('shelving') && FRONT_ACCESS_KINDS.has('shelving'));
assert.ok(WALL_BACKED_KINDS.has('shelving') && !FOCAL_PROP_KINDS.has('shelving'));
assert.deepEqual(compileInteriorProp(accessOnly[0]!, style, 42).hooks, []);
assert.ok(STATION_ACCESS_KINDS.has('cooking_stove') && !FRONT_ACCESS_KINDS.has('cooking_stove'));
assert.ok(WALL_BACKED_KINDS.has('cooking_stove'));
const stoveCompiled = compileInteriorProp(wide[0]!, style, 42);
assert.deepEqual(
  stoveCompiled.hooks.map((h) => h.kind),
  ['station', 'audio_emitter'],
);
assert.ok(
  stoveCompiled.boxes.some((b) => b.layer === 'emissive'),
  'cooking_stove emits canonical emissive geometry for emitter-derived toggle_light hooks',
);
assert.ok(FOCAL_PROP_KINDS.has('dining_set') && !SEAT_PROP_KINDS.has('dining_set'));
const diningHooks = compileInteriorProp(
  { id: 'dining', kind: 'dining_set', at: [4, 1, 4], facing: 'north', seat_count: 2 },
  style,
  42,
).hooks;
assert.deepEqual(
  diningHooks.map((h) => h.id),
  ['dining:station', 'dining:chair_0:sit', 'dining:chair_1:sit'],
);

console.log('ashfox interior role profile and grouped seat/focal regressions ok');
