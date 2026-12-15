import { testBridgeProfiles } from '../support/look';
import { mock } from 'node:test';
import { runHydrologyStage } from '../../src/compiler/world/compileWater';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import assert from 'node:assert/strict';
import { gradeBridgeBankPairs } from '../../src/compiler/world/bridgeBanks';
import { lockJunctionPlateaus } from '../../src/compiler/world/roadJunctions';
import { DRY_WATER_LEVEL, oceanSurface } from '../../src/compiler/world/waterSurface';
import { computeFloodFloorGrid } from '../../src/compiler/world/hydroSite';

const WATER_FLUSH_OFFSET = 0.88;
const FLOOD_DATUM_CLEARANCE_M = 1.25;
const FLOOD_SCAN_RADIUS_M = 3.0;
const DRY_SENTINEL = -1e6;

const referenceSnappedWaterSurface = (
  rawLevel: number,
  height: number,
  seaLevel: number,
): number => {
  if (height <= seaLevel && rawLevel <= seaLevel) return seaLevel + WATER_FLUSH_OFFSET;
  const qTop = Math.round(height);
  const step = Math.ceil(rawLevel - WATER_FLUSH_OFFSET - 1e-4);
  return Math.max(qTop + WATER_FLUSH_OFFSET, step + WATER_FLUSH_OFFSET);
};

const referenceWetCellWaterSurface = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  nIdx: number,
): number => {
  const nh = heights[nIdx]!;
  const wl = waterLevel[nIdx]!;
  if (nh > seaLevel && wl <= Math.round(nh) + 0.05) return -Infinity;
  return referenceSnappedWaterSurface(wl, nh, seaLevel);
};

const referenceFloodFloorGrid = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  const out = new Float32Array(gridSize * gridSize).fill(DRY_SENTINEL);
  const radCells = Math.max(1, Math.ceil(FLOOD_SCAN_RADIUS_M / cellSize));
  for (let gz = 0; gz < gridSize; gz += 1) {
    const row = gz * gridSize;
    for (let gx = 0; gx < gridSize; gx += 1) {
      let maxW = -Infinity;
      for (let dz = -radCells; dz <= radCells; dz += 1) {
        const nz = gz + dz;
        if (nz < 0 || nz >= gridSize) continue;
        const nRow = nz * gridSize;
        for (let dx = -radCells; dx <= radCells; dx += 1) {
          const nx = gx + dx;
          if (nx < 0 || nx >= gridSize || Math.hypot(dx, dz) * cellSize > FLOOD_SCAN_RADIUS_M) {
            continue;
          }
          maxW = Math.max(
            maxW,
            referenceWetCellWaterSurface(heights, waterLevel, seaLevel, nRow + nx),
          );
        }
      }
      if (maxW > -1e5) out[row + gx] = maxW + FLOOD_DATUM_CLEARANCE_M;
    }
  }
  return out;
};

const createDeterministicField = (
  gridSize: number,
  seed: number,
  seaLevel: number,
): { heights: Float32Array; waterLevel: Float32Array; riverMask: Float32Array } => {
  const total = gridSize * gridSize;
  const heights = new Float32Array(total);
  const waterLevel = new Float32Array(total);
  const riverMask = new Float32Array(total);
  let state = seed >>> 0;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
  for (let i = 0; i < total; i += 1) {
    const r = next();
    if (r < 0.08) {
      heights[i] = seaLevel - 2 + next() * 2;
      waterLevel[i] = next() < 0.5 ? seaLevel - 0.5 : seaLevel + next() * 3;
    } else if (r < 0.22) {
      const h = seaLevel + 0.5 + next() * 14;
      heights[i] = h;
      waterLevel[i] = Math.round(h) + 0.06 + next() * 3.5;
      riverMask[i] = 1;
    } else {
      const h = seaLevel + 1 + next() * 16;
      heights[i] = h;
      waterLevel[i] = Math.round(h) + (next() < 0.5 ? -2 : 0.05);
    }
  }
  return { heights, waterLevel, riverMask };
};

const assertBitIdentical = (actual: Float32Array, expected: Float32Array, label: string): void => {
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  for (let i = 0; i < actual.length; i += 1) {
    assert.ok(
      Object.is(actual[i], expected[i]),
      `${label}: mismatch at index ${i} (actual=${actual[i]}, expected=${expected[i]})`,
    );
  }
};

