import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import type { InteriorPropSpec, StyleDna } from '../../src/compiler/structure/interior/contract';
import {
  facingOccupancyFor,
  propCellRect as semanticRect,
} from '../../src/compiler/structure/interior/facingEnv';
import {
  diningChairPoses,
  orientedPropFootprint,
  propCellRect,
  propFitsBounds,
  propFootprintCoords,
} from '../../src/compiler/structure/interior/propFootprint';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import {
  boxCellRange16,
  boxYawCosSin,
  rotatedBoxBounds16,
  type ZoneFootprint,
} from '../../src/compiler/structure/interior/zoneRect';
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

const SUB_EPS_OVERLAP_B = 5e-7 / 16;
const CASES: readonly PoseCase[] = [
  {
    at: [-SUB_EPS_OVERLAP_B, -SUB_EPS_OVERLAP_B],
    yaw: 0,
    ns: { x0: -1, x1: 2, z0: -1, z1: 0 },
    ew: { x0: -1, x1: 0, z0: -1, z1: 2 },
  },
  {
    at: [SUB_EPS_OVERLAP_B, SUB_EPS_OVERLAP_B],
    yaw: 0,
    ns: { x0: 0, x1: 3, z0: 0, z1: 1 },
    ew: { x0: 0, x1: 1, z0: 0, z1: 3 },
  },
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

  const occupancy = facingOccupancyFor([placed]);
  for (const [cx, cz] of cellsOf(expected)) {
    assert.equal(occupancy.atCell(cx, cz, 1, 'other'), placed, label);
  }
  const outside = [
    [expected.x0 - 1, expected.z0],
    [expected.x1 + 1, expected.z0],
    [expected.x0, expected.z0 - 1],
    [expected.x0, expected.z1 + 1],
  ];
  for (const [cx, cz] of outside) {
    assert.equal(occupancy.atCell(cx, cz, 1, 'other'), undefined, label);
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

const testCardinalQuarterTurnExactness = (): void => {
  // Exact 90-deg multiples produce exact integer [cos, sin] with no trig residue.
  const exactPairs: readonly (readonly [number, readonly [number, number]])[] = [
    [0, [1, 0]],
    [90, [0, 1]],
    [180, [-1, 0]],
    [270, [0, -1]],
    [360, [1, 0]],
    [-90, [0, -1]],
    [-180, [-1, 0]],
    [-270, [0, 1]],
  ];
  for (const [deg, expected] of exactPairs) {
    assert.deepEqual(boxYawCosSin(deg), expected, `boxYawCosSin(${deg})`);
  }

  // Direct reproduction from #1072: 2x1 at (0, 0) rotated 180 deg around pivot (16, 8).
  const reproBox = {
    from_16: [0, 0, 0] as const,
    to_16: [32, 16, 16] as const,
    pivot_16: [16, 0, 8] as const,
    rotation_y_deg: 180,
  };
  assert.deepEqual(rotatedBoxBounds16(reproBox), [0, 0, 32, 16]);
  assert.deepEqual(boxCellRange16(reproBox), [0, 0, 1, 0]);

  // Off-center corner pivot across all four exact quarter turns.
  const cornerPivotCases: readonly (readonly [
    number,
    readonly [number, number, number, number],
    readonly [number, number, number, number],
  ])[] = [
    [0, [0, 0, 32, 16], [0, 0, 1, 0]],
    [90, [-16, 0, 0, 32], [-1, 0, -1, 1]],
    [180, [-32, -16, 0, 0], [-2, -1, -1, -1]],
    [270, [0, -32, 16, 0], [0, -2, 0, -1]],
  ];
  for (const [deg, bounds, cells] of cornerPivotCases) {
    const box = {
      from_16: [0, 0, 0] as const,
      to_16: [32, 16, 16] as const,
      pivot_16: [0, 0, 0] as const,
      rotation_y_deg: deg,
    };
    assert.deepEqual(rotatedBoxBounds16(box), bounds, `corner pivot bounds ${deg}`);
    assert.deepEqual(boxCellRange16(box), cells, `corner pivot cells ${deg}`);
  }
};

const testCardinalSignedOrigins = (): void => {
  const origins: readonly (readonly [number, number])[] = [
    [0, 0],
    [3, 2],
    [-4, -3],
    [-2, 1],
    [2, -3],
  ];
  const sizes: readonly (readonly [number, number])[] = [
    [2, 1],
    [3, 1],
    [2, 2],
    [1, 1],
  ];
  const quarterYaws = [0, 90, 180, 270, -90, -180, -270, 360] as const;

  for (const [ox, oz] of origins) {
    for (const [w, d] of sizes) {
      for (const yaw of quarterYaws) {
        const swap = Math.abs(Math.round(yaw / 90)) % 2 === 1;
        const [rw, rd] = swap ? [d, w] : [w, d];
        const cx2 = ox * 2 + w;
        const cz2 = oz * 2 + d;
        const expected: ZoneFootprint = {
          x0: Math.floor((cx2 - rw) / 2),
          x1: Math.ceil((cx2 + rw) / 2) - 1,
          z0: Math.floor((cz2 - rd) / 2),
          z1: Math.ceil((cz2 + rd) / 2) - 1,
        };
        const spec: InteriorPropSpec = {
          id: 'cardinal',
          kind: 'table',
          at: [ox, 1, oz],
          size: [w, d],
          facing: 'north',
          rotation_deg: yaw,
        };
        const label = `${w}x${d} at (${ox},${oz}) yaw ${yaw}`;
        assert.deepEqual(propCellRect(spec), expected, label);
        assert.deepEqual(propFootprintCoords(spec, ox, oz), cellsOf(expected), label);
        assert.ok(propFitsBounds(spec, ox, oz, expected), label);
        const occupancy = facingOccupancyFor([spec]);
        assert.equal(occupancy.atCell(expected.x0 - 1, expected.z0, 1, 'other'), undefined);
        assert.equal(occupancy.atCell(expected.x0, expected.z0 - 1, 1, 'other'), undefined);
      }
    }
  }
};

const ZERO_DNA: StyleDna = { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 };
const TABLE: InteriorPropSpec = {
  id: 'tilted',
  kind: 'table',
  at: [0, 1, 0],
  size: [2, 1],
  facing: 'north',
};
const UNROTATED_RECT = { x0: 0, x1: 1, z0: 0, z1: 0 };
const TILTED_RECT = { x0: -1, x1: 2, z0: -1, z1: 1 };

const testYawGeometryParity = (): void => {
  const omitted = [0, 0.00001, -0.00001, 0.001, -0.001, 0.01, -0.01];
  const retained = [0.010001, -0.010001, 0.1, 180.01, 179.99, 180 + 1e-7, 180 - 1e-7];
  for (const yaw of [...omitted, ...retained]) {
    const spec = { ...TABLE, rotation_deg: yaw };
    const isOmitted = omitted.includes(yaw);
    const expected = isOmitted ? UNROTATED_RECT : TILTED_RECT;
    const label = `effective yaw ${yaw}`;
    const compiled = compileInteriorProp(spec, ZERO_DNA, 7);
    const mount = compileInteriorProp(
      { ...spec, kind: 'custom_prop', asset_alias: 'test_mount', profile: boxProfile(2) },
      ZERO_DNA,
      7,
    ).custom_mounts[0];
    assert.ok(mount, label);
    assert.equal(mount.rotation_y_deg, isOmitted ? 0 : yaw, label);
    const geometryCells = new Set<string>();
    for (const box of compiled.boxes) {
      assert.equal(box.rotation_y_deg, isOmitted ? undefined : yaw, label);
      assert.deepEqual(box.pivot_16, isOmitted ? undefined : [16, 16, 8], label);
      const [x0, z0, x1, z1] = boxCellRange16(box);
      for (const [x, z] of cellsOf({ x0, x1, z0, z1 })) geometryCells.add(`${x},${z}`);
    }
    assert.deepEqual(geometryCells, new Set(cellsOf(expected).map(([x, z]) => `${x},${z}`)), label);
    assert.deepEqual(propCellRect(spec), expected, label);
    assert.deepEqual(semanticRect(spec), expected, label);
    assert.deepEqual(propFootprintCoords(spec, 0, 0), cellsOf(expected), label);
    assert.ok(propFitsBounds(spec, 0, 0, expected), label);
    assert.equal(propFitsBounds(spec, 0, 0, UNROTATED_RECT), isOmitted, label);
    assert.equal(orientedPropFootprint(spec, [2, 1]).cardinal, isOmitted, label);
    const occupancy = facingOccupancyFor([spec]);
    for (const [x, z] of cellsOf(TILTED_RECT)) {
      const occupied = geometryCells.has(`${x},${z}`);
      assert.equal(occupancy.atCell(x, z, 1, 'other'), occupied ? spec : undefined, label);
    }
  }
};

const testDiningYawParity = (): void => {
  const dining: InteriorPropSpec = { ...TABLE, kind: 'dining_set', rotation_deg: 0 };
  const baseline = compileInteriorProp(dining, ZERO_DNA, 7);
  for (const yaw of [0.001, -0.001, 0.01, -0.01]) {
    const nearZero = { ...dining, rotation_deg: yaw };
    assert.deepEqual(diningChairPoses(nearZero), diningChairPoses(dining));
    assert.deepEqual(compileInteriorProp(nearZero, ZERO_DNA, 7), baseline);
    assert.deepEqual(propFootprintCoords(nearZero, 0, 0), propFootprintCoords(dining, 0, 0));
  }
};

const testSymmetricNonCardinalAndFractionalOverlap = (): void => {
  // Exact 3-4-5 Pythagorean rotation: 10x10 centered at origin has exact bounds [-112, -112, 112, 112].
  // The roundoff budget absorbs trig jitter on both min and max edges without phantom cells.
  const pythagBox = {
    from_16: [-80, 0, -80] as const,
    to_16: [80, 16, 80] as const,
    pivot_16: [0, 0, 0] as const,
    rotation_y_deg: (Math.atan2(3, 4) * 180) / Math.PI,
  };
  assert.deepEqual(boxCellRange16(pythagBox), [-7, -7, 6, 6]);
  for (const revolution of [-2, 1, 2]) {
    assert.deepEqual(
      boxCellRange16({ ...pythagBox, rotation_y_deg: pythagBox.rotation_y_deg + revolution * 360 }),
      [-7, -7, 6, 6],
    );
  }

  // The same rotated bounds shifted by much less than the old blanket inset still occupy
  // the adjacent cells on the protruding side.
  for (const [delta, expected] of [
    [-1e-9, [-8, -8, 6, 6]],
    [1e-9, [-7, -7, 7, 7]],
  ] as const) {
    assert.deepEqual(
      boxCellRange16({
        ...pythagBox,
        from_16: [-80 + delta, 0, -80 + delta],
        to_16: [80 + delta, 16, 80 + delta],
        pivot_16: [delta, 0, delta],
      }),
      expected,
    );
  }
};

const testExactFractionalEdges = (): void => {
  for (const overlap of [0.001, 5e-7, 32 * Number.EPSILON]) {
    const minBox = { from_16: [-overlap, 0, -overlap] as const, to_16: [32, 16, 16] as const };
    const maxBox = {
      from_16: [0, 0, 0] as const,
      to_16: [32 + overlap, 16, 16 + overlap] as const,
    };
    assert.deepEqual(boxCellRange16(minBox), [-1, -1, 1, 0]);
    assert.deepEqual(boxCellRange16(maxBox), [0, 0, 2, 1]);

    const box = { ...minBox, to_16: maxBox.to_16, pivot_16: [0, 0, 0] as const };
    assert.deepEqual(boxCellRange16(box), [-1, -1, 2, 1]);
    assert.deepEqual(boxCellRange16({ ...box, rotation_y_deg: 0 }), [-1, -1, 2, 1]);
    assert.deepEqual(boxCellRange16({ ...box, rotation_y_deg: 90 }), [-2, -1, 0, 2]);
    assert.deepEqual(boxCellRange16({ ...box, rotation_y_deg: 180 }), [-3, -2, 0, 0]);
  }
  assert.deepEqual(boxCellRange16({ from_16: [-32, 0, -16], to_16: [0, 16, 0] }), [-2, -1, -1, -1]);
  // The smallest representable overlap is still an overlap, even if division by 16 underflows.
  assert.deepEqual(
    boxCellRange16({ from_16: [-Number.MIN_VALUE, 0, -16], to_16: [16, 16, Number.MIN_VALUE] }),
    [-1, -1, 0, 0],
  );
};

testCardinalQuarterTurnExactness();
testCardinalSignedOrigins();
testYawGeometryParity();
testDiningYawParity();
testSymmetricNonCardinalAndFractionalOverlap();
testExactFractionalEdges();

console.log('ashfox interior prop footprint parity tests ok');
