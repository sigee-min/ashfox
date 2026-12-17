import assert from 'node:assert/strict';
import { detectWaterfalls } from '../../src/compiler/world/hydrology';
import { DRY_WATER_LEVEL } from '../../src/compiler/world/waterSurface';
import { compileHydrology } from '../../src/compiler/world/hydrology';
import { buildOceanMask } from '../../src/compiler/world/hydroFlow';

import { containLakes } from '../../src/compiler/world/hydrologyProfile';
import {
  carveTerminusPond,
  collectBasin,
  lakeWorkspace,
  type LakeSeed,
} from '../../src/compiler/world/hydroLakes';

for (const n of [1, 2, 7, 1025]) {
  const border: number[] = [];
  // A dry map reads just the perimeter while seeding the flood.
  const dry = new Proxy(new Float32Array(n * n).fill(1), {
    get(target, key) {
      if (typeof key === 'string' && Number.isInteger(Number(key))) border.push(Number(key));
      return Reflect.get(target, key, target);
    },
  });
  buildOceanMask(dry, n, 0);
  assert.equal(border.length, n === 1 ? 1 : 4 * n - 4);
  let cursor = 0;
  for (let i = 0; i < n * n; i++) {
    if (i < n || i >= n * (n - 1) || i % n === 0 || i % n === n - 1)
      assert.equal(border[cursor++], i);
  }
  if (n < 7) continue;
  const terrain = new Float32Array(n * n).fill(10);
  terrain[0] = terrain[n + 1] = terrain[3 * n + 3] = 0;
  const expected = new Uint8Array(n * n);
  expected[0] = expected[n + 1] = 1;
  assert.deepEqual(buildOceanMask(terrain, n, 0), expected);
}

const run = (
  heights: Float32Array,
  lakes: number,
  locks = new Uint8Array(heights.length),
  edge: 'landlocked' | 'ocean' = 'landlocked',
) => {
  const n = Math.sqrt(heights.length);
  // A moisture read here would mean disabled river flow ran.
  const moisture = new Proxy(new Float32Array(0), {
    get() {
      throw Error('unexpected flow');
    },
  });
  return compileHydrology(heights, moisture, n, n - 1, 1, 0, { rivers: 0, lakes }, edge, locks);
};

// Count full-grid allocations and component copies only during synchronous compilation.
const measured = (compile: () => ReturnType<typeof run>) => {
  const floats = Float32Array,
    ints = Int32Array;
  const original = Object.getOwnPropertyDescriptor(ints.prototype, 'slice');
  const slice = ints.prototype.slice;
  let floatGrids = 0,
    intGrids = 0,
    copies = 0;
  try {
    globalThis.Float32Array = new Proxy(floats, {
      construct(target, args) {
        if (args[0] !== 0) floatGrids++;
        return Reflect.construct(target, args);
      },
    });
    globalThis.Int32Array = new Proxy(ints, {
      construct(target, args) {
        intGrids++;
        return Reflect.construct(target, args);
      },
    });
    ints.prototype.slice = function (start, end) {
      copies++;
      return slice.call(this, start, end);
    };
    const result = compile();
    return { result, floatGrids, intGrids, copies };
  } finally {
    globalThis.Float32Array = floats;
    globalThis.Int32Array = ints;
    if (original) Object.defineProperty(ints.prototype, 'slice', original);
    else Reflect.deleteProperty(ints.prototype, 'slice');
  }
};

