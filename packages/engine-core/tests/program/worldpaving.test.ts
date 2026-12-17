import { testThemes } from '../support/look';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  gridCellIndex,
  type VillageTerrainEnv,
  type Xz,
} from '../../src/compiler/world/village/contract';
import {
  bakeLaneCurbBorders,
  buildRoadCoreLock,
  prepareLaneGrade,
} from '../../src/compiler/world/village/curbing';
import { compileVillageLanes } from '../../src/compiler/world/village/lanes';
import { prepareVillageSurfaces } from '../../src/compiler/world/village/plan';
import { WorldInputError } from '../../src/project/world';
import {
  ASPHALT_SURFACE,
  COBBLE_SURFACE,
  keepRoadway,
} from '../../src/compiler/world/village/paving';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/roadSurface';
import {
  compileStreetFixture,
  cloneEnv,
  makeEnv,
  makeFixtureVillage,
  paintRoadLine,
} from '../support/worldpaving';
const trackPavementAccess = (
  env: VillageTerrainEnv,
): {
  readonly tracked: VillageTerrainEnv;
  readonly stats: { reads: number; writes: number; maxDistSq: number };
} => {
  const stats = { reads: 0, writes: 0, maxDistSq: 0 };
  const recordIdx = (prop: string | symbol): void => {
    if (typeof prop !== 'string') return;
    const idx = Number(prop);
    if (!Number.isInteger(idx) || idx < 0) return;
    const gx = idx % env.gridSize;
    const gz = (idx - gx) / env.gridSize;
    const half = (env.gridSize - 1) * 0.5;
    stats.maxDistSq = Math.max(stats.maxDistSq, (gx - half) ** 2 + (gz - half) ** 2);
  };
  const wrap = <T extends Float32Array | Uint8Array>(arr: T): T =>
    new Proxy(arr, {
      get(target, prop, receiver) {
        if (prop === 'slice') {
          return () => {
            throw new Error('Unexpected full-grid slice() on world pavement buffer');
          };
        }
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          stats.reads += 1;
          recordIdx(prop);
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(target, prop, value, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          stats.writes += 1;
          recordIdx(prop);
        }
        return Reflect.set(target, prop, value, receiver);
      },
    });
  return {
    tracked: {
      ...env,
      roadMask: wrap(env.roadMask),
      roadSurface: wrap(env.roadSurface),
    },
    stats,
  };
};
// Bounded local access & zero full-grid slice() on a large world (257x257 = 66,049 cells).
for (const regime of ['medieval_town', 'modern_urban'] as const) {
  const baseEnv = makeEnv(257, 256);
  // Incoming local highway crossing the settlement at (0, 0) + distant road far away at (110, 110).
  const roadSurf = regime === 'modern_urban' ? ASPHALT_SURFACE : COBBLE_SURFACE;
  paintRoadLine(baseEnv, -24, 2, 24, 2, 2, 0.96, roadSurf);
  paintRoadLine(baseEnv, 96, 96, 120, 120, 2, 0.96, roadSurf);
  const { village, lanes, roads } = makeFixtureVillage(regime, 0, 0);
  const lock = buildRoadCoreLock(roads, baseEnv);
  const centerIdx = gridCellIndex(baseEnv, 0, 2);
  const next = centerIdx + 1;
  const tile = { code: roadSurf, tile: 'moss' };
  const roadTiles: NonNullable<VillageTerrainEnv['roadTiles']> = {
    [centerIdx]: tile,
  };
  const cells: Record<number, number> = { [centerIdx]: 0 };
  const { tracked, stats } = trackPavementAccess({
    ...cloneEnv(baseEnv),
    roadTiles,
    curbProfile: { height: 0.2, cells },
  });
  const saved = keepRoadway(tracked, village, lanes);
  const captureReads = stats.reads;
  assert.ok(
    captureReads > 0 && captureReads < baseEnv.roadMask.length * 0.05,
    `${regime}: capture reads (${captureReads}) must scale with local footprint, not world area (${baseEnv.roadMask.length})`,
  );
  // Distant road at (110, 110) is > 130m from (0, 0); local capture must stay strictly local.
  assert.ok(
    Math.sqrt(stats.maxDistSq) < 40,
    `${regime}: capture touched cells too far from settlement (dist=${Math.sqrt(stats.maxDistSq).toFixed(1)})`,
  );
  // Overwrite cells locally and restore both without lock and with lock.
  stats.reads = 0;
  stats.writes = 0;
  delete roadTiles[centerIdx];
  delete cells[centerIdx];
  roadTiles[next] = tile;
  cells[next] = 0.31;
  tracked.roadSurface[centerIdx] = URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  tracked.roadMask[centerIdx] = 0.5;
  saved.restore();
  assert.deepEqual(roadTiles, { [centerIdx]: tile });
  assert.deepEqual(cells, { [centerIdx]: 0 });
  assert.equal(tracked.roadSurface[centerIdx], roadSurf);
  assert.equal(tracked.roadMask[centerIdx], 0.5, 'unlocked restore preserves roadMask');
  const unlockedWrites = stats.writes;
  assert.ok(
    unlockedWrites < 400,
    `${regime}: unlocked restore writes (${unlockedWrites}) must scale with local paved cells`,
  );
  stats.writes = 0;
  saved.restore(lock);
  assert.equal(tracked.roadSurface[centerIdx], roadSurf);
  assert.equal(
    tracked.roadMask[centerIdx],
    Math.fround(0.96),
    'locked restore recovers original roadMask',
  );
  assert.ok(
    stats.writes < 400,
    `${regime}: locked restore writes (${stats.writes}) must scale with local locked paved cells`,
  );
  // Distant road cells must remain untouched and intact.
  const distantIdx = gridCellIndex(tracked, 110, 110);
  assert.equal(tracked.roadMask[distantIdx], Math.fround(0.96));
  assert.equal(tracked.roadSurface[distantIdx], roadSurf);
}
// Empty-grid boundary safety: zero gridSize returns a safe no-op restore.
{
  const emptyEnv = makeEnv(0, 0);
  const { village, lanes } = makeFixtureVillage('medieval_town', 0, 0);
  const saved = keepRoadway(emptyEnv, village, lanes);
  saved.restore();
  saved.restore(new Uint8Array(0));
}
const pavingDigest = ({ roadMask, roadSurface }: VillageTerrainEnv): string => {
  // Encode Float32 masks in a fixed byte order so the fixture is portable.
  const masks = Buffer.alloc(roadMask.byteLength);
  for (let i = 0; i < roadMask.length; i += 1) masks.writeFloatLE(roadMask[i]!, i * 4);
  return createHash('sha256').update(masks).update(roadSurface).digest('hex');
};
// Digests of every mask and surface cell from the three original paving passes.
const segmentFixtures = [
  {
    name: 'cardinal caps and drain spacing',
    width: 2,
    points: [
      [-8, 0],
      [8, 0],
    ],
    street: '913fc796a23c4f9f75f89670594da1981d6237b16fb6671d8930a9bcf16a2b42',
    door: '54e3886687a3982e3e1f5e3630d65cae723e557d80da7b28ccafe8118869b6f7',
    urban: '5f71cf228e36e6211e1320cc3f2518d7fe33041068276633cb3a1e1e9b14d7ec',
  },
  {
    name: 'diagonal padding',
    width: 1.25,
    points: [
      [-7, -7],
      [7, 7],
    ],
    street: '24fdaff5488edf5b517ed60a1618fde55a831dd554663ebdb6c4f469fd8a7046',
    door: '753e9bff6d4403186cc8ee9a55369c33da8cf2ad506ad1470822bd7de1d17e5f',
    urban: '9ac510055ea0cdfcfe80f03b4a23c584449c4d81cd468295ab2bce7e947129f9',
  },
  {
    name: 'bend and overlapping bands',
    width: 2.4,
    points: [
      [-8, -4],
      [-1, -4],
      [5, 2],
      [5, 9],
    ],
    street: '9f4aeec61190a96adb7d61a554f6acbf24654f108bed1ae3f65daa6b8f307ac8',
    door: 'd914030edf99cf83ab519f27425e409a08c3f2d40760f4a0b4fe39d01f0e0658',
    urban: '64a33f3336755828752f0f0f61c702fed07652233522c232983e45e2eab94f15',
  },
  {
    name: 'clips against both edges',
    width: 2.4,
    points: [
      [-19, -13],
      [-13, -13],
      [15, 15],
      [19, 18],
    ],
    street: '5a3182468397a088e05ad4bac5ecf1ef7930959b981fd9f35e0cb2e92c2ca9ae',
    door: '4144023a956d40dd1b335fd0e65e03d77466948b23e92ee7c49314c88179fdce',
    urban: '460996d48e214e33717047302831950e23a19c1fe63084afacf718e3f41ea27b',
  },
  {
    name: 'coincident endpoints',
    width: 2,
    points: [
      [0, 0],
      [0, 0],
    ],
    street: null,
    door: '7e02cae14b925ceaa76d19bb561821be7fc25ba6a411f0bb635d2b5d7076e7e8',
    urban: 'ba927ab3b6137d4366296903ffe21af042e5b9e24a1ac35caa587c42bff26758',
  },
  {
    name: 'fully outside the grid',
    width: 2,
    points: [
      [-20, 2],
      [-20, 6],
    ],
    street: '1ad8be8c632e25a36a38c2aeb6400fc88249e705ff0b0965bcf498879631eca7',
    door: '1ad8be8c632e25a36a38c2aeb6400fc88249e705ff0b0965bcf498879631eca7',
    urban: '1ad8be8c632e25a36a38c2aeb6400fc88249e705ff0b0965bcf498879631eca7',
  },
] as const;
const makeSegmentEnv = (): VillageTerrainEnv => {
  const env = makeEnv(33, 32);
  env.waterLevel[gridCellIndex(env, 0, 0)] = 13;
  const paved = gridCellIndex(env, 1, 1);
  env.roadMask[paved] = 0.98;
  env.roadSurface[paved] = COBBLE_SURFACE;
  return env;
};
const paintCurbFixture = (
  points: readonly Xz[],
  width: number,
  targetAlias?: string,
): VillageTerrainEnv => {
  const env = makeSegmentEnv();
  const buildingsMask = new Uint8Array(env.roadMask.length);
  buildingsMask[gridCellIndex(env, -2, 1)] = 1;
  bakeLaneCurbBorders(
    { theme: testThemes.modern_urban, entries: [] },
    {
      id: 'segment_fixture',
      rank: 'alley',
      width,
      points: points.map(([x, z]) => [x, 12, z]),
      ...(targetAlias ? { targetAlias } : { sidewalkWidthM: 1.5 }),
    },
    env,
    buildingsMask,
  );
  return env;
};
const invalidLane = (err: unknown) =>
  err instanceof WorldInputError &&
  err.detail.code === 'world.layout' &&
  err.detail.file === 'street.ashfox' &&
  err.message.includes('ns_n');
