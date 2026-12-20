import assert from 'node:assert/strict';
import {
  applyCivilGrading,
  blendCurveWeight,
  classifyGradeSupport,
  type CivilGradeRequest,
} from '../../src/compiler/world/civilGrade';
import { snapEntryAnchor, verifyFoundationContacts } from '../../src/compiler/world/anchorSnap';
import {
  assertCorridorGradeFeasibility,
  buildCorridorSamples,
  CorridorFeasibilityError,
} from '../../src/compiler/world/corridor';
import { assertConsumedWorldOptions } from '../../src/compiler/world/siteGrade';
import { fitRetainingWalls } from '../../src/compiler/world/village/groundworks';
import { parseWorldSource } from '../../src/project/world';
import { CAMPUS_FILES, mountainCampusSource } from '../support/spatialCampus';
import { compileTestWorld } from '../support/world';

const grid = { gridSize: 33, size: 32, cellSize: 1 };
const ramp = (gx: number, gz: number) => 10 + 0.25 * (gx - 16) + 0.1 * (gz - 16);
const makeField = (fn: (gx: number, gz: number) => number) => {
  const out = new Float32Array(grid.gridSize * grid.gridSize);
  for (let gz = 0; gz < grid.gridSize; gz += 1)
    for (let gx = 0; gx < grid.gridSize; gx += 1) out[gz * grid.gridSize + gx] = fn(gx, gz);
  return out;
};
const diskReq = (
  id: string,
  cx: number,
  cz: number,
  r: number,
  over: Partial<CivilGradeRequest> = {},
): CivilGradeRequest => ({
  id,
  priority: 10,
  noiseDamp: 0.85,
  smoothRadius: 3,
  falloffRadius: 4,
  retainingThreshold: 2,
  edgeBlend: 'quintic',
  bounds: { minX: cx - r, maxX: cx + r, minZ: cz - r, maxZ: cz + r },
  signedDistance: (wx, wz) => Math.hypot(wx - cx, wz - cz) - r,
  ...over,
});

// 1. Inclined plane preserved, 1–2m spike/pit residuals damped, zero-damp & outside cells exact.
const plane = makeField(ramp);
const planeRes = applyCivilGrading(plane, grid, [diskReq('a', 0, 0, 6)]);
for (let i = 0; i < plane.length; i += 1)
  assert.ok(Math.abs(planeRes.heights[i]! - plane[i]!) < 1e-5, 'plane slope preserved');
const noisy = makeField(
  (gx, gz) =>
    ramp(gx, gz) + ((gx + gz) & 1 ? 1.5 : -1.5) * (Math.hypot(gx - 16, gz - 16) <= 10 ? 1 : 0),
);
const zero = applyCivilGrading(noisy, grid, [diskReq('a', 0, 0, 6, { noiseDamp: 0 })]);
assert.deepEqual(zero.heights, noisy, 'zero noise_damp preserves relief verbatim');
const damped = applyCivilGrading(noisy, grid, [diskReq('a', 0, 0, 6, { falloffRadius: 0 })]);
const rms = (f: Float32Array) => {
  let s = 0,
    n = 0;
  for (let gz = 12; gz <= 20; gz += 1)
    for (let gx = 12; gx <= 20; gx += 1) {
      const e = f[gz * grid.gridSize + gx]! - plane[gz * grid.gridSize + gx]!;
      s += e * e;
      n += 1;
    }
  return Math.sqrt(s / n);
};
assert.ok(rms(damped.heights) < rms(noisy) * 0.4, '1-2m high-frequency residual reduced');
assert.equal(damped.heights[0], noisy[0], 'outside hard boundary exact');
assert.equal(damped.touched[0], 0);

// 2. Chunk halo equality, request order independence, water exclusion & validation.
const chunk = applyCivilGrading(noisy, grid, [diskReq('a', 0, 0, 6)], {
  chunkBounds: { minGx: 10, maxGx: 18, minGz: 10, maxGz: 18 },
});
const full = applyCivilGrading(noisy, grid, [diskReq('a', 0, 0, 6)]);
for (let gz = 10; gz <= 18; gz += 1)
  for (let gx = 10; gx <= 18; gx += 1)
    assert.equal(chunk.heights[gz * 33 + gx], full.heights[gz * 33 + gx], 'chunk seam exact');