for (const edge of ['ocean', 'landlocked'] as const) {
  const n = 1025;
  const heights = new Float32Array(n * n).fill(10);
  const locks = new Uint8Array(n * n);
  heights[0] = heights[1] = heights[4 * n + 4] = 0;
  locks[1] = 1;
  const { result, floatGrids, intGrids } = measured(() => run(heights, 0, locks, edge));
  assert.equal(floatGrids, 2);
  assert.equal(intGrids, edge === 'ocean' ? 1 : 0);
  const expected = new Float32Array(n * n).fill(-1e6);
  expected[0] = expected[4 * n + 4] = 0.88;
  assert.deepEqual(result.waterLevel, expected);
  assert.equal(result.oceanMask[0], Number(edge === 'ocean'));
  assert.equal(result.oceanMask[4 * n + 4], 0);
  assert.equal(result.lakeMask.some(Boolean), false);
  assert.equal(result.riverMask.some(Boolean), false);
  for (let z = 100; z < 103; z++) {
    heights.fill(4, z * n + 100, z * n + 103);
    expected.fill(9.88, z * n + 100, z * n + 103);
  }
  const lakeOnly = measured(() => run(heights, 1, locks, edge));
  assert.equal(lakeOnly.floatGrids, 3);
  assert.equal(lakeOnly.intGrids, intGrids + 2);
  assert.deepEqual(lakeOnly.result.waterLevel, expected);
  assert.equal(lakeOnly.result.lakes[0]!.cellCount, 9);
  assert.deepEqual(lakeOnly.result.oceanMask, result.oceanMask);
}

const square = (h: Float32Array, n: number, x: number, z: number, side: number) => {
  for (let row = z; row < z + side; row++) h.fill(10, row * n + x, row * n + x + side);
};
{
  const n = 257;
  const heights = new Float32Array(n * n).fill(30);
  for (let z = 2; z < 120; z += 3) for (let x = 2; x < n - 1; x += 3) heights[z * n + x] = 10;
  square(heights, n, 2, 128, 125);
  for (const x of [135, 150, 165]) square(heights, n, x, 128, 8);
  const { result, copies, intGrids, floatGrids } = measured(() => run(heights, 2));
  assert.equal(copies, 0);
  // Priority flood heap plus a single reusable component buffer.
  assert.equal(intGrids, 2);
  assert.equal(floatGrids, 3);
  assert.deepEqual(
    result.lakes.map((l) => l.cellCount),
    [125 ** 2, 64],
  );
  assert.equal(result.lakeMask[128 * n + 135], 1);
  assert.equal(result.lakeMask[128 * n + 150], 0);
  assert.equal(result.lakeMask[2 * n + 2], 0);
  assert.equal(result.waterLevel[128 * n + 2], Math.fround(29.88));
  const work = lakeWorkspace(n * n);
  let visits = 0;
  assert.equal(
    collectBasin(work, 0, 0, n, () => {
      visits++;
      return true;
    }),
    n * n,
  );
  assert.equal(visits, n * n - 1);
}

for (const separation of ['diagonal', 'locked', 'edge']) {
  const n = 17;
  const heights = new Float32Array(n * n).fill(30);
  square(heights, n, 4, 4, 3);
  square(heights, n, 7, separation === 'edge' ? 6 : 7, 3);
  for (let z = 0; z < 4; z++) heights[z * n + 4] = 20;
  const locks = new Uint8Array(n * n);
  if (separation === 'locked') locks[6 * n + 6] = 1;
  const result = run(heights, 1, locks);
  assert.equal(result.lakes.length, separation === 'locked' ? 2 : 1);
  assert.equal(result.waterLevel[4 * n + 4], Math.fround(separation === 'locked' ? 9.88 : 19.88));
  if (separation === 'locked') {
    assert.equal(result.lakeMask[6 * n + 6], 0);
    assert.equal(result.waterLevel[7 * n + 7], Math.fround(20.85));
  } else {
    assert.equal(result.lakes[0]!.cellCount, 18);
    for (let i = 0; i < n * n; i++)
      if (result.lakeMask[i]) assert.equal(result.waterLevel[i], result.lakes[0]!.waterLevel);
  }
}