const testExactParityAcrossRadiiAndBorders = (): void => {
  const cases: readonly { gridSize: number; cellSize: number; seaLevel: number; seed: number }[] = [
    { gridSize: 1, cellSize: 1.0, seaLevel: 4, seed: 11 },
    { gridSize: 5, cellSize: 0.25, seaLevel: 2, seed: 23 },
    { gridSize: 17, cellSize: 4.0, seaLevel: 5, seed: 37 },
    { gridSize: 19, cellSize: 3.0, seaLevel: 5, seed: 41 },
    { gridSize: 25, cellSize: 1.0, seaLevel: 6, seed: 53 },
    { gridSize: 32, cellSize: 0.5, seaLevel: 0, seed: 67 },
    { gridSize: 49, cellSize: 0.3, seaLevel: -2, seed: 79 },
  ];
  for (const cfg of cases) {
    const { heights, waterLevel, riverMask } = createDeterministicField(
      cfg.gridSize,
      cfg.seed,
      cfg.seaLevel,
    );
    const actual = computeFloodFloorGrid(
      heights,
      waterLevel,
      riverMask,
      cfg.seaLevel,
      cfg.gridSize,
      cfg.cellSize,
    );
    const expected = referenceFloodFloorGrid(
      heights,
      waterLevel,
      cfg.seaLevel,
      cfg.gridSize,
      cfg.cellSize,
    );
    assertBitIdentical(actual, expected, `grid=${cfg.gridSize},cell=${cfg.cellSize}`);
    const repeat = computeFloodFloorGrid(
      heights,
      waterLevel,
      riverMask,
      cfg.seaLevel,
      cfg.gridSize,
      cfg.cellSize,
    );
    assertBitIdentical(repeat, actual, `determinism grid=${cfg.gridSize},cell=${cfg.cellSize}`);
  }
};

const testWetCellFilteringAndSnappingSemantics = (): void => {
  const gridSize = 11;
  const cellSize = 1.0;
  const seaLevel = 4.0;
  const heights = new Float32Array(gridSize * gridSize).fill(10.0);
  const waterLevel = new Float32Array(gridSize * gridSize).fill(8.0);
  const riverMask = new Float32Array(gridSize * gridSize);

  // All dry -> every cell remains DRY_SENTINEL
  const allDry = computeFloodFloorGrid(
    heights,
    waterLevel,
    riverMask,
    seaLevel,
    gridSize,
    cellSize,
  );
  assert.ok(
    allDry.every((v) => v === DRY_SENTINEL),
    'all-dry grid must remain at sentinel',
  );

  // Empty grid -> length 0
  const empty = computeFloodFloorGrid(
    new Float32Array(0),
    new Float32Array(0),
    new Float32Array(0),
    seaLevel,
    0,
    cellSize,
  );
  assert.equal(empty.length, 0);

  // Wet-cell threshold: nh > seaLevel && wl <= Math.round(nh) + 0.05 is DRY (Float32-safe value <= 10.05)
  heights[5 * gridSize + 5] = 10.4;
  waterLevel[5 * gridSize + 5] = 10.049;
  const dryAtThreshold = computeFloodFloorGrid(
    heights,
    waterLevel,
    riverMask,
    seaLevel,
    gridSize,
    cellSize,
  );
  assert.equal(dryAtThreshold[5 * gridSize + 5], DRY_SENTINEL, 'below +0.05 must stay dry');

  // Just above threshold: snaps via Math.round(height) + 0.88 and step ceil
  waterLevel[5 * gridSize + 5] = 10.06;
  const wetAboveThreshold = computeFloodFloorGrid(
    heights,
    waterLevel,
    riverMask,
    seaLevel,
    gridSize,
    cellSize,
  );
  const expectedSnap = Math.fround(10 + WATER_FLUSH_OFFSET + FLOOD_DATUM_CLEARANCE_M);
  assert.equal(
    wetAboveThreshold[5 * gridSize + 5],
    expectedSnap,
    'center must snap to qTop+0.88+1.25',
  );
  // Disk border at cellSize=1.0, radius=3.0: (3,0) in, (2,2) in, (3,1) out, (0,4) out
  assert.equal(wetAboveThreshold[5 * gridSize + 8], expectedSnap, '(+3,0) must be inside 3m disk');
  assert.equal(wetAboveThreshold[5 * gridSize + 2], expectedSnap, '(-3,0) must be inside 3m disk');
  assert.equal(wetAboveThreshold[7 * gridSize + 7], expectedSnap, '(+2,+2) must be inside 3m disk');
  assert.equal(wetAboveThreshold[3 * gridSize + 3], expectedSnap, '(-2,-2) must be inside 3m disk');
  assert.equal(
    wetAboveThreshold[6 * gridSize + 8],
    DRY_SENTINEL,
    '(+3,+1) must be outside 3m disk',
  );
  assert.equal(wetAboveThreshold[9 * gridSize + 5], DRY_SENTINEL, '(0,+4) must be outside 3m disk');

  // Sub-sea-level cell with rawLevel <= seaLevel snaps to seaLevel + 0.88
  heights[0] = 2.0;
  waterLevel[0] = 1.0;
  // Step-ceiling boundary: rawLevel = 12.88005 -> ceil(12.88005 - 0.88 - 1e-4) = 12; rawLevel = 12.8802 -> 13
  heights[0 * gridSize + 10] = 10.0;
  waterLevel[0 * gridSize + 10] = 12.8802;
  const mixed = computeFloodFloorGrid(heights, waterLevel, riverMask, seaLevel, gridSize, cellSize);
  const expectedMixed = referenceFloodFloorGrid(heights, waterLevel, seaLevel, gridSize, cellSize);
  assertBitIdentical(mixed, expectedMixed, 'wet-cell snapping and disk border');
};