const pair = [
  diskReq('a', -2, 0, 6, { targetElevation: 12 }),
  diskReq('b', 2, 0, 6, { targetElevation: 18 }),
];
assert.deepEqual(
  applyCivilGrading(noisy, grid, [...pair].reverse()).heights,
  applyCivilGrading(noisy, grid, pair).heights,
  'order independent',
);
const wetIdx = 16 * 33 + 16;
const excl = applyCivilGrading(noisy, grid, [diskReq('w', 0, 0, 6, { targetElevation: 25 })], {
  isExcluded: (i) => i === wetIdx,
});
assert.equal(excl.heights[wetIdx], noisy[wetIdx], 'protected water excluded');
assert.equal(blendCurveWeight(0, 'quintic'), 1);
assert.equal(blendCurveWeight(1, 'quintic'), 0);
for (const bad of [
  { noiseDamp: 1.2 },
  { noiseDamp: 0.5, smoothRadius: 0 },
  { falloffRadius: -1 },
  { retainingThreshold: -0.5 },
]) {
  assert.throws(() => applyCivilGrading(noisy, grid, [diskReq('bad', 0, 0, 6, bad)]));
}

// 3. Retaining threshold equality vs above-threshold wall & anchor snapping matrix.
assert.equal(classifyGradeSupport(2, 2), 'slope');
assert.equal(classifyGradeSupport(2.01, 2), 'retaining');
const w = [
  {
    id: 'w1',
    start: [0, 0] as const,
    end: [4, 0] as const,
    topY: 12,
    bottomY: 10,
    thickness: 1,
    style: 'masonry' as const,
  },
];
assert.equal(fitRetainingWalls(w, [], () => 10, 2).length, 0, 'equal drop stays slope');
assert.equal(fitRetainingWalls(w, [], () => 9, 2).length, 1, 'above threshold emits wall');
const box = { position: [0, 10, 0] as const, facingDeg: 45, footprint: [6, 4] as const };
const cases = [
  ['level', [{ x: 4, y: 10, z: 2 }], true, 'level'],
  ['ramp', [{ x: 4, y: 9.2, z: 2 }], true, 'ramp'],
  ['stair', [{ x: 4, y: 8, z: 2 }], true, 'stair'],
  ['disconnected', [{ x: 40, y: 10, z: 40 }], false, 'disconnected'],
  ['blocked', [{ x: 0, y: 10, z: 0 }], false, 'blocked'],
] as const;
for (const [label, stations, ok, kindOrReason] of cases) {
  const res = snapEntryAnchor({ box, entryAnchor: [0, 0, 2] }, stations);
  assert.equal(res.connected, ok, label);
  assert.equal(ok ? res.kind : res.reason, kindOrReason, label);
}
assert.equal(
  snapEntryAnchor({ box }, [{ x: 4, y: 10, z: -4 }], { headroomAt: () => 1.5 }).reason,
  'headroom',
);
assert.equal(verifyFoundationContacts([{ id: 'b', box }], () => 12)[0]?.kind, 'buried');
assert.equal(
  verifyFoundationContacts([{ id: 's', box, foundationRule: 'slope' }], () => 12).length,
  0,
);

