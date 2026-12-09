import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { lockJunctionPlateaus } from '../../src/compiler/world/roadJunctions';
import type { Xz } from '../../src/compiler/world/roadWaypoints';
import { WorldSpatialBins } from '../../src/compiler/world/spatialBins';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { measureBinWork } from './worldbinwork';

interface TestRoadPath {
  readonly pts2d: readonly Xz[];
  readonly width: number;
  readonly grade: boolean;
}

const makeLine = (x0: number, z0: number, x1: number, z1: number, count: number): readonly Xz[] =>
  Array.from({ length: count }, (_, i) => {
    const t = i / (count - 1);
    return [x0 + (x1 - x0) * t, z0 + (z1 - z0) * t] as const;
  });

const referenceJunctionCenters = (
  paths: readonly TestRoadPath[],
): readonly { readonly x: number; readonly z: number; readonly rad: number }[] => {
  const joints: { readonly x: number; readonly z: number; readonly rad: number }[] = [];
  for (let i = 0; i < paths.length; i += 1) {
    const a = paths[i]!;
    if (!a.grade) continue;
    for (let j = i + 1; j < paths.length; j += 1) {
      const b = paths[j]!;
      if (!b.grade) continue;
      const rad = Math.max(a.width, b.width);
      const hitDist = rad * 0.85;
      for (let ia = 2; ia < a.pts2d.length - 2; ia += 2) {
        const pa = a.pts2d[ia]!;
        for (let ib = 2; ib < b.pts2d.length - 2; ib += 2) {
          const pb = b.pts2d[ib]!;
          if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > hitDist) continue;
          const [jx, jz] = [(pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5];
          if (!joints.some((k) => Math.hypot(k.x - jx, k.z - jz) < Math.max(8, k.rad + rad + 6))) {
            joints.push({ x: jx, z: jz, rad });
          }
          break;
        }
      }
    }
  }
  return joints;
};

const testJunctionBoundaryAndOrder = (): void => {
  const gridSize = 129;
  const size = 256;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;

  // Multi-partition fixture: 3-way crossing (order matters), bin-boundary exact hit (8.5m),
  // just-outside miss (8.51m), wide+narrow asymmetric reach, non-graded ferry, short route.
  const paths: readonly TestRoadPath[] = [
    // Route 0 & 1 & 2: 3-way junction near (-40, -40) where (0,1) must win before (0,2)
    { pts2d: makeLine(-56, -40, -24, -40, 17), width: 6, grade: true },
    { pts2d: makeLine(-40, -56, -40, -24, 17), width: 6, grade: true },
    { pts2d: makeLine(-38, -56, -38, -24, 17), width: 10, grade: true },
    // Non-graded ferry crossing route 0 directly — must be ignored
    { pts2d: makeLine(-52, -56, -52, -24, 17), width: 8, grade: false },
    // Short path (length 4 -> no ia in [2, length-2)) — must be ignored
    { pts2d: makeLine(-40, -44, -40, -36, 4), width: 10, grade: true },
    // Exact boundary hit straddling bin edge x = 0 / x = 10.2 (width 12 -> hitDist = 10.2)
    {
      pts2d: [
        [-2, 40],
        [-1, 40],
        [0, 40],
        [1, 40],
        [2, 40],
      ],
      width: 4,
      grade: true,
    },
    {
      pts2d: [
        [10.2, 36],
        [10.2, 38],
        [10.2, 40],
        [10.2, 42],
        [10.2, 44],
      ],
      width: 12,
      grade: true,
    },
    // Just outside hitDist (10.21 > 10.2) in another quadrant
    {
      pts2d: [
        [60, -40],
        [60, -38],
        [60, -36],
        [60, -34],
        [60, -32],
      ],
      width: 4,
      grade: true,
    },
    {
      pts2d: [
        [70.21, -40],
        [70.21, -38],
        [70.21, -36],
        [70.21, -34],
        [70.21, -32],
      ],
      width: 12,
      grade: true,
    },
  ];

  const expectedJoints = referenceJunctionCenters(paths);
  assert.equal(expectedJoints.length, 2, '3-way dedupes to 1 and exact boundary adds 1');

  const heights = Float32Array.from({ length: count }, (_, i) => 12 + (i % gridSize) * 0.05);
  const waterLevel = new Float32Array(count).fill(-1e6);
  const riverMask = new Float32Array(count);
  const lockedPads = new Uint8Array(count);

  lockJunctionPlateaus(
    paths,
    heights,
    waterLevel,
    riverMask,
    undefined,
    lockedPads,
    gridSize,
    size,
    cellSize,
    0,
  );

  // Verify expected junction centers are locked and non-hit/ferry centers are untouched
  for (const jt of expectedJoints) {
    const idx = worldGridIndex({ gridSize, size, cellSize }, jt.x, jt.z);
    assert.equal(lockedPads[idx], 1, `junction at (${jt.x}, ${jt.z}) locked`);
  }
  const missIdx = worldGridIndex({ gridSize, size, cellSize }, 65.1, -36);
  assert.equal(lockedPads[missIdx], 0, 'just-outside route pair is not locked');
  const ferryIdx = worldGridIndex({ gridSize, size, cellSize }, -52, -40);
  assert.equal(lockedPads[ferryIdx], 0, 'non-graded ferry crossing is not locked');

  // Verify 3-way junction used route (0,1) rad=6 rather than (0,2) rad=10
  const outsideRad6 = worldGridIndex({ gridSize, size, cellSize }, -40, -32);
  assert.equal(lockedPads[outsideRad6], 0, '(0,1) rad=6 won before (0,2) rad=10');
};