const testMaxGridBoundedWorkAndDiskBoundary = (): void => {
  const gridSize = 1025;
  const cellSize = 0.0625;
  const seaLevel = 4.0;
  const total = gridSize * gridSize;
  const heights = new Float32Array(total).fill(10.0);
  const waterLevel = new Float32Array(total).fill(11.5);
  const riverMask = new Float32Array(total);

  // Place a higher spike at center (512, 512) to verify exact r=48 disk boundary on the max grid
  const cx = 512;
  const cz = 512;
  heights[cz * gridSize + cx] = 20.0;
  waterLevel[cz * gridSize + cx] = 24.5;
  const baseDatum = Math.fround(11 + WATER_FLUSH_OFFSET + FLOOD_DATUM_CLEARANCE_M);
  const spikeDatum = Math.fround(24 + WATER_FLUSH_OFFSET + FLOOD_DATUM_CLEARANCE_M);

  const origHypot = Math.hypot;
  let hypotCalls = 0;
  Math.hypot = (...args: number[]): number => {
    hypotCalls += 1;
    return origHypot(...args);
  };
  let out: Float32Array;
  const startedAt = performance.now();
  try {
    out = computeFloodFloorGrid(heights, waterLevel, riverMask, seaLevel, gridSize, cellSize);
  } finally {
    Math.hypot = origHypot;
  }
  const elapsedMs = performance.now() - startedAt;

  // Previously ~9.4 billion Math.hypot calls on 1025x1025; bounded disk span setup uses <= 200.
  assert.ok(
    hypotCalls <= 200,
    `expected bounded Math.hypot calls on max grid (<= 200), got ${hypotCalls}`,
  );
  assert.ok(
    elapsedMs < 5000,
    `expected bounded runtime on all-wet 1025x1025 max grid (< 5000ms), got ${elapsedMs.toFixed(1)}ms`,
  );

  // Exact r = 3.0m / 0.0625m = 48 cells boundary checks around (512, 512):
  // (48, 0): dist = 3.0000m (inside); (49, 0): dist = 3.0625m (outside)
  assert.equal(out[cz * gridSize + (cx + 48)], spikeDatum, '(+48,0) must be inside 3m disk');
  assert.equal(out[cz * gridSize + (cx - 48)], spikeDatum, '(-48,0) must be inside 3m disk');
  assert.equal(out[(cz + 48) * gridSize + cx], spikeDatum, '(0,+48) must be inside 3m disk');
  assert.equal(out[(cz - 48) * gridSize + cx], spikeDatum, '(0,-48) must be inside 3m disk');
  assert.equal(out[cz * gridSize + (cx + 49)], baseDatum, '(+49,0) must be outside 3m disk');
  assert.equal(out[(cz + 49) * gridSize + cx], baseDatum, '(0,+49) must be outside 3m disk');

  // Diagonal boundary: hypot(33, 34) * 0.0625 = 2.9614m <= 3.0m (inside)
  //                    hypot(34, 34) * 0.0625 = 3.0052m >  3.0m (outside)
  assert.equal(out[(cz + 34) * gridSize + (cx + 33)], spikeDatum, '(+33,+34) must be inside disk');
  assert.equal(out[(cz - 33) * gridSize + (cx - 34)], spikeDatum, '(-34,-33) must be inside disk');
  assert.equal(out[(cz + 34) * gridSize + (cx + 34)], baseDatum, '(+34,+34) must be outside disk');
  assert.equal(out[(cz - 34) * gridSize + (cx - 34)], baseDatum, '(-34,-34) must be outside disk');
};

testExactParityAcrossRadiiAndBorders();
testWetCellFilteringAndSnappingSemantics();
testMaxGridBoundedWorkAndDiskBoundary();