for (const points of [
  [],
  [[0, 0]],
  [
    [0, 0],
    [0.1, 0],
    [0, 0],
  ],
] as const)
  assert.throws(() => compileStreetFixture(points, 2), invalidLane);

const samples = [
  [0, 0],
  [0.75, 0],
  [1, 0],
  [1, 0.75],
  [1, 1],
  [1, 1.1],
] as const;
const lane = compileStreetFixture(samples, 2);
assert.deepEqual(
  lane.points.map(([x, , z]) => [x, z]),
  [samples[0], samples[2], samples[4], samples[5]],
);
assert.deepEqual(lane, compileStreetFixture([samples[0], samples[2], samples[4], samples[5]], 2));
for (const { name, points, width, street, door, urban } of segmentFixtures) {
  if (street !== null) {
    const env = makeSegmentEnv();
    compileStreetFixture(points, width, env);
    assert.equal(pavingDigest(env), street, `${name}: street core`);
  } else assert.throws(() => compileStreetFixture(points, width), invalidLane);
  assert.equal(pavingDigest(paintCurbFixture(points, width, 'hall')), door, `${name}: door border`);
  assert.equal(pavingDigest(paintCurbFixture(points, width)), urban, `${name}: urban curb`);
}

const voxelBoxAvgAt = (env: VillageTerrainEnv, wx: number, wz: number): number => {
  const half = env.size * 0.5;
  const maxC = env.gridSize - 2;
  const gx0 = Math.max(0, Math.min(maxC, Math.floor((wx + half) / env.cellSize)));
  const gz0 = Math.max(0, Math.min(maxC, Math.floor((wz + half) / env.cellSize)));
  const r0 = gz0 * env.gridSize + gx0;
  const r1 = r0 + env.gridSize;
  const sum = env.heights[r0]! + env.heights[r0 + 1]! + env.heights[r1]! + env.heights[r1 + 1]!;
  return Math.round(sum * 0.25) || 0;
};

