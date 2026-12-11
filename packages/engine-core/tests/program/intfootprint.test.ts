import assert from 'node:assert/strict';
import type { InteriorPropSpec } from '../../src/compiler/structure/interior/contract';
import {
  findPropAtCell,
  propCellRect as semanticRect,
} from '../../src/compiler/structure/interior/facingEnv';
import {
  propCellRect,
  propFitsBounds,
  propFootprintCoords,
} from '../../src/compiler/structure/interior/propFootprint';
import type { ZoneFootprint } from '../../src/compiler/structure/interior/zoneRect';
import type { CardinalFacing } from '../../src/project/structure/contract';

const FACINGS: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];
const PROP: InteriorPropSpec = {
  id: 'table',
  kind: 'table',
  at: [4.25, 1, -2.5],
  size: [3, 1],
  facing: 'north',
};

interface PoseCase {
  readonly at: readonly [number, number];
  readonly yaw: number;
  readonly ns: ZoneFootprint;
  readonly ew: ZoneFootprint;
}

const CASES: readonly PoseCase[] = [
  {
    at: [4.25, -2.5],
    yaw: 0,
    ns: { x0: 4, x1: 7, z0: -3, z1: -2 },
    ew: { x0: 4, x1: 5, z0: -3, z1: 0 },
  },
  {
    at: [4.25, -2.5],
    yaw: 30,
    ns: { x0: 4, x1: 7, z0: -4, z1: -1 },
    ew: { x0: 3, x1: 5, z0: -3, z1: 0 },
  },
  {
    at: [10.5, -4.25],
    yaw: -37,
    ns: { x0: 10, x1: 13, z0: -6, z1: -3 },
    ew: { x0: 9, x1: 12, z0: -5, z1: -2 },
  },
  {
    at: [-3.25, 6.5],
    yaw: 90,
    ns: { x0: -3, x1: -2, z0: 5, z1: 8 },
    ew: { x0: -5, x1: -2, z0: 7, z1: 8 },
  },
  {
    at: [2, 3],
    yaw: 0,
    ns: { x0: 2, x1: 4, z0: 3, z1: 3 },
    ew: { x0: 2, x1: 2, z0: 3, z1: 5 },
  },
];

const cellsOf = (rect: ZoneFootprint): readonly (readonly [number, number])[] => {
  const cells: [number, number][] = [];
  for (let z = rect.z0; z <= rect.z1; z += 1) {
    for (let x = rect.x0; x <= rect.x1; x += 1) cells.push([x, z]);
  }
  return cells;
};

const testPose = (pose: PoseCase, facing: CardinalFacing): void => {
  const [x, z] = pose.at;
  const expected = facing === 'north' || facing === 'south' ? pose.ns : pose.ew;
  const authored: InteriorPropSpec = { ...PROP, rotation_deg: pose.yaw };
  const candidate: InteriorPropSpec = { ...authored, facing };
  const placed: InteriorPropSpec = { ...candidate, at: [x, authored.at[1], z] };
  const label = `${facing}, yaw ${pose.yaw}, at ${x},${z}`;

  assert.deepEqual(propCellRect(authored, facing, x, z), expected, label);
  assert.deepEqual(semanticRect(placed), expected, label);
  assert.deepEqual(semanticRect({ ...placed, facing: PROP.facing }, facing), expected, label);
  assert.deepEqual(propFootprintCoords(candidate, x, z), cellsOf(expected), label);
  assert.ok(propFitsBounds(candidate, x, z, expected), label);

  // Every inclusive edge must be considered by both the fit check and the semantic lookup.
  const clipped = [
    { ...expected, x0: expected.x0 + 1 },
    { ...expected, x1: expected.x1 - 1 },
    { ...expected, z0: expected.z0 + 1 },
    { ...expected, z1: expected.z1 - 1 },
  ];
  for (const bounds of clipped) {
    assert.equal(propFitsBounds(candidate, x, z, bounds), false, label);
    assert.deepEqual(propFootprintCoords(candidate, x, z, bounds), cellsOf(bounds), label);
  }

  for (const [cx, cz] of cellsOf(expected)) {
    assert.equal(findPropAtCell(cx, cz, 1, 'other', [placed]), placed, label);
  }
  const outside = [
    [expected.x0 - 1, expected.z0],
    [expected.x1 + 1, expected.z0],
    [expected.x0, expected.z0 - 1],
    [expected.x0, expected.z1 + 1],
  ];
  for (const [cx, cz] of outside) {
    assert.equal(findPropAtCell(cx, cz, 1, 'other', [placed]), undefined, label);
  }
};

assert.equal(semanticRect, propCellRect, 'Placement and semantics share one footprint query');
for (const pose of CASES) {
  for (const facing of FACINGS) testPose(pose, facing);
}

const unsized: InteriorPropSpec = { id: 'chair', kind: 'chair', at: [-2, 1, 5], facing: 'west' };
const unit = { x0: -2, x1: -2, z0: 5, z1: 5 };
assert.deepEqual(propCellRect(unsized), unit);
assert.deepEqual(propFootprintCoords(unsized, -2, 5), [[-2, 5]]);
assert.ok(propFitsBounds(unsized, -2, 5, unit));

console.log('ashfox interior prop footprint parity tests ok');
