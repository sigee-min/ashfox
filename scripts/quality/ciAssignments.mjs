import {
  CI_PLAN,
  assertBalanced,
  spreadPercent,
  assertTestBudget,
  timingCost,
  shardEstimate,
  deliveryLoads,
  planWithFallback,
} from './ciTestBudget.mjs';
import { tierInventory } from './ciTiers.mjs';
import path from 'node:path';
import shared from '../shared/index.js';
import unitTimings from '../tests/unitTimings.js';
import { ALL_CI_FLAGS } from './classifyCiChanges.mjs';
import { selectTestUnits } from './ciTestClosure.mjs';
const CAPTURE_DIR = 'apps/cli/tests/integration';
/** Throws unless the shard lists cover `all` exactly once, with no unassigned or extra file. */
export const assertExactPartition = (label, all, shards) => {
  const owner = new Map();
  shards.forEach((files, index) => {
    for (const file of files) {
      if (owner.has(file)) {
        throw new Error(`${label}: ${file} runs in shards ${owner.get(file)} and ${index + 1}`);
      }
      owner.set(file, index + 1);
    }
  });
  const expected = new Set(all);
  const unassigned = all.filter((file) => !owner.has(file));
  const extra = [...owner.keys()].filter((file) => !expected.has(file));
  if (unassigned.length || extra.length || expected.size !== all.length) {
    throw new Error(
      `${label}: shard partition mismatch; unassigned=[${unassigned.join(', ')}] ` +
        `extra=[${extra.join(', ')}] duplicates in full list=${all.length - expected.size}`,
    );
  }
  return all.length;
};

/**
 * Every unit is weighted by its estimate plus median absolute deviation. Pooled
 * engine-core and CLI core files occupy one of `runnerCpus` workers, so they cost ms/cpus;
 * a capture group runs alone and fans its render out across every core, so it costs its ms.
 * A unit without a measured timing fails the plan: seed it from a measured run instead.
 */
export const buildTestUnits = (lists, manifest, captureGroups, poolSubjects, plan = CI_PLAN) => {
  const missing = [];
  const measured = (suite, key, divisor = 1) => {
    const ms = manifest.suites[suite]?.[key];
    if (typeof ms !== 'number') missing.push(`${suite}:${key}`);
    return timingCost(ms ?? 0, manifest.history?.[suite]?.[key], divisor);
  };
  const units = [
    ...lists.engine.map((file) => ({
      kind: 'engine',
      id: file,
      ...measured('engine-core', file, plan.runnerCpus),
      exclusive: false,
    })),
    ...lists.cli.map((file) => ({
      kind: 'cli',
      id: file,
      ...measured('cli', file, poolSubjects.has(path.basename(file)) ? 1 : plan.runnerCpus),
      exclusive: poolSubjects.has(path.basename(file)),
    })),
    ...Object.entries(captureGroups).map(([group, file]) => ({
      kind: 'capture',
      id: group,
      ...measured('cli', `${CAPTURE_DIR}/${file}#${group}`),
      exclusive: false,
    })),
  ];
  if (missing.length) {
    throw new Error(
      `${unitTimings.TIMING_MANIFEST}: no measured timing for [${missing.join(', ')}]; ` +
        'seed each unit from a measured run (`ciTimings.mjs merge <timings-dir>`) before planning',
    );
  }
  return units;
};

const TRACK_OF_KIND = Object.freeze({ engine: 'engine', cli: 'cli', capture: 'cli' });

const unitKey = (unit) => `${unit.kind}:${unit.id}`;

const assertKnownVolatile = (units, volatileUnits) => {
  const known = new Set(units.map(unitKey));
  const unknown = [...volatileUnits].filter((key) => !known.has(key));
  if (unknown.length)
    throw new Error(`${unitTimings.TIMING_MANIFEST}: unknown units [${unknown.join(', ')}]`);
};

// A volatile round spreads outliers across distinct runners. Pool subjects own
// sequential phases, so any number can share a runner without oversubscription.
const place = (buckets, { unit, weight }, cpus) => {
  // A timing-only replay has no execution limits. In a revision-bound
  // plan, compare the actual wall estimates after adding the candidate.
  const projected = (bucket) =>
    cpus === undefined || unit.limit === undefined
      ? bucket.load + weight
      : shardEstimate([...bucket.items, unit], cpus, bucket.delivery);
  const target = buckets.reduce((a, b) => (projected(a) <= projected(b) ? a : b));
  target.load += weight;
  target.items.push(unit);
  return target;
};

const packConstrained = (units, volatileUnits, total, loads, plan) => {
  if (!Number.isInteger(total) || total < 1) throw new Error('Expected at least one test shard.');
  const buckets = Array.from({ length: total }, (_, i) => ({
    load: loads[i]?.cost ?? 0,
    delivery: loads[i],
    items: [],
  }));
  // Nightly uses one flat 900 s deadline for every file. Balance actual
  // loads there and still replay every cold outlier in assertTestBudget.
  const cpus = plan.nightly ? undefined : plan.runnerCpus;
  const ordered = units
    .map((unit) => ({
      unit,
      weight: Math.max(1, unit.cost),
    }))
    .sort((a, b) => b.weight - a.weight || shared.compareText(unitKey(a.unit), unitKey(b.unit)));
  const flagged = ordered.filter(({ unit }) => volatileUnits.has(unitKey(unit)));
  let available = new Set(buckets);
  for (const entry of flagged) {
    if (!available.size) available = new Set(buckets);
    available.delete(place([...available], entry, cpus));
  }
  for (const entry of ordered) {
    if (!volatileUnits.has(unitKey(entry.unit))) place(buckets, entry, cpus);
  }
  return buckets;
};