const assertMaskHeightsUnchanged = (
  before: Float32Array,
  after: Float32Array,
  mask: ArrayLike<number>,
  label: string,
): void => {
  let lockedCount = 0;
  for (let i = 0; i < mask.length; i += 1) {
    if (!mask[i]) continue;
    lockedCount += 1;
    assert.equal(after[i], before[i], `${label}: locked cell ${i} must remain unchanged`);
  }
  assert.ok(lockedCount > 0, `${label}: fixture must lock at least one cell`);
};

const assertUnlockedOneBlockSteps = (
  env: VillageTerrainEnv,
  xs: readonly number[],
  z: number,
  label: string,
): void => {
  for (let i = 1; i < xs.length; i += 1) {
    const prevY = voxelBoxAvgAt(env, xs[i - 1]!, z);
    const curY = voxelBoxAvgAt(env, xs[i]!, z);
    assert.ok(
      Math.abs(curY - prevY) <= 1,
      `${label}: unlocked voxel step between x=${xs[i - 1]} (${prevY}) and x=${xs[i]} (${curY}) exceeds 1`,
    );
  }
};

const runRoadCoreLockSeamTest = (
  label: string,
  roadX: number,
  lanePoints: readonly (readonly [number, number, number])[],
  unlockedXs: readonly number[],
): void => {
  const env = makeEnv(33, 32);
  // Sloped dry lane terrain with an intentional 4m step in the unlocked stretch and a sharp
  // jump against the external road core so both neighbor clamping and voxel-step relaxation fire.
  for (let gz = 0; gz < env.gridSize; gz += 1) {
    for (let gx = 0; gx < env.gridSize; gx += 1) {
      const wx = gx - 16;
      const h = wx <= -4 ? 10 : 14;
      const idx = gz * env.gridSize + gx;
      env.heights[idx] = h;
      env.baseHeights[idx] = h;
    }
  }
  paintRoadLine(env, lanePoints[0]![0], 0, lanePoints[1]![0], 0, 2, 0.96, COBBLE_SURFACE);
  const road = {
    name: `highway_${label}`,
    kind: 'road' as const,
    width: 4,
    surface: 'cobble' as const,
    maxSlopeLimit: 0.3,
    actualMaxSlope: 0,
    points: [[roadX, 20, -12] as const, [roadX, 20, 12] as const],
  };
  const roadCoreLock = buildRoadCoreLock([road], env);
  const roadGx = Math.floor(roadX + env.size * 0.5);
  for (let i = 0; i < roadCoreLock.length; i += 1) {
    if (!roadCoreLock[i]) continue;
    const gx = i % env.gridSize;
    const h = gx <= roadGx ? 18.25 : 23.25;
    env.heights[i] = h;
    env.baseHeights[i] = h;
  }
  const buildingsMask = new Uint8Array(env.heights.length);
  for (const dz of [-1, 0, 1]) {
    const buildingIdx = gridCellIndex(env, Math.floor(roadX) - 1, dz);
    buildingsMask[buildingIdx] = 1;
    env.heights[buildingIdx] = 12;
    env.baseHeights[buildingIdx] = 12;
  }

  const beforeHeights = Float32Array.from(env.heights);
  prepareLaneGrade(lanePoints, env, buildingsMask, roadCoreLock)();

  assertMaskHeightsUnchanged(beforeHeights, env.heights, roadCoreLock, `${label} roadCoreLock`);
  assertMaskHeightsUnchanged(beforeHeights, env.heights, buildingsMask, `${label} buildingsMask`);
  assertUnlockedOneBlockSteps(env, unlockedXs, 0, label);
  const stepIdx = gridCellIndex(env, -4, 0);
  assert.notEqual(
    env.heights[stepIdx],
    beforeHeights[stepIdx],
    `${label}: unlocked dry lane cells must still relax across the 4m step`,
  );
};