const testSparseSeparatedRoutesAvoidPairWork = (): void => {
  const gridSize = 65;
  const size = 512;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const paths: TestRoadPath[] = Array.from({ length: 24 }, (_, i) => {
    const col = i % 6;
    const row = Math.floor(i / 6);
    const x = -220 + col * 85;
    const z = -220 + row * 120;
    return { pts2d: makeLine(x, z, x, z + 40, 61), width: 4, grade: true };
  });

  const lockedPads = new Uint8Array(count);
  const querySpy = mock.method(WorldSpatialBins.prototype, 'query');
  const hypotSpy = mock.method(Math, 'hypot');
  try {
    lockJunctionPlateaus(
      paths,
      new Float32Array(count).fill(10),
      new Float32Array(count).fill(-1e6),
      new Float32Array(count),
      undefined,
      lockedPads,
      gridSize,
      size,
      cellSize,
      0,
    );
    assert.ok(querySpy.mock.callCount() > 0, 'junction broad phase queries WorldSpatialBins');
    assert.equal(hypotSpy.mock.callCount(), 0, 'separated routes do zero pair distance checks');
    assert.equal(
      lockedPads.reduce((a, b) => a + b, 0),
      0,
    );
  } finally {
    querySpy.mock.restore();
    hypotSpy.mock.restore();
  }
};

const testMixedWidthSparseRoutesBoundNarrowWork = (): void => {
  const gridSize = 65;
  const size = 1024;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const paths: TestRoadPath[] = [
    // Narrow routes spaced 30m apart: outside 3.4m reach, but inside a wide route's 68m reach
    ...Array.from({ length: 16 }, (_, i) => {
      const col = i % 4;
      const row = Math.floor(i / 4);
      const x = -200 + col * 30;
      const z = -200 + row * 60;
      return { pts2d: makeLine(x, z, x, z + 20, 41), width: 4, grade: true };
    }),
    // Distant wide route must not enlarge narrow-to-narrow bin span or query radius
    { pts2d: makeLine(360, 360, 420, 360, 21), width: 80, grade: true },
  ];

  const lockedPads = new Uint8Array(count);
  const hypotSpy = mock.method(Math, 'hypot');
  try {
    lockJunctionPlateaus(
      paths,
      new Float32Array(count).fill(10),
      new Float32Array(count).fill(-1e6),
      new Float32Array(count),
      undefined,
      lockedPads,
      gridSize,
      size,
      cellSize,
      0,
    );
    assert.equal(
      hypotSpy.mock.callCount(),
      0,
      'distant wide route causes zero narrow-to-narrow distance checks',
    );
    assert.equal(
      lockedPads.reduce((a, b) => a + b, 0),
      0,
    );
  } finally {
    hypotSpy.mock.restore();
  }
};

const testOverlappingRoutesPreserveLegacyOrderAndBoundWork = (): void => {
  const gridSize = 129;
  const size = 256;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const paths: readonly TestRoadPath[] = [
    { pts2d: makeLine(-100, 0, 100, 0, 201), width: 6, grade: true },
    { pts2d: makeLine(-100, 1, 100, 1, 201), width: 6, grade: true },
    { pts2d: makeLine(-100, 2, 100, 2, 201), width: 10, grade: true },
  ];

  const expectedJoints = referenceJunctionCenters(paths);
  assert.ok(expectedJoints.length > 5 && expectedJoints.length < 25, 'dedupes overlapping hits');
  assert.ok(
    expectedJoints.every((jt) => jt.rad === 6),
    'legacy (0,1) pair wins over (0,2) and (1,2) across the full overlap',
  );

  const lockedPads = new Uint8Array(count);
  const hypotSpy = mock.method(Math, 'hypot');
  try {
    lockJunctionPlateaus(
      paths,
      new Float32Array(count).fill(10),
      new Float32Array(count).fill(-1e6),
      new Float32Array(count),
      undefined,
      lockedPads,
      gridSize,
      size,
      cellSize,
      0,
    );
    for (const jt of expectedJoints) {
      const idx = worldGridIndex({ gridSize, size, cellSize }, jt.x, jt.z);
      assert.equal(lockedPads[idx], 1, `overlapping junction at (${jt.x}, ${jt.z}) locked`);
    }
    const outsideRad6 = worldGridIndex({ gridSize, size, cellSize }, expectedJoints[0]!.x, 9);
    assert.equal(lockedPads[outsideRad6], 0, 'rad=6 plateau used instead of rad=10');
    assert.ok(
      hypotSpy.mock.callCount() < 15000,
      `overlapping routes stay bounded (got ${hypotSpy.mock.callCount()} hypot calls)`,
    );
  } finally {
    hypotSpy.mock.restore();
  }
};

