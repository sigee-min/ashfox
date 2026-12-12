import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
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
import { revisions, revisionGraphs, resolveScope, fullScope } from './ciRevisions.mjs';
import {
  CHECK_RECORDS,
  formatPlanOutput,
  matrixFor,
  planDigest,
  validatePlan,
} from './ciContract.mjs';
import { UNIT_BUDGET_MS } from './ciTimings.mjs';
const root = path.resolve(import.meta.dirname, '../..');
const require = createRequire(import.meta.url);
const products = (files, indexes) => require('./ciProducts.js').productInputs(indexes)(files);

const assign = (input, inventory, timings, trace) => {
  const { scope, indexes } = resolveScope(input, () => revisionGraphs(input, root), products);
  const run = (selection, closureIndex) =>
    planTestRun(timings, {
      ...inventory,
      flags: selection.flags,
      changedFiles: selection.fallback ? null : selection.changedFiles,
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

export const prepare = (input, timings) => {
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assertTestTimeout(workflow);
  const families = assertWorkflowGuards(workflow);
  const captureGroups = readCaptureGroups();
  const lists = discoverUnits(captureGroups);
  const inventory = {
    lists,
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
  const { scope, graph, full, fullSpread, jobs, summary } = assign(
    input,
    inventory,
    timings,
    trace,
  );
  verifyJobCoverage(lists, captureGroups, full);
  if ((scope.flags.products || scope.flags.site) && !scope.products)
    scope.products = products(null);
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
    tier: input.event === 'schedule' ? 'nightly' : 'standard',
    scope,
    trace,
    expectedJobs: CHECK_RECORDS,
    budgets: UNIT_BUDGET_MS,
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
    process.env.GITHUB_ACTIONS ? path.join(dir, 'ci-test-timings.json') : undefined,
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