// Issue #1152: final voxel step subpass must preserve roadCoreLock cells at both
// road/village intersections and shared endpoints while still relaxing unlocked dry lane cells.
runRoadCoreLockSeamTest(
  'road-village intersection',
  2.4,
  [
    [-12, 10, 0],
    [12, 14, 0],
  ],
  [-11, -10, -9, -8, -7, -6, -5, -4, -3, -2],
);
runRoadCoreLockSeamTest(
  'shared road-lane endpoint',
  6.4,
  [
    [-12, 10, 0],
    [6.4, 20, 0],
  ],
  [-11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1],
);

const gradeReads = (n: number, slope: boolean) => {
  const env = makeEnv(161, 160);
  env.roadMask.fill(1);
  if (slope) for (let i = 0; i < env.heights.length; i++) env.heights[i] = i % 161 < 80 ? 12 : 18;
  const points = Array.from({ length: n }, (_, i) => [i - n / 2, 12, 0] as const);
  let reads = 0;
  const heights = new Proxy(env.heights, {
    get(target, key) {
      reads++;
      return Reflect.get(target, key);
    },
  });
  const grade = prepareLaneGrade(points, { ...env, heights });
  assert.equal(grade(), slope);
  const first = reads;
  assert.equal(grade(), false);
  assert.ok(first > 0 && reads - first <= first);
  // Full heightfield after the original fixed sweep budget.
  assert.equal(
    createHash('sha256').update(env.heights).digest('hex'),
    slope
      ? '6be2a72c5427943dd63faceb90e15c45e2e76fbc7e1aa67179cb0ee93859e3e5'
      : 'edc3e8be3d7d277573a68286d377ff316033de0ce01fb92fe373d5195cb2b93b',
  );
  return first;
};
for (const slope of [false, true]) assert.ok(gradeReads(128, slope) < 2.2 * gradeReads(64, slope));

