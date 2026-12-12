import unitTimings from '../tests/unitTimings.js';
import { jobBlocks } from './ciWorkflow.mjs';

class TestBudgetError extends Error {}

// Run 48983802837 saw untouched units take 2–3 times their seed on shared runners.
// Leave five minutes for checkout, toolchains, worker startup and artifact transfers.
const CONTENTION = 3;
const RESERVE_MINUTES = 5;
const TIMEOUT_MINUTES = 20;

// Run 49026276777 exhausted 19 s even on a sub-second seed. Allow a
// contended 10 s worker startup and bound any one overrun to 100 s so
// the three full shards still fit alongside delivery and the setup reserve.
export const standardDeadline = (seed) => Math.min(seed + 100_000, CONTENTION * (seed + 10_000));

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
  return Math.max(0, (unit.limit ?? ms * CONTENTION) - ms);
};

const serialReserve = (items) =>
  Math.max(
    0,
    ...items
      .filter((unit) => unit.kind === 'capture' || unit.exclusive)
      .map((unit) => coldExtra(unit, unit.cost)),
  );

// The runner dispatches longest first by raw timing. A file starts no later
// than the average work of all earlier files. Count ties as earlier, then
// subtract the work guaranteed to follow it from its possible overhang.
const poolOverhead = (items, kind, cpus) => {
  const pooled = items.filter((unit) => unit.kind === kind && !unit.exclusive);
  const byRank = new Map();
  let averageExtra = 0;
  for (const unit of pooled) {
    const rank = unit.rank ?? 0;
    const group = byRank.get(rank) ?? { longest: 0, cold: 0, sum: 0 };
    group.longest = Math.max(group.longest, unit.cost);
    const extra = coldExtra(unit, unit.cost * cpus);
    averageExtra = Math.max(averageExtra, extra / cpus);
    group.cold = Math.max(group.cold, (cpus - 1) * unit.cost + extra);
    group.sum += unit.cost;
    byRank.set(rank, group);
  }
  let later = 0;
  let tail = 0;
  let coldTail = 0;
  for (const [, group] of [...byRank].sort(([a], [b]) => a - b)) {
    tail = Math.max(tail, (cpus - 1) * group.longest - later);
    coldTail = Math.max(coldTail, group.cold - later);
    later += group.sum;
  }
  // A cold file either finishes last or delays a later start by at most
  // its extra work divided by the worker count in the average-start bound.
  return { tail, reserve: Math.max(averageExtra, coldTail - tail) };
};

export const assertTestBudget = (buckets, cpus, delivery, nightly = false) => {
  const budget = ((nightly ? 75 : TIMEOUT_MINUTES) - RESERVE_MINUTES) * 60_000;
  buckets.forEach(({ items }, index) => {
    const engine = poolOverhead(items, 'engine', cpus);
    const cli = poolOverhead(items, 'cli', cpus);
    const reserve = Math.max(engine.reserve, cli.reserve, serialReserve(items));
    const fixed = delivery[index]
      ? delivery[index].cost * (delivery[index].observed ? 1 : CONTENTION)
      : 0;
    const load = items.reduce((sum, unit) => sum + unit.cost, fixed);
    const estimate = Math.ceil(load + engine.tail + cli.tail + reserve);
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
