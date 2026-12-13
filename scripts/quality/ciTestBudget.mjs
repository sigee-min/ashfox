import packing from '../tests/packing.js';
import unitTimings from '../tests/unitTimings.js';
import { jobBlocks } from './ciWorkflow.mjs';

class TestBudgetError extends Error {}

// Successful runs 48471508711, 48988540870 and 49000032238 took at most
// 17 s through workspace setup, 11 s from there to test start, and 9 s
// after tests excluding delivery. Keep worker startup in the cold outlier.
const CONTENTION = 3;
const STANDARD_RESERVE_MINUTES = 2;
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

const poolOverhead = (items, kind, cpus, verify) => {
  const units = items.filter((unit) => unit.kind === kind && !unit.exclusive);
  const wall = packing.projectedWall(units, cpus);
  const load = units.reduce((sum, unit) => sum + unit.cost, 0);
  const delays = units
    .map((unit) => ({ unit, delay: coldExtra(unit, unit.cost * cpus) }))
    .filter((entry) => entry.delay > 0)
    .sort((a, b) => b.delay - a.delay);
  let reserve = 0;
  for (const { unit, delay } of verify ? delays : delays.slice(0, 1)) {
    reserve = Math.max(reserve, packing.projectedWall(units, cpus, unit, delay) - wall);
  }
  return { tail: wall - load, reserve };
};

// Placement replays the largest cold delay. The final guard replays each
// possible single outlier, including late starts in partially filled pools.
export const shardEstimate = (items, cpus, delivery, verify = false) => {
  const engine = poolOverhead(items, 'engine', cpus, verify);
  const cli = poolOverhead(items, 'cli', cpus, verify);
  const reserve = Math.max(engine.reserve, cli.reserve, serialReserve(items));
  const fixed = delivery ? delivery.cost * (delivery.observed ? 1 : CONTENTION) : 0;
  const load = items.reduce((sum, unit) => sum + unit.cost, fixed);
  return Math.ceil(load + engine.tail + cli.tail + reserve);
};

export const assertTestBudget = (buckets, cpus, delivery, nightly = false) => {
  const reserve = nightly ? 3 : STANDARD_RESERVE_MINUTES;
  const budget = ((nightly ? 75 : TIMEOUT_MINUTES) - reserve) * 60_000;
  buckets.forEach(({ items }, index) => {
    const estimate = shardEstimate(items, cpus, delivery[index], true);
    if (!Number.isFinite(estimate) || estimate > budget) {
      throw new TestBudgetError(
        `tests (${index + 1}) needs ${estimate} ms with ${CONTENTION}x contention on the slowest cold case, ` +
          `exceeding ${budget} ms with ${reserve} minutes reserved`,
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
