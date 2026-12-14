import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';

import * as context from '../../src/compiler/structure/weather/weatherCtx';
import { SupportTracker } from '../../src/compiler/structure/weather/support';
import { seededNoise } from '../../src/compiler/structure/weather/weatherCtx';
import { applyWeatheringRules } from '../../src/compiler/structure/weather/weathering';
import { DIR_OFFSETS6 } from '../../src/compiler/structure/gridQuery';
import {
  computeValidatedStructureVolume,
  type IntVec3,
  type WeatheringRule,
} from '../../src/project/structure/contract';

type CellFill = (x: number, y: number, z: number) => number;

const STATES = ['minecraft:air', 'minecraft:glass', 'minecraft:stone_bricks'] as const;
const AIR = 0;
const GLASS = 1;
const BRICK = 2;

const createRandom = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
};

const fillGrid = ([w, h, d]: IntVec3, fill: CellFill): Int32Array =>
  Int32Array.from({ length: w * h * d }, (_, i) =>
    fill(i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d),
  );

/** Independent flood-fill oracle: every remaining solid voxel reaches the ground layer. */
const isGroundedWithout = (
  [w, h, d]: IntVec3,
  voxels: Int32Array,
  removed: ReadonlySet<number>,
): boolean => {
  const remains = (cell: number): boolean => voxels[cell]! > 0 && !removed.has(cell);
  const reached = new Set<number>();
  for (let cell = 0; cell < w * d; cell += 1) if (remains(cell)) reached.add(cell);
  for (const cell of reached) {
    for (const [dx, dy, dz] of DIR_OFFSETS6) {
      const x = (cell % w) + dx;
      const y = Math.floor(cell / (w * d)) + dy;
      const z = (Math.floor(cell / w) % d) + dz;
      if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) continue;
      const next = (y * d + z) * w + x;
      if (remains(next)) reached.add(next);
    }
  }
  const solidCount = voxels.reduce((sum, _, cell) => sum + (remains(cell) ? 1 : 0), 0);
  return solidCount > 0 && reached.size === solidCount;
};

const randomFootprints = (volume: number, random: () => number): number[][] =>
  Array.from({ length: volume }, () => {
    const size = 1 + Math.floor(random() * 4);
    return [...new Set(Array.from({ length: size }, () => Math.floor(random() * volume)))];
  });

const testTrackerMatchesFloodFill = (): void => {
  const random = createRandom(386);
  const verdicts = { kept: 0, removed: 0 };
  for (let round = 0; round < 120; round += 1) {
    const size: IntVec3 = [2 + (round % 4), 2 + (round % 3), 2 + (round % 5)];
    const density = 0.6 + random() * 0.4;
    const voxels = fillGrid(size, (_x, y) => (y === 0 || random() < density ? BRICK : AIR));
    const footprints = randomFootprints(voxels.length, random);
    const tracker = new SupportTracker({ size, voxels }, footprints);
    footprints.forEach((footprint, step) => {
      const cells = new Set(footprint.filter((cell) => voxels[cell]! > 0 && random() < 0.8));
      const expected = isGroundedWithout(size, voxels, cells);
      assert.equal(tracker.canRemove(step, cells), expected, `round ${round} step ${step}`);
      verdicts[expected ? 'removed' : 'kept'] += 1;
      if (expected) {
        for (const cell of cells) {
          voxels[cell] = AIR;
          tracker.sync(cell);
        }
      }
      // Rubble may refill any empty cell, including one a later step removes again.
      const refill = Math.floor(random() * voxels.length);
      if (voxels[refill] === AIR && random() < 0.4) {
        voxels[refill] = BRICK;
        tracker.sync(refill);
      }
      tracker.settle(step);
    });
  }
  assert.ok(verdicts.kept > 100 && verdicts.removed > 100, JSON.stringify(verdicts));
};

const testPackedSchedule = (): void => {
  const size: IntVec3 = [3, 3, 1];
  const voxels = fillGrid(size, () => GLASS);
  const reads: string[] = [];
  // The first roll kept its pane. Support must start at the next cell and settle
  // against the same schedule, without iterating or copying a suffix.
  const steps = new Proxy([3, 4, 5], {
    get(target, key) {
      if (key !== 'length') reads.push(String(key));
      return Reflect.get(target, key);
    },
  });
  const tracker = new SupportTracker({ size, voxels }, steps, 1);
  assert.deepEqual(reads, ['1', '2']);
  for (const step of [1, 2]) {
    const cell = 3 + step;
    const safe = isGroundedWithout(size, voxels, new Set([cell]));
    assert.equal(tracker.canRemove(step, cell), safe);
    if (safe) {
      voxels[cell] = AIR;
      tracker.sync(cell);
    }
    reads.length = 0;
    tracker.settle(step);
    assert.deepEqual(reads, [String(step)]);
  }
};