// 4. Hard-cut syntax, pending constraint rejection & independent mountain campus determinism.
assert.throws(() =>
  parseWorldSource(mountainCampusSource({ flatten: 'flatten { blend = 6; }' }), 'bad.ashfox'),
);
assert.throws(() =>
  parseWorldSource(
    mountainCampusSource({ flatten: 'flatten { noise_damp = 0.8; smooth_radius = 0; }' }),
    'bad.ashfox',
  ),
);
for (const [label, extra] of [
  ['S1', { roadExtra: 'contour_bias = 0.5;' }],
  ['S4', { flatten: 'subdivision = grid;' }],
] as const) {
  const parsed = parseWorldSource(mountainCampusSource(extra), `${label}.ashfox`);
  assert.throws(() => assertConsumedWorldOptions(parsed, `${label}.ashfox`), /unconsumed/);
}
const wild = compileTestWorld(
  parseWorldSource(mountainCampusSource(), 'campus_wild.ashfox'),
  CAMPUS_FILES,
);
const groomedSrc = mountainCampusSource({
  flatten:
    'flatten { noise_damp = 0.9; smooth_radius = 2.5; falloff_radius = 8; retaining_threshold = 1.5; edge_blend = quintic; }',
  roadExtra: 'noise_damp = 0.8; smooth_radius = 2; falloff_radius = 6; retaining_threshold = 1.5;',
  poiExtra: 'foundation_rule = slope;',
});
const groomedA = compileTestWorld(
  parseWorldSource(groomedSrc, 'campus_groomed.ashfox'),
  CAMPUS_FILES,
);
const groomedB = compileTestWorld(
  parseWorldSource(groomedSrc, 'campus_groomed.ashfox'),
  CAMPUS_FILES,
);
assert.equal(wild.settlements[0]?.village?.palette, 'concrete_glass');
assert.deepEqual(
  groomedA.heightfield.heights,
  groomedB.heightfield.heights,
  'deterministic repeat',
);
assert.equal(groomedA.settlements[0]?.village?.retainingThreshold, 1.5);

// 5. Physical stair landing feasibility: 1.5m continuous level travel, bidirectional risers.
const flight = (n: number, dir = 1, dy = 1, x0 = 0, y0 = 0) =>
  Array.from({ length: n + 1 }, (_, i) => [x0 + i * 2, y0 + i * dir * dy, 0] as const);
const checkStairs = (pts: readonly (readonly [number, number, number])[]) =>
  assertCorridorGradeFeasibility({
    corridorId: 'st',
    gradeMode: 'stairs',
    samples: buildCorridorSamples(pts),
    rawElevationAt: () => 0,
    maxSlope: 1,
  });
const isStairErr = (code: string) => (e: unknown) =>
  e instanceof CorridorFeasibilityError && e.code === code;
const landing = 'corridor.stairs.landing';
const up12 = flight(12);
const dn12 = flight(12, -1);
type StairRow = readonly [string, readonly (readonly [number, number, number])[], string | null];
const stairRows: readonly StairRow[] = [
  ['12 asc', up12, null],
  ['12 asc + short end', [...up12, [24.5, 12, 0]], null],
  ['13 asc', flight(13), landing],
  ['12 + 1.49m + 1', [...up12, [25.49, 12, 0], [27.49, 13, 0]], landing],
  ['12 + 1.5m + 1', [...up12, [25.5, 12, 0], [27.5, 13, 0]], null],
  [
    'sub 1.5m + dup',
    [...up12, [24.5, 12, 0], [24.5, 12, 0], [25, 12, 0], [25.5, 12, 0], [27.5, 13, 0]],
    null,
  ],
  ['sub 1.49m', [...up12, [24.5, 12, 0], [25, 12, 0], [25.49, 12, 0], [27.49, 13, 0]], landing],
  ['12 + dup + 1', [...up12, [24, 12, 0], [26, 13, 0]], landing],
  ['13 asc 0.3m', flight(13, 1, 0.3), landing],
  ['12 desc', dn12, null],
  ['13 desc', flight(13, -1), landing],
  ['12 desc + 1.49m + 1', [...dn12, [25.49, -12, 0], [27.49, -13, 0]], landing],
  ['12 desc + 1.5m + 1', [...dn12, [25.5, -12, 0], [27.5, -13, 0]], null],
  ['6 up + 7 dn', [...flight(6), ...flight(6, -1, 1, 14, 5)], landing],
  [
    '2m riser',
    [
      [0, 0, 0],
      [2, 2, 0],
    ],
    'corridor.stairs.riser',
  ],
];
for (const [label, pts, code] of stairRows) {
  if (code) assert.throws(() => checkStairs(pts), isStairErr(code), label);
  else assert.doesNotThrow(() => checkStairs(pts), label);
}
assert.throws(
  () =>
    compileTestWorld(
      parseWorldSource(mountainCampusSource({ roadExtra: 'grade_mode = stairs;' }), 's.ashfox'),
      CAMPUS_FILES,
    ),
  isStairErr(landing),
);

console.log('sitegrading tests ok');