const graded = (paths: readonly TestRoadPath[]): number =>
  paths.reduce((n, p) => n + Math.max(0, Math.ceil((p.pts2d.length - 4) / 2)), 0);

const testWideAcceptedRoutesBoundIndexWork = (): void => {
  const gridSize = 65;
  const size = 8192;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  const runFor = (wide: number): { work: number; samples: number } => {
    const paths: readonly TestRoadPath[] = [
      { pts2d: makeLine(-1500, 0, 1500, 0, 601), width: wide, grade: true },
      { pts2d: makeLine(0, -1500, 0, 1500, 601), width: wide, grade: true },
      // Narrow far-off crossing pair on a grid node keeps fine bins next to the wide tier.
      { pts2d: makeLine(3022, 3072, 3122, 3072, 101), width: 4, grade: true },
      { pts2d: makeLine(3072, 3022, 3072, 3122, 101), width: 4, grade: true },
    ];
    const expected = referenceJunctionCenters(paths);
    assert.ok(expected.some((jt) => jt.rad === wide) && expected.some((jt) => jt.rad === 4));
    const lockedPads = new Uint8Array(count);
    const work = measureBinWork(() =>
      lockJunctionPlateaus(
        paths,
        new Float32Array(count).fill(10),
        new Float32Array(count).fill(-1e6),
        new Float32Array(count),
        undefined,
        lockedPads,
        gridSize,
        size,
        cellSize,
        0,
      ),
    );
    for (const jt of expected) {
      const idx = worldGridIndex({ gridSize, size, cellSize }, jt.x, jt.z);
      assert.equal(lockedPads[idx], 1, `width ${wide} junction at (${jt.x}, ${jt.z}) locked`);
    }
    return { work, samples: graded(paths) };
  };

  const w600 = runFor(600);
  const w2400 = runFor(2400);
  // Fixed 8m bins expanded by 0.85 * width covered ~16k bins per 600m sample (~260k at 2400m).
  assert.ok(
    w600.work < 40 * w600.samples,
    `600m route index work stays per-sample bounded (got ${w600.work} bins for ${w600.samples} samples)`,
  );
  assert.ok(
    w2400.work <= w600.work * 1.25,
    `index work does not scale with route area (600m: ${w600.work}, 2400m: ${w2400.work})`,
  );
};

const testExtremeFiniteRoadReachKeepsCandidates = (): void => {
  const gridSize = 65;
  const size = 8192;
  const cellSize = size / (gridSize - 1);
  const count = gridSize * gridSize;
  // 0.85 * MAX_VALUE exceeds 2^1023: an uncapped power-of-two tier span overflows to Infinity.
  const extreme = Number.MAX_VALUE;
  const paths: readonly TestRoadPath[] = [
    { pts2d: makeLine(-3000, -3000, -2000, -3000, 101), width: extreme, grade: true },
    { pts2d: makeLine(2000, 3000, 3000, 3000, 101), width: 4, grade: true },
    { pts2d: makeLine(0, 2000, 0, 2500, 51), width: extreme, grade: true },
  ];
  const expected = referenceJunctionCenters(paths);
  assert.ok(expected.length > 0 && expected.every((jt) => jt.rad === extreme));
  const heights = new Float32Array(count).fill(10);
  const lockedPads = new Uint8Array(count);
  const work = measureBinWork(() =>
    lockJunctionPlateaus(
      paths,
      heights,
      new Float32Array(count).fill(-1e6),
      new Float32Array(count),
      undefined,
      lockedPads,
      gridSize,
      size,
      cellSize,
      0,
    ),
  );
  for (const jt of expected) {
    const idx = worldGridIndex({ gridSize, size, cellSize }, jt.x, jt.z);
    assert.equal(lockedPads[idx], 1, `extreme-width junction at (${jt.x}, ${jt.z}) locked`);
  }
  assert.equal(
    lockedPads.reduce((n, v) => n + v, 0),
    count,
    'extreme-width junction disk covers the whole grid',
  );
  const samples = graded(paths);
  assert.ok(
    Number.isFinite(work) && work < 40 * samples,
    `extreme-width index work stays bounded (got ${work} bins for ${samples} samples)`,
  );
};

testJunctionBoundaryAndOrder();
testSparseSeparatedRoutesAvoidPairWork();
testMixedWidthSparseRoutesBoundNarrowWork();
testOverlappingRoutesPreserveLegacyOrderAndBoundWork();
testWideAcceptedRoutesBoundIndexWork();
testExtremeFiniteRoadReachKeepsCandidates();
console.log('world road junction spatial bins tests ok');