const verifyRoadLockPass = (count: number, withRoads: boolean): void => {
  const env = makeEnv(257, 256);
  const fixtures = Array.from({ length: count }, (_, i) => {
    const x = (i - (count - 1) / 2) * 48;
    const fixture = makeFixtureVillage(i % 2 ? 'modern_urban' : 'medieval_town', x, 0);
    const village = { ...fixture.village, name: 'town_' + i };
    return { ...fixture, village };
  });
  const planned = new Map(fixtures.map(({ village }) => [village.name, village]));
  const settlements = fixtures.map(({ village, lanes }) => ({
    ...village,
    padElevation: village.plazaElevation,
    placements: village.entries.map((entry) => entry.placement),
    village: { ...village, lanes, plinths: [], props: [], exclusionMasks: [] },
  }));

  let visits = 0;
  const roads = fixtures
    .flatMap(({ roads }) => (withRoads ? roads : []))
    .map((road) => ({
      ...road,
      points: new Proxy(road.points, {
        get(points, key) {
          if (typeof key === 'string' && /^\d+$/.test(key)) visits++;
          return Reflect.get(points, key);
        },
      }),
    }));
  const samples = roads.reduce((total, road) => total + road.points.length, 0);

  // Observe full-grid byte masks only during the synchronous surface pass.
  const original = Uint8Array;
  let grids = 0;
  globalThis.Uint8Array = new Proxy(original, {
    construct(target, args) {
      if (args[0] === env.heights.length) grids++;
      return Reflect.construct(target, args);
    },
  });
  try {
    prepareVillageSurfaces(settlements, planned, env, roads);
  } finally {
    globalThis.Uint8Array = original;
  }
  assert.equal(grids, withRoads ? 1 : 0, count + ' villages share a single nonempty grid');
  assert.equal(visits, samples, 'each road point is read exactly once per pass');
};

for (const count of [2, 4]) {
  verifyRoadLockPass(count, true);
  verifyRoadLockPass(count, false);
}

// Lane endpoint pad-elevation grading and wet-pad rejection.
{
  const grades = (padElevation: number, wet = false) => {
    const { village } = makeFixtureVillage('medieval_town', 0, 0);
    const entry = village.entries[0]!;
    const env = makeEnv(65, 64);
    const door = gridCellIndex(env, ...entry.doorThreshold);
    env.lockedPads[door] = 1;
    if (wet) env.waterLevel[door] = 20;
    const entries = [{ ...entry, placement: { ...entry.placement, padElevation } }];
    const { lanes } = compileVillageLanes({ ...village, entries }, env, 'village.ashfox');
    assert.deepEqual(
      lanes.find((l) => l.id === 'ns_s')!.points.map((p) => p[1]),
      [12, 12],
    );
    return lanes.find((l) => l.targetAlias === 'hall')?.points.map((p) => p[1]);
  };
  assert.deepEqual(grades(0), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  assert.deepEqual(grades(10.6), [...Array(10).fill(12), 11]);
  assert.deepEqual(grades(14), [...Array(9).fill(12), 13, 14]);
  assert.equal(grades(0, true), undefined);
}

console.log('worldpaving: ok');