/** Round-robin the volatile units first, then LPT-pack the affected tracks. */
export const packTestJobs = (units, flags, volatileUnits, plan = CI_PLAN, affected = units) => {
  assertKnownVolatile(units, volatileUnits);
  const selected = affected.filter((unit) => flags[TRACK_OF_KIND[unit.kind]]);
  let loads = deliveryLoads(flags, plan);
  // Keep a small affected run on one VM. Use serial file weights as a
  // conservative bound even if a pool has only one item or one free worker.
  const delivery = loads.filter(Boolean).reduce((ms, unit) => ms + unit.cost, 0);
  const compact =
    plan.compact &&
    selected.reduce(
      (ms, unit) =>
        ms + unit.cost * (unit.kind === 'capture' || unit.exclusive ? 1 : plan.runnerCpus),
      delivery,
    ) <= 90000;
  if (compact) loads = [{ cost: delivery, observed: false }];
  let buckets = packConstrained(selected, volatileUnits, compact ? 1 : plan.testJobs, loads, plan);
  // Cold reserves can dominate a small standard tier. Retry raw LPT only
  // for a skewed full plan. Both placements face the same deadline checks.
  if (
    selected.length === units.length &&
    !compact &&
    !plan.nightly &&
    spreadPercent(buckets.map((bucket) => bucket.load)) > plan.maxSpreadPercent
  ) {
    buckets = packConstrained(selected, volatileUnits, plan.testJobs, loads, {
      ...plan,
      runnerCpus: undefined,
    });
  }
  while (buckets.length < plan.testJobs) buckets.push({ load: 0, items: [] });
  assertTestBudget(buckets, plan.runnerCpus, loads, plan.nightly);
  return buckets.map(({ load, items }, index) => {
    const job = { load: Math.round(load), engine: [], cli: [], capture: [] };
    if (compact && index === 0) job.compact = true;
    for (const unit of items) job[unit.kind].push(unit.id);
    for (const kind of ['engine', 'cli', 'capture']) job[kind].sort();
    return job;
  });
};

const verifySelection = (affected, eligibleFlags, jobs, selection) => {
  for (const kind of Object.keys(TRACK_OF_KIND)) {
    const expected = affected
      .filter((unit) => unit.kind === kind && eligibleFlags[TRACK_OF_KIND[kind]])
      .map((unit) => unit.id);
    assertExactPartition(
      kind,
      expected,
      jobs.map((job) => job[kind]),
    );
    selection.selectedByKind[kind] = expected.length;
  }
};
export const planAffectedJobs = (
  units,
  flags,
  volatileUnits,
  changedFiles,
  captureGroups,
  closureIndex,
  plan = CI_PLAN,
  traceEngine = false,
) => {
  const selection = plan.project
    ? plan.project(selectTestUnits(plan.discovery, changedFiles, captureGroups, closureIndex))
    : selectTestUnits(units, changedFiles, captureGroups, closureIndex);
  const eligibleFlags =
    changedFiles === null
      ? ALL_CI_FLAGS
      : {
          ...flags,
          engine: traceEngine || flags.engine,
          docs: flags.docs,
        };
  // Trace every engine unit once without widening CLI or capture selection.
  const affected = traceEngine
    ? [
        ...units.filter((unit) => unit.kind === 'engine'),
        ...selection.selectedUnits.filter((unit) => unit.kind !== 'engine'),
      ]
    : selection.selectedUnits;
  // A resolved consumer across owners takes precedence over a coarse track hint.
  if (changedFiles !== null && closureIndex) {
    for (const unit of affected) eligibleFlags[TRACK_OF_KIND[unit.kind]] = true;
  }
  const jobs = packTestJobs(
    units,
    eligibleFlags,
    volatileUnits,
    { ...plan, compact: changedFiles !== null && !traceEngine },
    affected,
  );
  verifySelection(affected, eligibleFlags, jobs, selection);
  const { selectedUnits: _selectedUnits, ...summary } = selection;
  const selected = new Set(
    affected.filter((unit) => eligibleFlags[TRACK_OF_KIND[unit.kind]]).map(unitKey),
  );
  summary.excluded = units
    .map(unitKey)
    .filter((key) => !selected.has(key))
    .sort();
  summary.included = [...selected].sort();
  summary.reasons = Object.fromEntries(
    summary.included.map((key) => [key, summary.reasons[key] ?? 'runtime trace']),
  );
  return { jobs, summary };
};

export const planTestRun = (
  timings,
  {
    lists,
    captureGroups,
    subjects,
    volatileUnits,
    flags,
    changedFiles,
    traceEngine,
    closureIndex,
    tier,
    budgets,
  },
  warn,
) =>
  planWithFallback(
    timings,
    (manifest, planConfig) => {
      const discovery = buildTestUnits(lists, manifest, captureGroups, subjects);
      const nightly = tier === 'nightly';
      const {
        selected: units,
        project,
        nightlyOnly,
      } = tierInventory(discovery, nightly, tier ? undefined : {});
      assertKnownVolatile(discovery, volatileUnits);
      const active = new Set(units.map(unitKey).filter((key) => volatileUnits.has(key)));
      if (budgets)
        for (const unit of units)
          unit.limit = budgets.cases[unit.kind === 'capture' ? '#' + unit.id : unit.id];
      const config = { ...planConfig, nightly, project, discovery };

      const full = packTestJobs(units, ALL_CI_FLAGS, active, config);
      const fullSpread = assertBalanced(full);
      const affected = planAffectedJobs(
        units,
        flags,
        active,
        changedFiles,
        captureGroups,
        closureIndex,
        config,
        traceEngine,
      );
      return { full, fullSpread, nightlyOnly, cold: manifest !== timings, ...affected };
    },
    warn,
  );