const testEmptyAndFloatingGrids = (): void => {
  const size: IntVec3 = [3, 3, 1];
  const lone = fillGrid(size, (x, y) => (x === 0 && y === 0 ? BRICK : AIR));
  assert.equal(new SupportTracker({ size, voxels: lone }, [[0]]).canRemove(0, new Set([0])), false);

  const floating = fillGrid(size, (x, y) => (y === 0 || (x === 1 && y === 2) ? BRICK : AIR));
  const tracker = new SupportTracker({ size, voxels: floating }, [[0], [7]]);
  assert.equal(tracker.canRemove(0, new Set([0])), false, 'a floating voxel blocks other removals');
  tracker.settle(0);
  assert.equal(tracker.canRemove(1, new Set([7])), true, 'removing the floating voxel restores it');
};

const weather = (
  size: IntVec3,
  source: Int32Array,
  rules: readonly WeatheringRule[],
  seed: number,
  readable: (voxels: Int32Array) => Int32Array = (voxels) => voxels,
  resolveState: (key: string, at: IntVec3) => string = (key) => key,
  isEmptyWrite: (state: string) => boolean = (state) => state === STATES[AIR],
): { readonly digest: string; readonly removed: number; readonly voxels: Int32Array } => {
  const voxels = source.slice();
  const states: string[] = [...STATES];
  const typed = states.map(asState);
  const breaches: IntVec3[] = [];
  applyWeatheringRules(
    {
      seed,
      size,
      voxels: readable(voxels),
      blocks: testStructureCatalog.blocks,
      states: typed,
      rooms: new Map(),
      chimneyTops: [],
      groundY: 0,
      ownerPath: 'w.ashfox',
      resolve: (key, _owner, at) => ({ state: asState(resolveState(key, at)), assetAlias: null }),
      isEmptyWrite: (s) => isEmptyWrite(toLiteral(s)),
      put: (x, y, z, value) => {
        const state = toLiteral(value);
        const cell = (y * size[2] + z) * size[0] + x;
        if (isEmptyWrite(state)) {
          voxels[cell] = AIR;
          return;
        }
        if (!states.includes(state)) {
          states.push(state);
          typed.push(value);
        }
        voxels[cell] = states.indexOf(state);
      },
      recordBreach: (x, y, z) => breaches.push([x, y, z]),
    },
    rules,
  );
  const digest = createHash('sha256')
    .update(JSON.stringify([[...voxels], states, breaches]))
    .digest('hex')
    .slice(0, 16);
  return { digest, removed: breaches.length, voxels };
};

const SHATTER: WeatheringRule = { kind: 'shattered_glass', shard: 'minecraft:glass', rate: 1 };
const BREACH: WeatheringRule = { kind: 'wall_breach', rate: 1, maxWidth: 4, height: 3 };

const testShardSupport = (): void => {
  const size: IntVec3 = [1, 3, 1];
  const resolve = (key: string, [, y]: IntVec3): string =>
    key === 'mix' ? STATES[y === 1 ? AIR : BRICK] : key;
  for (const seed of [0, 1]) {
    const breaks = seededNoise(seed + 73, 0, 1, 0) < 0.7;
    assert.equal(breaks, seed === 0);
    for (const top of [BRICK, AIR]) {
      const source = Int32Array.of(BRICK, GLASS, top);
      const safe = isGroundedWithout(size, source, new Set([1]));
      for (const shard of [STATES[AIR], 'mix', STATES[BRICK]]) {
        const rule = { ...SHATTER, shard };
        const result = weather(size, source, [rule], seed, undefined, resolve);
        const solid = shard === STATES[BRICK];
        const removed = safe && (breaks || !solid);
        assert.equal(result.removed, Number(removed));
        assert.equal(result.voxels[1], removed ? AIR : solid ? BRICK : GLASS);
        assert.ok(isGroundedWithout(size, result.voxels, new Set()));
      }
    }
  }
};

const testShardOccupancy = (): void => {
  const shard = 'fixture:quartz_fragment';
  const size: IntVec3 = [1, 3, 1];
  for (const empty of [true, false]) {
    const isEmpty = (state: string) => state === STATES[AIR] || (empty && state === shard);
    for (const top of [BRICK, AIR]) {
      const source = Int32Array.of(BRICK, GLASS, top);
      // Seed 1 rolls a replacement. The same state can either carry the top or remove support.
      const result = weather(
        size,
        source,
        [{ ...SHATTER, shard }],
        1,
        undefined,
        undefined,
        isEmpty,
      );
      assert.equal(result.removed, Number(empty && top === AIR));
      assert.equal(result.voxels[1], empty ? (top === AIR ? AIR : GLASS) : STATES.length);
      assert.ok(isGroundedWithout(size, result.voxels, new Set()));
    }
  }
};

/** Digests recorded from the whole-grid flood fill that `SupportTracker` replaced. */
const FLOOD_FILL_DIGESTS: Readonly<Record<string, string>> = {
  'both:109': '0198eff83df950a3',
  'both:7': '26f7d38c9bd610fb',
  'breach:109': 'cea4a4d87c1a86b5',
  'breach:7': 'e2111bc0bbfe72e6',
  'shatter:109': '887bdbfe885023e9',
  'shatter:7': '5dfe53b488fecb02',
};

