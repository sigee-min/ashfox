import { discoveredIds } from './ciInventory.mjs';
import { ALL_CI_FLAGS } from './classifyCiChanges.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { CI_PLAN, DELIVERY_TRACKS } from './ciTestBudget.mjs';
import tiers from '../config/ci-tiers.json' with { type: 'json' };
import { isStandard, requirements, tierOf } from './ciTiers.mjs';
import { executionBudgets } from './ciTimings.mjs';

export const CHECK_RECORDS = [
  'prepare',
  'products',
  ...Array.from({ length: CI_PLAN.testJobs }, (_, i) => 'tests (' + (i + 1) + ')'),
  'quality',
];
const kinds = ['engine', 'cli', 'capture'];

export const matrixFor = (jobs, flags) => ({
  include: jobs.map((job, i) => {
    const tests = kinds.some((kind) => job[kind].length > 0);
    const site = Boolean(flags.site) && DELIVERY_TRACKS[i] === 'site';
    const docs = Boolean(flags.docs) && (jobs[0].compact ? i === 0 : DELIVERY_TRACKS[i] === 'docs');
    return {
      shard: i + 1,
      tests,
      engine: job.engine.length > 0,
      site,
      docs,
      run: tests || site || docs,
      ...requirements(job),
    };
  }),
});

export const planDigest = (plan) => createHash('sha256').update(JSON.stringify(plan)).digest('hex');

const validProjects = ({ projects, scope }) => {
  if (!Array.isArray(projects)) return false;
  if (scope.staticTasks === 'all' && !projects.length) return false;
  if (projects.length && !projects.some((project) => project.selected)) return false;
  return validReferences(projects);
};

const validReferences = (projects) => {
  const seen = new Set();
  for (const { id, key, config } of projects) {
    if (!/^[\w.-]+-(?:src|tests|fixtures)$/.test(id) || seen.has(id)) return false;
    if (!key.startsWith('types-' + id + '-') || !/^[0-9a-f]{64}$/.test(key.slice(id.length + 7)))
      return false;
    if (
      !config.compilerOptions.composite ||
      config.compilerOptions.tsBuildInfoFile !== '../' + id + '/build.tsbuildinfo'
    )
      return false;
    if (config.references.some((ref) => !seen.has(ref.path.slice(2, -5)))) return false;
    seen.add(id);
  }
  return true;
};

const unitKey = (id) =>
  id.startsWith('#')
    ? 'capture:' + id.slice(1)
    : (id.startsWith('apps/') ? 'cli:' : 'engine:') + id;
const validInventory = (plan) => {
  const nightly = Object.keys(tiers.nightly).map(unitKey).sort();
  const expected = discoveredIds().filter(isStandard).map(unitKey);
  if (plan.tier === 'nightly') expected.push(...nightly);
  const actual = [...plan.selection.included, ...plan.selection.excluded].sort();
  return (
    isDeepStrictEqual(Object.keys(plan.selection.reasons ?? {}).sort(), plan.selection.included) &&
    Object.values(plan.selection.reasons ?? {}).every(
      (reason) => typeof reason === 'string' && reason.length,
    ) &&
    isDeepStrictEqual(nightly, plan.nightlyOnly) &&
    isDeepStrictEqual(actual, expected.sort()) &&
    (!plan.scope.fallback || plan.selection.excluded.length === 0) &&
    plan.jobs.every((job) => Number.isSafeInteger(job.load) && job.load >= 0)
  );
};

const validCaches = ({ cacheInputs, scope }) => {
  if (
    !cacheInputs ||
    !Object.keys(cacheInputs).length ||
    !Object.values(cacheInputs).every((value) => typeof value === 'string' && value.length)
  )
    return false;
  if (!isDeepStrictEqual(Object.keys(scope.flags).sort(), Object.keys(ALL_CI_FLAGS).sort()))
    return false;
  if (Object.values(scope.flags).some((flag) => typeof flag !== 'boolean')) return false;
  if (!scope.flags.products) return !scope.products?.domains?.length;
  const products = scope.products;
  return (
    products?.domains?.length > 0 &&
    products.domains.every(
      (domain) => domain === 'std' || /^[a-f0-9]{64}$/.test(products.keys?.[domain]),
    )
  );
};

const validScope = ({ scope, trace, event }) => {
  if (typeof trace !== 'boolean' || (trace && event !== 'pull_request')) return false;
  if (!['push', 'pull_request', 'schedule', 'workflow_dispatch'].includes(event)) return false;
  if (scope.fallback)
    return scope.staticTasks === 'all' && Object.values(scope.flags).every(Boolean);
  return (
    event === 'pull_request' &&
    Array.isArray(scope.changedFiles) &&
    Array.isArray(scope.staticTasks) &&
    scope.staticTasks.includes('commit')
  );
};

export const validatePlan = (plan, { head, base, digest, event }) => {
  if (event && event !== plan.event) throw new Error('Invalid CI event');
  if (plan.version !== 2 || !head || plan.head !== head || plan.base !== base)
    throw new Error('Stale CI execution plan');
  if (!digest || planDigest(plan) !== digest) throw new Error('CI execution plan digest mismatch');
  if (
    !validScope(plan) ||
    !validProjects(plan) ||
    !validInventory(plan) ||
    !validCaches(plan) ||
    !isDeepStrictEqual(plan.expectedJobs, CHECK_RECORDS) ||
    plan.jobs.length !== CI_PLAN.testJobs ||
    !isDeepStrictEqual(plan.matrix, matrixFor(plan.jobs, plan.scope.flags)) ||
    plan.tier !== tierOf(plan.event) ||
    !isDeepStrictEqual(plan.budgets, executionBudgets(plan.tier))
  )
    throw new Error('Invalid CI execution plan');
  const assigned = plan.jobs
    .flatMap((job) => kinds.flatMap((kind) => job[kind].map((id) => kind + ':' + id)))
    .sort();
  if (
    !isDeepStrictEqual(assigned, plan.selection.included) ||
    new Set(assigned).size !== assigned.length
  )
    throw new Error('Inconsistent planned unit coverage');
  return plan;
};

export const readPlan = (file, env = process.env) =>
  validatePlan(JSON.parse(readFileSync(file, 'utf8')), {
    event: env.GITHUB_EVENT_NAME,
    head: env.ASHFOX_CI_HEAD_SHA,
    base: env.ASHFOX_CI_BASE_SHA || '',
    digest: env.ASHFOX_CI_PLAN_DIGEST,
  });

export const formatPlanOutput = (plan) => {
  const { scope, matrix } = plan;
  const staticCli =
    scope.staticTasks === 'all' ||
    scope.staticTasks.some((task) => ['release:validate', 'release:sound'].includes(task));
  const outputs = {
    matrix,
    test_count: plan.jobs.length,
    products: scope.flags.products,
    quality_skippable: [
      ...matrix.include.filter((row) => !row.run).map((row) => 'tests' + row.shard),
    ],
    runtime_trace: plan.trace,
    plan_digest: planDigest(plan),
    static_cli: staticCli,
    build_cli: staticCli || matrix.include.some((row) => row.cli),
    cache_families: plan.cacheInputs,
  };
  return Object.entries(outputs)
    .map(
      ([key, value]) =>
        key + '=' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n',
    )
    .join('');
};
