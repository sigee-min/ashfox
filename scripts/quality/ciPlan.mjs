import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tierOf } from './ciTiers.mjs';
import { typeProjects } from './ciProjects.mjs';
import { assertWorkflowGuards, assertCheckRecords } from './ciWorkflow.mjs';
import { assertTestTimeout } from './ciTestBudget.mjs';
import { planTestRun } from './ciAssignments.mjs';
import {
  discoverUnits,
  verifyJobCoverage,
  readCaptureGroups,
  readPoolSubjects,
  readVolatileUnits,
} from './ciInventory.mjs';
import unitTimings from '../tests/unitTimings.js';

import { createRequire } from 'node:module';
import {
  productEdits,
  revisions,
  revisionGraphs,
  resolveScope,
  fullScope,
} from './ciRevisions.mjs';
import {
  CHECK_RECORDS,
  formatPlanOutput,
  matrixFor,
  planDigest,
  validatePlan,
} from './ciContract.mjs';
import { executionBudgets } from './ciTimings.mjs';
const root = path.resolve(import.meta.dirname, '../..');
const require = createRequire(import.meta.url);
const products = (files, indexes) => require('./ciProducts.js').productInputs(indexes)(files);

const assign = (input, inventory, timings, trace) => {
  const { scope, indexes } = resolveScope(input, () => revisionGraphs(input, root), products);
  const run = (selection, closureIndex) =>
    planTestRun(timings, {
      ...inventory,
      flags: selection.flags,
      changedFiles: selection.fallback
        ? null
        : closureIndex
          ? [
              ...new Set([...selection.changedFiles, ...(selection.products?.fixtures ?? [])]),
            ].sort()
          : [],
      traceEngine: trace,
      closureIndex,
    });
  try {
    return { scope, graph: indexes?.[0].graphIndex, ...run(scope, indexes) };
  } catch (error) {
    if (scope.fallback) throw error;
    const fallback = fullScope(input, error.message);
    return { scope: fallback, ...run(fallback) };
  }
};

const discover = (input) => {
  const captureGroups = readCaptureGroups();
  const lists = discoverUnits(captureGroups);
  const inventory = {
    lists,
    tier: tierOf(input.event),
    budgets: executionBudgets(tierOf(input.event)),
    captureGroups,
    subjects: readPoolSubjects(),
    volatileUnits: readVolatileUnits(),
  };
  const trace =
    input.event === 'pull_request' &&
    Boolean(
      input.changedFiles?.some((file) =>
        /^(?:scripts\/quality\/(?:ci|module|runtimetrace)|\.github\/workflows\/ci\.yml)/.test(file),
      ),
    );
  return { inventory, trace };
};
export const prepare = (input, timings) => {
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assertTestTimeout(workflow);
  const families = assertWorkflowGuards(workflow);
  const { inventory, trace } = discover(input);
  const { lists, captureGroups } = inventory;
  const { scope, graph, full, fullSpread, jobs, summary, cold, nightlyOnly } = assign(
    input,
    inventory,
    timings,
    trace,
  );
  verifyJobCoverage(lists, captureGroups, full, inventory.tier, jobs);
  if (scope.flags.products && !scope.products) scope.products = products(null);
  if (scope.flags.products && inventory.tier === 'standard') {
    const { files, previous } = productEdits(input, scope.fallback, root);
    scope.products = require('./ciProducts.js').standardProducts(
      scope.products,
      files,
      undefined,
      previous,
    );
  }
  const matrix = matrixFor(jobs, scope.flags);
  assertCheckRecords(workflow, matrix);
  const cacheInputs = Object.fromEntries(
    Object.entries(families).map(([key, re]) => [key, re.source]),
  );
  const plan = {
    version: 2,
    projects:
      scope.staticTasks === 'all'
        ? typeProjects()
        : scope.staticTasks.includes('tsc:build')
          ? typeProjects(scope.changedFiles, graph)
          : [],
    head: input.head,
    base: input.base,
    event: input.event,
    tier: inventory.tier,
    cold,
    nightlyOnly,
    scope,
    trace,
    expectedJobs: CHECK_RECORDS,
    budgets: inventory.budgets,
    cacheInputs,
    spread: Number(fullSpread.toFixed(2)),
    selection: summary,
    jobs,
    matrix,
  };
  return validatePlan(plan, { ...input, digest: planDigest(plan) });
};

const main = () => {
  const input = revisions(process.env, root);
  const dir = path.join(root, process.env.GITHUB_ACTIONS ? 'ci-plan' : '.cache/ci-plan');
  const timings = unitTimings.readTimingManifest(
    process.env.GITHUB_ACTIONS && tierOf(input.event) === 'standard'
      ? path.join(dir, 'ci-test-timings.json')
      : undefined,
  );
  const plan = prepare(input, timings);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'test-plan.json'), JSON.stringify(plan, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, formatPlanOutput(plan));
  console.log(
    JSON.stringify({
      reason: plan.scope.fallback ?? plan.scope.reason,
      selected: plan.selection.selectedByKind,
      loads: plan.jobs.map((job) => job.load),
      matrix: plan.matrix,
    }),
  );
};
if (import.meta.main) main();
