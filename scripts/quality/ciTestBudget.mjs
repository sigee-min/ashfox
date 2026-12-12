import { jobBlocks } from './ciWorkflow.mjs';

// Run 48983802837 saw untouched units take 2–3 times their seed on shared runners.
// Leave eight minutes for checkout, toolchains, worker startup and artifact transfers.
const CONTENTION = 3;
const RESERVE_MINUTES = 8;
const TIMEOUT_MINUTES = 75;

export const assertTestTimeout = (workflow) => {
  const tests = jobBlocks(workflow).find(({ id }) => id === 'tests');
  const minutes = /^ {4}timeout-minutes: (\d+)$/m.exec(tests?.text)?.[1];
  if (Number(minutes) !== TIMEOUT_MINUTES) {
    throw new Error(`Expected tests timeout-minutes: ${TIMEOUT_MINUTES}`);
  }
};

// A work-conserving pool can run past its average by at most (CPUs - 1) / CPUs
// of its longest file. Pooled costs already divide by CPUs. Engine and CLI run
// sequentially, so add both tails. Delivery, capture and isolated CLI files
// already contribute their entire duration to load.
const poolTail = (items, kind, cpus) => {
  const pooled = items.filter((unit) => unit.kind === kind && !unit.exclusive);
  return (cpus - 1) * Math.max(0, ...pooled.map((unit) => unit.cost));
};

export const assertTestBudget = (buckets, cpus) => {
  const budget = (TIMEOUT_MINUTES - RESERVE_MINUTES) * 60_000;
  buckets.forEach(({ items, load }, index) => {
    const tail = poolTail(items, 'engine', cpus) + poolTail(items, 'cli', cpus);
    const estimate = Math.ceil(CONTENTION * (load + tail));
    if (!Number.isFinite(estimate) || estimate > budget) {
      throw new Error(
        `tests (${index + 1}) needs ${estimate} ms at ${CONTENTION}x contention, ` +
          `exceeding ${budget} ms with ${RESERVE_MINUTES} minutes reserved`,
      );
    }
  });
};