const testGradingFloodFloor = (): void => {
  const gridSize = 9;
  const size = 8;
  const cellSize = 1;
  const count = gridSize * gridSize;
  const center = Math.floor(count / 2);
  const bankA = center - 3;
  const bankB = center + 3;
  const axis = [-4, -2, 0, 2, 4];
  const roads = [
    { pts2d: axis.map((x) => [x, 0] as const), width: 1, grade: true },
    { pts2d: axis.map((z) => [0, z] as const), width: 1, grade: true },
  ];

  // The fractional case crosses a deck rounding boundary only after ocean snapping.
  for (const seaLevel of [2, 2.0625]) {
    const supplied = new Float32Array(count);
    supplied[bankA] = 2.25;
    supplied[bankB] = seaLevel === 2 ? 4.5 : 2.5;
    supplied[center] = 2.375;
    for (const floodFloor of [undefined, supplied]) {
      const heights = new Float32Array(count).fill(seaLevel + 0.125);
      const waterLevel = new Float32Array(count).fill(DRY_WATER_LEVEL);
      const riverMask = new Float32Array(count);
      const lockedPads = new Uint8Array(count);
      gradeBridgeBankPairs(
        [
          {
            at: [0, 0],
            direction: [1, 0],
            span: 6,
            width: 2,
            profile: testBridgeProfiles.authored('test.ashfox', 'ford'),
          },
        ],
        {
          heights,
          waterLevel,
          riverMask,
          lockedPads,
          gridSize,
          size,
          cellSize,
          seaLevel,
          ...(floodFloor && { floodFloor }),
        },
      );
      lockJunctionPlateaus(
        roads,
        heights,
        waterLevel,
        riverMask,
        floodFloor,
        lockedPads,
        gridSize,
        size,
        cellSize,
        seaLevel,
      );
      const ocean = oceanSurface(seaLevel);
      const deck = Math.ceil(floodFloor ? Math.max(supplied[bankA]!, supplied[bankB]!) : ocean);
      assert.deepEqual(
        [heights[bankA], heights[bankB], heights[center]],
        [deck, deck, Math.fround(floodFloor ? supplied[center]! : ocean)],
      );
    }
  }
};

testGradingFloodFloor();

const shore = (path: string, dense = false) =>
  parseWorldSource(
    `ashfox 1
world shore {
  terrain {
    size = 64u; chunk_size = ${dense ? 8 : 32}u; chunk_quads = ${dense ? 128 : 32};
    seed = 5; edge = ocean; sea_level = 0; hydrology { rivers = 0; lakes = false; }
  }
  region island { landform = continent; at = (0, 0); radius = 24; elevation = 8; climate = temperate; }
  ${path}
}`,
    'shore.ashfox',
  );

const compileCountingFloors = (source: ReturnType<typeof shore>, expected: number) => {
  const spy = mock.fn(computeFloodFloorGrid);
  const getter = mock.getter(
    require('../../src/compiler/world/hydroSite'),
    'computeFloodFloorGrid',
    () => spy,
  );
  try {
    const product = compileTestWorld(source);
    assert.equal(spy.mock.callCount(), expected);
    return product;
  } finally {
    getter.mock.restore();
  }
};

const compileWithReferenceFloor = (source: ReturnType<typeof shore>) => {
  const stage = runHydrologyStage;
  const eager: typeof stage = (unit, macro, relief) => {
    const { hydro } = stage(unit, macro, relief);
    const floodFloor = referenceFloodFloorGrid(
      macro.heights,
      hydro.waterLevel,
      unit.terrain.seaLevel,
      macro.gridSize,
      macro.cellSize,
    );
    return { hydro, floodFloor };
  };
  const getter = mock.getter(
    require('../../src/compiler/world/compileWater'),
    'runHydrologyStage',
    () => eager,
  );
  try {
    return compileTestWorld(source);
  } finally {
    getter.mock.restore();
  }
};

const testCivilFloodFloor = () => {
  const endpoints = 'from = (-12, 0); to = (12, 0); width = 3; max_slope = 0.35; surface = dirt;';
  for (const path of [
    '',
    `road lane { ${endpoints} }`,
    `for i in 0..1 { road lane_\${i} { ${endpoints} } }`,
    `route lane { kind = trail; ${endpoints} }`,
  ]) {
    const source = shore(path);
    const expected = compileWithReferenceFloor(source);
    const actual = compileCountingFloors(source, path ? 1 : 0);
    assert.deepEqual(actual.heightfield, expected.heightfield);
    assert.deepEqual(actual.water, expected.water);
    assert.deepEqual(actual.roads, expected.roads);
    assert.deepEqual(actual.bridges, expected.bridges);
    const ocean = oceanSurface(source.terrain.seaLevel);
    assert.ok(actual.heightfield.waterLevel.includes(Math.fround(ocean)));
    if (path) {
      assert.equal(actual.roads.length, 1);
      assert.equal(actual.roads[0]!.points[0]![1], Math.fround(ocean + FLOOD_DATUM_CLEARANCE_M));
    }
  }
};

testCivilFloodFloor();

const denseShore = compileCountingFloors(shore('', true), 0);
assert.equal(denseShore.heightfield.gridSize, 1025);
assert.ok(denseShore.heightfield.waterLevel.includes(Math.fround(oceanSurface(0))));