for (const split of [false, true]) {
  const n = 17;
  const center = 8 * n + 8;
  const heights = new Float32Array(n * n).fill(30);
  const waterLevel = new Float32Array(n * n).fill(-1e6);
  const lakeMask = new Uint8Array(n * n);
  const lockedPads = new Uint8Array(n * n);
  const seeds: LakeSeed[] = [];
  // Only the southern edge touches the low bank.
  heights[center + 5 * n] = 10;
  if (split) lockedPads.fill(1, 9 * n, 10 * n);
  carveTerminusPond(center, 1, heights, waterLevel, lakeMask, lockedPads, seeds, n, n - 1, 1);
  containLakes(
    {
      heights,
      waterLevel,
      lakeMask,
      lockedPads,
      gridSize: n,
      cellSize: 1,
      oceanMask: new Uint8Array(n * n),
      riverMask: new Float32Array(n * n),
    },
    lakeWorkspace(n * n),
  );

  assert.equal(seeds.length, 1);
  const { member, lake } = seeds[0]!;
  const level = waterLevel[member];
  assert.equal(level, waterLevel[center]);
  assert.equal(level, Math.fround(split ? 29.88 : 9.88));
  let count = 0;
  for (let i = 0; i < n * n; i++) {
    const z = Math.floor(i / n);
    const inside = Math.hypot((i % n) - 8, z - 8) <= 4.5 && (!split || z <= 8);
    assert.equal(lakeMask[i], Number(inside));
    assert.equal(waterLevel[i], inside ? level : -1e6);
    if (inside) count++;
  }
  assert.equal(lake.cellCount, count);
}

// Only the moist columns accumulate enough flow to start above sea level.
const slope = (lockedPads: Uint8Array, edge: 'landlocked' | 'ocean' = 'ocean', columns = [16]) => {
  const n = 33;
  const heights = Float32Array.from(lockedPads, (_, i) => 2 * (26 - Math.floor(i / n)));
  const before = heights.slice();
  const moisture = Float32Array.from(lockedPads, (_, i) => Number(columns.includes(i % n)));
  const hydro = compileHydrology(
    heights,
    moisture,
    n,
    32,
    1,
    0,
    { lakes: 0, rivers: 1 },
    edge,
    lockedPads,
  );
  for (let i = 0; i < lockedPads.length; i++) {
    if (!lockedPads[i]) continue;
    assert.equal(heights[i], before[i]);
    assert.equal(hydro.waterLevel[i], DRY_WATER_LEVEL);
    assert.equal(hydro.riverMask[i], 0);
  }
  const falls = detectWaterfalls(hydro.rivers, [], hydro.waterLevel, n, 32);
  const index = ([x, , z]: readonly number[]) => (z! + 16) * n + x! + 16;
  for (const river of hydro.rivers) {
    for (const point of river.points) {
      assert.equal(lockedPads[index(point)], 0);
      assert.ok(hydro.waterLevel[index(point)]! > DRY_WATER_LEVEL);
    }
  }
  for (const fall of falls) {
    assert.equal(lockedPads[index(fall.top)], 0);
    assert.equal(lockedPads[index(fall.bottom)], 0);
  }
  return { hydro, falls, heights, before };
};

for (const edge of ['landlocked', 'ocean'] as const) {
  const locks = new Uint8Array(33 * 33).fill(1, 20 * 33, 23 * 33);
  const { hydro, falls, heights, before } = slope(locks, edge);
  assert.deepEqual(hydro.rivers, []);
  assert.deepEqual(hydro.lakes, []);
  assert.deepEqual(falls, []);
  assert.deepEqual(heights, before);
  assert.equal(hydro.riverMask.some(Boolean), false);
}
{
  const locks = new Uint8Array(33 * 33);
  const clear = slope(locks);
  assert.equal(clear.hydro.rivers.length, 1);
  const path = clear.hydro.rivers[0]!.points;
  assert.equal(path.length, 15);
  assert.ok(path.every(([x, , z], i) => x === 0 && z === i - 4));
  assert.ok(clear.falls.length > 0);
  for (const row of [20, 26]) {
    const pad = locks.slice();
    pad[row * 33 + 16] = 1;
    const diverted = slope(pad);
    assert.deepEqual(diverted, slope(pad));
    const points = diverted.hydro.rivers[0]!.points;
    assert.equal(points.length, path.length);
    assert.equal(points[row - 12]![0], -1);
    assert.ok(diverted.falls.length > 0);
  }
}

{
  // The first candidate dead-ends. Its adjacent source must still be available.
  const pad = new Uint8Array(33 * 33).fill(1, 20 * 33 + 15, 20 * 33 + 18);
  const { hydro } = slope(pad, 'ocean', [16, 17]);
  assert.equal(hydro.rivers.length, 1);
  const points = hydro.rivers[0]!.points;
  assert.equal(points[0]![0], 1);
  assert.equal(points[0]![2], -4);
  assert.equal(points[8]![0], 2);
}
