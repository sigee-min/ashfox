import packing from '../tests/packing.js';
import unitTimings from '../tests/unitTimings.js';
import { jobBlocks } from './ciWorkflow.mjs';

class TestBudgetError extends Error {}

// Allow three minutes for checkout, toolchains and transfers. Worker startup
// is included in the cold outlier below, alongside runner contention.
const CONTENTION = 3;
const RESERVE_MINUTES = 3;
const TIMEOUT_MINUTES = 20;

// Run 49031202366 exhausted 31 s on a 371 ms seed and 168 s on a 68 s
// seed. Keep the startup allowance independent of proportional headroom.
const STARTUP_MS = 60_000;
export const standardDeadline = (seed) => Math.ceil(seed * CONTENTION + STARTUP_MS);

export const assertTestTimeout = (workflow) => {
  for (const tests of jobBlocks(workflow).filter(({ id }) => id.startsWith('tests'))) {
    const minutes = /^ {4}timeout-minutes: (\d+)$/m.exec(tests?.text)?.[1];
    if (Number(minutes) !== TIMEOUT_MINUTES) {
      throw new Error(`Expected tests timeout-minutes: ${TIMEOUT_MINUTES}`);
    }
  }
};

// A main observation already includes runner contention. Keep raw costs for LPT.
export const timingCost = (ms, history, divisor = 1) => ({
  rank: ms,
  cost: (ms + (history?.mad ?? 0)) / divisor,
  observed: history?.count > 0,
});

// The matrix and LPT planner use this same ordered assignment.
export const DELIVERY_TRACKS = Object.freeze(['site', 'docs']);
export const deliveryLoads = (flags, plan) => {
  const timings = plan.delivery ?? unitTimings.readTimingManifest().suites.delivery;
  return DELIVERY_TRACKS.map((track) => {
    if (!flags[track]) return null;
    const key = `.github/actions/ci-delivery/action.yml#${track}`;
    const ms = timings?.[key];
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Missing delivery timing for ${track}`);
    return timingCost(ms, plan.deliveryHistory?.[key]);
  });
};

// Seeds are measured under parallel load. Model a single cold outlier per
// runner up to its planned deadline. Simultaneously multiplying
// every elapsed measurement double counts load already present in the profile.
const coldExtra = (unit, ms) => {
  if (unit.observed) return 0;
  return Math.max(0, (unit.limit ?? standardDeadline(ms)) - ms);
};

const serialReserve = (items) =>
  Math.max(
    0,
    ...items
      .filter((unit) => unit.kind === 'capture' || unit.exclusive)
      .map((unit) => coldExtra(unit, unit.cost)),
  );

// Bound completion by average earlier work plus the file itself. Before a
// heavy start all heavy slots are occupied. Before a light start every worker
// is busy, and all heavy work can conservatively count as earlier.
const laneBound = (units, slots, cpus, earlier = 0, earlierExtra = 0) => {
  const byRank = new Map();
  let extra = earlierExtra;
  for (const unit of units) {
    const rank = unit.rank ?? 0;
    const group = byRank.get(rank) ?? { longest: 0, cold: 0, sum: 0 };
    const ms = unit.cost * cpus;
    const delay = coldExtra(unit, ms);
    extra = Math.max(extra, delay);
    const overhang = (ms * (slots - 1)) / slots;
    group.longest = Math.max(group.longest, overhang);
    group.cold = Math.max(group.cold, overhang + delay);
    group.sum += ms;
    byRank.set(rank, group);
  }
  let wall = 0;
  let cold = 0;
  let sum = earlier;
  for (const [, group] of [...byRank].sort(([a], [b]) => b - a)) {
    sum += group.sum;
    wall = Math.max(wall, sum / slots + group.longest);
    cold = Math.max(cold, sum / slots + group.cold);
  }
  return { wall, cold: Math.max(cold, wall + extra / slots), sum, extra };
};

const poolOverhead = (items, kind, cpus) => {
  const heavy = [];
  const light = [];
  for (const unit of items) {
    if (unit.kind !== kind || unit.exclusive) continue;
    (packing.isHeavy(unit.id, unit.rank ?? 0) ? heavy : light).push(unit);
  }
  const capped = laneBound(heavy, packing.heavySlots(cpus), cpus);
  const shared = laneBound(light, cpus, cpus, capped.sum, capped.extra);
  const wall = Math.max(capped.wall, shared.wall);
  return {
    tail: wall - shared.sum / cpus,
    reserve: Math.max(capped.cold, shared.cold) - wall,
  };
};

// Placement and the final guard must use the same worker tail, delivery
// estimate and single cold deadline, including for partially filled pools.
export const shardEstimate = (items, cpus, delivery) => {
  const engine = poolOverhead(items, 'engine', cpus);
  const cli = poolOverhead(items, 'cli', cpus);
  const reserve = Math.max(engine.reserve, cli.reserve, serialReserve(items));
  const fixed = delivery ? delivery.cost * (delivery.observed ? 1 : CONTENTION) : 0;
  const load = items.reduce((sum, unit) => sum + unit.cost, fixed);
  return Math.ceil(load + engine.tail + cli.tail + reserve);
};

export const assertTestBudget = (buckets, cpus, delivery, nightly = false) => {
  const budget = ((nightly ? 75 : TIMEOUT_MINUTES) - RESERVE_MINUTES) * 60_000;
  buckets.forEach(({ items }, index) => {
    const estimate = shardEstimate(items, cpus, delivery[index]);
    if (!Number.isFinite(estimate) || estimate > budget) {
      throw new TestBudgetError(
        `tests (${index + 1}) needs ${estimate} ms with ${CONTENTION}x contention on the slowest cold case, ` +
          `exceeding ${budget} ms with ${RESERVE_MINUTES} minutes reserved`,
      );
    }
  });
};

// The workflow matrix and the timing profile must match this plan.
export const CI_PLAN = Object.freeze({
  testJobs: 3,
  runnerCpus: 4,
  maxSpreadPercent: 15,
});

export const spreadPercent = (loads) => {
  const max = Math.max(...loads);
  return max > 0 ? ((max - Math.min(...loads)) / max) * 100 : 0;
};

/** The full plan (every track affected) must balance; a partial diff only reports. */
export const assertBalanced = (jobs, plan = CI_PLAN) => {
  const spread = spreadPercent(jobs.map((job) => job.load));
  if (spread > plan.maxSpreadPercent) {
    throw new TestBudgetError(
      `LPT spread ${spread.toFixed(1)}% exceeds ${plan.maxSpreadPercent}% over loads ` +
        `[${jobs.map((job) => job.load).join(', ')}] ms`,
    );
  }
  return spread;
};

export const planWithFallback = (manifest, plan, warn = console.warn) => {
  const attempt = (source) =>
    plan(source, {
      ...CI_PLAN,
      delivery: source.suites.delivery ?? {},
      deliveryHistory: source.history?.delivery,
    });
  try {
    return attempt(manifest);
  } catch (error) {
    if (!(error instanceof TestBudgetError) || !Object.keys(manifest.history ?? {}).length)
      throw error;
    warn(
      `::warning::Ignoring timing overlay for planning: ${error.message}. Retrying with tracked seeds.`,
    );
    return attempt(unitTimings.readTimingManifest());
  }
};