const testRuleOutputMatchesFloodFillDigests = (): void => {
  const size: IntVec3 = [15, 11, 13];
  const shell: CellFill = (x, y, z) => {
    if (y === 0) return BRICK;
    const inX = x >= 1 && x <= 13;
    const inZ = z >= 1 && z <= 11;
    const onWall = inX && inZ && (x === 1 || x === 13 || z === 1 || z === 11);
    if (!onWall) return AIR;
    return (x + z) % 4 < 2 && y % 5 !== 0 ? GLASS : BRICK;
  };
  const source = fillGrid(size, shell);
  const actual: Record<string, string> = {};
  const scenarios = { shatter: [SHATTER], breach: [BREACH], both: [BREACH, SHATTER] };
  for (const [name, rules] of Object.entries(scenarios)) {
    for (const seed of [7, 109]) {
      const result = weather(size, source, rules, seed);
      assert.ok(result.removed > 0, `${name}:${seed} must remove voxels`);
      actual[`${name}:${seed}`] = result.digest;
    }
  }
  assert.deepEqual(actual, FLOOD_FILL_DIGESTS);
};

/** Fails as soon as voxel reads exceed a fixed number of passes over the grid. */
const limitReads =
  (maxPasses: number) =>
  (voxels: Int32Array): Int32Array => {
    let reads = 0;
    return new Proxy(voxels, {
      get: (target, property) => {
        reads += 1;
        assert.ok(reads <= maxPasses * target.length, `more than ${maxPasses} grid passes`);
        return Reflect.get(target, property, target);
      },
    });
  };

const measureGlassSchedule = (size: IntVec3) => {
  const create = mock.fn(context.runRemovalSteps);
  const getter = mock.getter(
    require('../../src/compiler/structure/weather/weatherCtx'),
    'runRemovalSteps',
    () => create,
  );
  const track = mock.method(SupportTracker.prototype, 'canRemove');
  try {
    const result = weather(
      size,
      fillGrid(size, () => GLASS),
      [SHATTER],
      7,
      limitReads(24),
    );
    assert.equal(create.mock.callCount(), 1);
    assert.equal(new Set(track.mock.calls.map((call) => call.this)).size, 1);
    const [, steps, footprintAt] = create.mock.calls[0]!.arguments;
    const footprints = footprintAt(track.mock.calls[0]!.arguments[0]);
    const [w, h, d] = size;
    assert.equal(steps.length, w * (h - 2) * d);
    assert.ok(steps.every(Number.isInteger), 'every candidate is a packed cell');
    assert.ok(footprints === steps, 'no suffix copy between scan and support');
    assert.equal(footprints.filter(Array.isArray).length, 0, 'no singleton footprint arrays');
    return result;
  } finally {
    track.mock.restore();
    getter.mock.restore();
  }
};

const testDenseCandidatesNearVolumeLimit = (): void => {
  const size: IntVec3 = [64, 32, 64];
  assert.equal(computeValidatedStructureVolume(size), 131_072);
  const none: ReadonlySet<number> = new Set();

  const glass = measureGlassSchedule(size);
  assert.equal(glass.digest, '83c8f94051357e80', 'preserve dense glass and rubble order');
  assert.ok(glass.removed > 50_000, `expected dense glass breaks, got ${glass.removed}`);
  assert.ok(isGroundedWithout(size, glass.voxels, none));

  const slats = fillGrid(size, (x, y, z) => (y === 0 || z % 3 === 1 || x === 0 ? BRICK : AIR));
  const walls = weather(size, slats, [BREACH], 7, limitReads(24));
  assert.ok(walls.removed > 3_000, `expected dense wall breaches, got ${walls.removed}`);
  assert.ok(isGroundedWithout(size, walls.voxels, none));
};

/** Building a tracker reads every voxel once, so doing it on top of the rule scan breaks the cap. */
const testRulesWithoutConnectivityChecksSkipTracker = (): void => {
  const size: IntVec3 = [64, 32, 64];
  const seed = 7;

  const solid = fillGrid(size, () => BRICK);
  const walls = weather(size, solid, [BREACH], seed, limitReads(1));
  assert.equal(walls.removed, 0);
  assert.deepEqual(walls.voxels, solid, 'a wall without exposed anchors stays untouched');

  // Panes exist only where the roll replaces them with a shard instead of testing a removal.
  const onlyShards: CellFill = (x, y, z) =>
    x === 0 && y >= 1 && y <= size[1] - 2 && seededNoise(seed + 73, x, y, z) >= 0.7 ? GLASS : BRICK;
  const panes = fillGrid(size, onlyShards);
  const shard: WeatheringRule = { ...SHATTER, shard: 'minecraft:gray_stained_glass' };
  const shards = weather(size, panes, [shard], seed, limitReads(1));
  assert.equal(shards.removed, 0);
  assert.ok(panes.includes(GLASS) && !shards.voxels.includes(GLASS), 'every pane becomes a shard');
};

testShardSupport();
testShardOccupancy();
testTrackerMatchesFloodFill();
testPackedSchedule();
testEmptyAndFloatingGrids();
testRuleOutputMatchesFloodFillDigests();
testDenseCandidatesNearVolumeLimit();
testRulesWithoutConnectivityChecksSkipTracker();
console.log('weathering support connectivity tests ok');
