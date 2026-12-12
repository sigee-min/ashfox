import unitTimings from '../tests/unitTimings.js';
import { jobBlocks } from './ciWorkflow.mjs';

class TestBudgetError extends Error {}

// Run 48983802837 saw untouched units take 2–3 times their seed on shared runners.
// Leave five minutes for checkout, toolchains, worker startup and artifact transfers.
const CONTENTION = 3;
const RESERVE_MINUTES = 5;
const TIMEOUT_MINUTES = 20;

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

const wallCost = ({ cost, observed }) => cost * (observed ? 1 : CONTENTION);

// A work-conserving pool can run past its average by at most (CPUs - 1) / CPUs
// of its longest file. Pooled costs already divide by CPUs. Engine and CLI run
// sequentially, so add both tails. Delivery, capture and isolated CLI files
// already contribute their entire duration to load.
const poolTail = (items, kind, cpus) => {
  const pooled = items.filter((unit) => unit.kind === kind && !unit.exclusive);
  return (cpus - 1) * Math.max(0, ...pooled.map(wallCost));
};

export const assertTestBudget = (buckets, cpus, delivery, nightly = false) => {
  const budget = ((nightly ? 75 : TIMEOUT_MINUTES) - RESERVE_MINUTES) * 60_000;
  buckets.forEach(({ items }, index) => {
    const tail = poolTail(items, 'engine', cpus) + poolTail(items, 'cli', cpus);
    const fixed = delivery[index] ? wallCost(delivery[index]) : 0;
    const load = items.reduce((sum, unit) => sum + wallCost(unit), fixed);
    const estimate = Math.ceil(load + tail);
    if (!Number.isFinite(estimate) || estimate > budget) {
      throw new TestBudgetError(
        `tests (${index + 1}) needs ${estimate} ms with ${CONTENTION}x contention on seeds, ` +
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
