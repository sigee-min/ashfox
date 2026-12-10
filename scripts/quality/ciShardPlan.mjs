import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import discovery from '../tests/discovery.js';
import unitTimings from '../tests/unitTimings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_PATH = '.github/workflows/ci.yml';
const VERDICT_WORKFLOW_PATH = '.github/workflows/review-verdict-label.yml';

/**
 * Single source of the PR CI shape (#516 amendment): four plain `tests (k)` jobs, each on a
 * 4-vCPU runner, and a hard cap of 12 expanded jobs per workflow run. Test units are packed
 * into the four jobs by LPT over the measured timing manifest; the packed spread must stay
 * within `maxSpreadPercent`.
 */
export const CI_PLAN = Object.freeze({
  testJobs: 4,
  runnerCpus: 4,
  jobCap: 12,
  maxSpreadPercent: 15,
});

const CAPTURE_GROUPS_PATH = 'apps/cli/tests/integration/captureGroups.json';
const CAPTURE_DIR = 'apps/cli/tests/integration';
const CLI_RUNNER_PATH = 'apps/cli/run.js';

/** Quality jobs a required gate may accept as `skipped`, keyed by the track that skips them. */
const QUALITY_TRACK_JOBS = Object.freeze({ products: ['products'], site: ['site'] });

/** `{ group: file }` from the capture group map; each group runs one capture file. */
export const readCaptureGroups = (root = ROOT) =>
  JSON.parse(readFileSync(path.join(root, CAPTURE_GROUPS_PATH), 'utf8'));

/** CLI files whose subject is the parallel asset-build pool; at most one per job. */
export const readPoolSubjects = (root = ROOT) => {
  const source = readFileSync(path.join(root, CLI_RUNNER_PATH), 'utf8');
  const match = /POOL_SUBJECT_TESTS = new Set\(\[([^\]]+)\]\)/.exec(source);
  if (!match) throw new Error(`${CLI_RUNNER_PATH} must declare POOL_SUBJECT_TESTS`);
  return new Set([...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]));
};

/** Job ids the `quality` gate may accept as skipped for these flags. */
export const qualitySkippableJobs = (flags) =>
  Object.entries(QUALITY_TRACK_JOBS).flatMap(([track, jobs]) => (flags[track] ? [] : jobs));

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
 * Every unit the four test jobs share, weighted by its measured cost on one job: pooled
 * engine-core and CLI core files occupy one of `runnerCpus` workers, so they cost ms/cpus;
 * a capture group runs alone and fans its render out across every core, so it costs its ms.
 * A unit without a measured timing fails the plan: seed it from a measured run instead.
 */
export const buildTestUnits = (lists, manifest, captureGroups, poolSubjects, plan = CI_PLAN) => {
  const missing = [];
  const measured = (suite, key) => {
    const ms = manifest.suites[suite]?.[key];
    if (typeof ms !== 'number') missing.push(`${suite}:${key}`);
    return ms ?? 0;
  };
  const units = [
    ...lists.engine.map((file) => ({
      kind: 'engine',
      id: file,
      cost: measured('engine-core', file) / plan.runnerCpus,
      exclusive: false,
    })),
    ...lists.cli.map((file) => ({
      kind: 'cli',
      id: file,
      cost: measured('cli', file) / plan.runnerCpus,
      exclusive: poolSubjects.has(path.basename(file)),
    })),
    ...Object.entries(captureGroups).map(([group, file]) => ({
      kind: 'capture',
      id: group,
      cost: measured('cli', `${CAPTURE_DIR}/${file}#${group}`),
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

export const spreadPercent = (loads) => {
  const max = Math.max(...loads);
  return max > 0 ? ((max - Math.min(...loads)) / max) * 100 : 0;
};

const TRACK_OF_KIND = Object.freeze({ engine: 'engine', cli: 'cli', capture: 'cli' });

/** LPT-packs the units of the affected tracks into the fixed `tests (k)` jobs. */
export const packTestJobs = (units, flags, plan = CI_PLAN) => {
  const selected = units.filter((unit) => flags[TRACK_OF_KIND[unit.kind]]);
  return discovery
    .packByWeight(
      selected,
      plan.testJobs,
      (unit) => unit.cost,
      (unit) => unit.exclusive,
      (unit) => `${unit.kind}:${unit.id}`,
    )
    .map(({ load, items }) => {
      const job = { load: Math.round(load), engine: [], cli: [], capture: [] };
      for (const unit of items) job[unit.kind].push(unit.id);
      for (const kind of ['engine', 'cli', 'capture']) job[kind].sort();
      return job;
    });
};

/**
 * The spare 12th slot is earned only when one unit alone sets the packed critical path, so
 * splitting that unit lowers it; otherwise a fifth test job would only add a runner.
 */
export const evaluateSpareSlot = (units, jobs) => {
  const criticalPath = Math.max(...jobs.map((job) => job.load));
  const largest = units.reduce((top, unit) => (unit.cost > top.cost ? unit : top), units[0]);
  const gains = largest.cost >= criticalPath;
  return {
    used: false,
    gains,
    criticalPathMs: criticalPath,
    largestUnit: `${largest.kind}:${largest.id}`,
    largestUnitMs: Math.round(largest.cost),
  };
};

const jobBlocks = (workflow) => {
  const body = workflow.slice(workflow.search(/^jobs:\n/m));
  const headers = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)];
  return headers.map((header, index) => ({
    id: header[1],
    text: body.slice(header.index, headers[index + 1]?.index ?? body.length),
  }));
};

const matrixSize = (id, text) => {
  if (!/^ {4}strategy:/m.test(text)) return 1;
  const inline = /^ {6}matrix:\n {8}[A-Za-z0-9_-]+: \[([^\]]*)\]\n/m.exec(text);
  if (!inline) {
    throw new Error(`${WORKFLOW_PATH} ${id}: the job-count guard expands only inline matrices`);
  }
  return inline[1].split(',').filter((item) => item.trim()).length;
};

/**
 * Check records each event's run exposes, with matrices expanded, exactly as GitHub reports
 * them: a job whose `if` excludes the event still records a skipped check, so every job counts
 * on every event (run 48506211446 listed the main-only `ci-timings` on a PR).
 */
export const countWorkflowJobs = (workflow) => {
  const jobs = jobBlocks(workflow).map(({ id, text }) => ({ id, size: matrixSize(id, text) }));
  const total = jobs.reduce((sum, job) => sum + job.size, 0);
  return { counts: { pull_request: total, push: total }, jobs };
};

/** Fails CI when any event's expanded run exceeds the cap or the test matrix drifts. */
export const assertJobCap = (workflow, plan = CI_PLAN) => {
  if (/^ {4}uses: \.\/\.github\/workflows\//m.test(workflow)) {
    throw new Error(`${WORKFLOW_PATH}: reusable-workflow test jobs are retired`);
  }
  const { counts, jobs } = countWorkflowJobs(workflow);
  const tests = jobs.find((job) => job.id === 'tests');
  if (!tests || tests.size !== plan.testJobs) {
    throw new Error(`${WORKFLOW_PATH}: tests must expand to ${plan.testJobs} jobs`);
  }
  for (const [event, count] of Object.entries(counts)) {
    if (count > plan.jobCap) {
      throw new Error(`${WORKFLOW_PATH}: ${count} jobs on ${event} exceed the cap ${plan.jobCap}`);
    }
  }
  return counts;
};

/**
 * Reviewer verdict labels (#654): `review-verdict-label.yml` relays a trusted review verdict on
 * the live head to one of them, and the `ci.yml` review-reset step clears both together with
 * `ready-for-review` on every new head. Both workflows spell the names literally; this is the
 * one source `assertReviewLabels` holds them to.
 */
export const VERDICT_LABELS = Object.freeze({
  lgtm: 'lgtm-ready',
  changesRequested: 'changes-requested',
});
export const REVIEW_RESET_LABELS = Object.freeze([
  'ready-for-review',
  VERDICT_LABELS.lgtm,
  VERDICT_LABELS.changesRequested,
]);

/**
 * Reviewer verdict decision (#654 amendment 2): the relay script's marker block, pinned verbatim.
 * Changes Requested matches `/\[Reviewer:\s*Changes[\s_]+Requested\]/i` (space or underscore,
 * any letter case) and wins over LGTM; LGTM is the exact literal `[Reviewer: LGTM]`; a body with
 * neither marker leaves the labels unchanged. `verdictDecision` returns the block exactly as the
 * workflow runs it so the unit test can evaluate the real code.
 */
export const VERDICT_DECISION = Object.freeze([
  "const body = context.payload.review.body ?? '';",
  'const changesRequested = /\\[Reviewer:\\s*Changes[\\s_]+Requested\\]/i.test(body);',
  "const lgtm = body.includes('[Reviewer: LGTM]');",
  'if (!changesRequested && !lgtm) {',
  "  core.info('No reviewer verdict marker; labels unchanged.');",
  '  return;',
  '}',
  'const add = changesRequested ? VERDICT_LABELS.changesRequested : VERDICT_LABELS.lgtm;',
  'const remove = changesRequested ? VERDICT_LABELS.lgtm : VERDICT_LABELS.changesRequested;',
]);

const countOf = (text, needle) => text.split(needle).length - 1;

const VERDICT_SCRIPT_INDENT = '            ';
const indentScript = (lines) => lines.map((line) => `${VERDICT_SCRIPT_INDENT}${line}\n`).join('');

/** The relay script's verdict decision block; fails unless it appears verbatim exactly once. */
export const verdictDecision = (verdictWorkflow) => {
  const block = indentScript(VERDICT_DECISION);
  if (countOf(verdictWorkflow, block) !== 1) {
    throw new Error(
      `${VERDICT_WORKFLOW_PATH}: the verdict marker decision must appear verbatim exactly once`,
    );
  }
  return VERDICT_DECISION.join('\n');
};

/** The verdict relay keeps its trigger, least privilege, guards, SHA pin and label names. */
const assertVerdictWorkflow = (verdictWorkflow) => {
  const fail = (reason) => {
    throw new Error(`${VERDICT_WORKFLOW_PATH}: ${reason}`);
  };
  const names = `const VERDICT_LABELS = Object.freeze({ lgtm: '${VERDICT_LABELS.lgtm}', changesRequested: '${VERDICT_LABELS.changesRequested}' });`;
  if (countOf(verdictWorkflow, names) !== 1) fail(`must declare ${names} exactly once`);
  for (const label of Object.values(VERDICT_LABELS)) {
    if (countOf(verdictWorkflow, `'${label}'`) !== 1)
      fail(`${label} must be named only in VERDICT_LABELS`);
  }
  if (!/^on:\n {2}pull_request_review:\n {4}types: \[submitted\]\n\n/m.test(verdictWorkflow)) {
    fail('must trigger on pull_request_review submitted only');
  }
  if (!/^permissions: \{\}$/m.test(verdictWorkflow)) fail('top-level permissions must be {}');
  const jobs = jobBlocks(verdictWorkflow);
  if (jobs.length !== 1) fail('must define exactly one job');
  const job = jobs[0].text;
  if (!/^ {4}permissions:\n {6}pull-requests: write\n {4}steps:$/m.test(job)) {
    fail('the job may hold only pull-requests: write');
  }
  for (const guard of [
    "github.event.review.user.login == 'sigee-min' || github.event.review.user.login == 'nAhYUN22'",
    'github.event.pull_request.head.repo.full_name == github.repository',
    'github.event.review.commit_id == github.event.pull_request.head.sha',
  ]) {
    if (!job.includes(guard)) fail(`job condition must include ${guard}`);
  }
  if (
    !/^concurrency:\n {2}group: review-verdict-\$\{\{ github\.event\.pull_request\.number \}\}\n {2}cancel-in-progress: false$/m.test(
      verdictWorkflow,
    )
  ) {
    fail('must serialize per PR without cancelling');
  }
  const steps = [...job.matchAll(/^ {6}- /gm)];
  if (steps.length !== 1) fail('must run exactly one step');
  if (!/^ {8}uses: actions\/github-script@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m.test(job)) {
    fail('the step must be actions/github-script pinned to a full commit SHA');
  }
  if (/^ +run:/m.test(job)) fail('no shell step may run');
  const script = job.slice(job.indexOf('script: |'));
  if (!script.includes('context.payload.review.body') || script.includes('${{')) {
    fail('the review body is read only from context.payload inside the script');
  }
  const decision = verdictDecision(verdictWorkflow);
  const markerCount = (text) => (text.match(/reviewer:/gi) ?? []).length;
  if (markerCount(script) !== markerCount(decision)) {
    fail('verdict markers may appear only in the verdict decision');
  }
  // GitHub emits no `labeled` event for a label already present: the opposite verdict is removed
  // tolerating only a 404, then a verdict label still on the PR is removed without any catch and
  // added again, so every verdict emits exactly one fresh `labeled` event.
  const relayTail = indentScript([
    'try {',
    '  await github.rest.issues.removeLabel({ owner, repo, issue_number, name: remove });',
    '  core.info(`Removed ${remove}`);',
    '} catch (error) {',
    '  if (error.status !== 404) throw error;',
    '  core.info(`${remove} already absent`);',
    '}',
    'const { data: current } = await github.rest.issues.listLabelsOnIssue({ owner, repo, issue_number, per_page: 100 });',
    'if (current.some((label) => label.name === add)) {',
    '  await github.rest.issues.removeLabel({ owner, repo, issue_number, name: add });',
    '  core.info(`Removed ${add} so the add below emits a fresh labeled event`);',
    '}',
    'await github.rest.issues.addLabels({ owner, repo, issue_number, labels: [add] });',
    'core.info(`Added ${add}`);',
  ]);
  if (!script.endsWith(relayTail)) {
    fail(
      'must end by removing the opposite verdict (404 only), re-firing a present verdict, then adding it',
    );
  }
  for (const call of ['removeLabel(', 'addLabels(', 'listLabelsOnIssue(', 'catch (']) {
    if (countOf(script, call) !== countOf(relayTail, call))
      fail(`${call} may appear only in the relay tail`);
  }
  return { ...VERDICT_LABELS };
};

/**
 * Fails CI when the review-reset step stops clearing exactly `REVIEW_RESET_LABELS` (listed once)
 * or the verdict relay drifts from its trigger, least privilege, SHA pin, label names or the
 * rule that review text never reaches a shell or an expression.
 */
export const assertReviewLabels = (ciWorkflow, verdictWorkflow) => {
  const reset = jobBlocks(ciWorkflow).find((job) => job.id === 'review-reset');
  if (!reset) throw new Error(`${WORKFLOW_PATH}: review-reset job is missing`);
  const loops = [...reset.text.matchAll(/^ +for label in ([^;\n]*); do$/gm)];
  if (loops.length !== 1) {
    throw new Error(`${WORKFLOW_PATH} review-reset: expected one \`for label in ...; do\` loop`);
  }
  const listed = loops[0][1].trim().split(/\s+/);
  if (listed.join(' ') !== REVIEW_RESET_LABELS.join(' ')) {
    throw new Error(
      `${WORKFLOW_PATH} review-reset: resets [${listed.join(', ')}], expected [${REVIEW_RESET_LABELS.join(', ')}]`,
    );
  }
  for (const label of REVIEW_RESET_LABELS) {
    if (countOf(reset.text, label) !== 1) {
      throw new Error(`${WORKFLOW_PATH} review-reset: ${label} must be named exactly once`);
    }
  }
  return { reset: listed, verdict: assertVerdictWorkflow(verdictWorkflow) };
};

const runList = (runner, args, env = {}) => {
  const { ASHFOX_TEST_FILES: _files, ASHFOX_TEST_SHARD: _shard, ...base } = process.env;
  const result = spawnSync(process.execPath, [runner, ...args, '--list'], {
    cwd: ROOT,
    env: { ...base, ...env },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `${path.basename(path.dirname(runner))} --list ${args.join(' ')} failed:\n${result.stderr}`,
    );
  }
  return JSON.parse(result.stdout);
};

const ENGINE_RUNNER = path.join(ROOT, 'packages/engine-core/run.js');
const CLI_RUNNER = path.join(ROOT, CLI_RUNNER_PATH);

/** Unsharded unit lists straight from the runners, plus the capture group self-check. */
const discoverUnits = (captureGroups) => {
  const capture = runList(CLI_RUNNER, ['capture'], { ASHFOX_CAPTURE_GROUP: '' });
  const groups = Object.keys(captureGroups);
  if (capture.length === 0 || groups.length === 0) {
    throw new Error(`capture: expected capture files and groups, got ${capture.length} files`);
  }
  const covered = new Set();
  for (const group of groups) {
    const selected = runList(CLI_RUNNER, ['capture'], { ASHFOX_CAPTURE_GROUP: group });
    if (selected.length !== 1 || !capture.includes(selected[0])) {
      throw new Error(
        `capture: group "${group}" selected [${selected.join(', ')}]; expected 1 discovered capture file`,
      );
    }
    covered.add(selected[0]);
  }
  const uncovered = capture.filter((file) => !covered.has(file));
  if (uncovered.length)
    throw new Error(`capture: uncovered capture files [${uncovered.join(', ')}]`);
  return { engine: runList(ENGINE_RUNNER, []), cli: runList(CLI_RUNNER, ['core']) };
};

/**
 * Union-equals-unsharded proof: the packed jobs cover every unit exactly once, and each
 * runner selects exactly its job's listed files when handed them through ASHFOX_TEST_FILES.
 */
const verifyJobCoverage = (lists, captureGroups, jobs) => {
  assertExactPartition(
    'engine-core',
    lists.engine,
    jobs.map((job) => job.engine),
  );
  assertExactPartition(
    'CLI core',
    lists.cli,
    jobs.map((job) => job.cli),
  );
  assertExactPartition(
    'capture',
    Object.keys(captureGroups),
    jobs.map((job) => job.capture),
  );
  const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-ci-plan-'));
  try {
    jobs.forEach((job, index) => {
      for (const [kind, runner, args] of [
        ['engine', ENGINE_RUNNER, []],
        ['cli', CLI_RUNNER, ['core']],
      ]) {
        if (job[kind].length === 0) continue;
        const listFile = path.join(scratch, `${index + 1}-${kind}.json`);
        writeFileSync(listFile, JSON.stringify(job[kind]));
        const selected = runList(runner, args, { ASHFOX_TEST_FILES: listFile });
        assertExactPartition(`tests (${index + 1}) ${kind}`, job[kind], [selected]);
      }
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const FLAG_KEYS = Object.freeze(['engine', 'cli', 'products', 'site', 'sound']);
const ALL_FLAGS = Object.freeze(Object.fromEntries(FLAG_KEYS.map((key) => [key, true])));

export const parseFlags = (raw) => {
  const flags = {};
  for (const pair of raw.split(',').filter(Boolean)) {
    const [key, value] = pair.split('=');
    if (!FLAG_KEYS.includes(key) || !['true', 'false'].includes(value)) {
      throw new Error(`Invalid CI flag "${pair}"; expected <${FLAG_KEYS.join('|')}>=true|false`);
    }
    flags[key] = value === 'true';
  }
  const missing = FLAG_KEYS.filter((key) => !(key in flags));
  if (missing.length) throw new Error(`Missing CI flags: ${missing.join(', ')}`);
  return flags;
};

export const formatPlanOutput = (flags, jobs) => {
  const lines = jobs.map(
    (job, index) =>
      `test_${index + 1}_run=${job.engine.length + job.cli.length + job.capture.length > 0}`,
  );
  lines.push(`quality_skippable=${JSON.stringify(qualitySkippableJobs(flags))}`);
  return `${lines.join('\n')}\n`;
};

/** The full plan (every track affected) must balance; a partial diff only reports. */
export const assertBalanced = (jobs, plan = CI_PLAN) => {
  const spread = spreadPercent(jobs.map((job) => job.load));
  if (spread > plan.maxSpreadPercent) {
    throw new Error(
      `LPT spread ${spread.toFixed(1)}% exceeds ${plan.maxSpreadPercent}% over loads ` +
        `[${jobs.map((job) => job.load).join(', ')}] ms`,
    );
  }
  return spread;
};

const parseArgs = (argv) => {
  const options = { eventName: '', flags: '', githubOutput: '', planOut: '', timings: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--event') options.eventName = argv[++i] ?? '';
    else if (arg === '--flags') options.flags = argv[++i] ?? '';
    else if (arg === '--github-output') options.githubOutput = argv[++i] ?? '';
    else if (arg === '--plan-out') options.planOut = argv[++i] ?? '';
    else if (arg === '--timings') options.timings = argv[++i] ?? '';
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!options.eventName) throw new Error('--event is required');
  return options;
};

const main = () => {
  const options = parseArgs(process.argv.slice(2));
  const flags = parseFlags(options.flags);
  const ciWorkflow = readFileSync(path.join(ROOT, WORKFLOW_PATH), 'utf8');
  const counts = assertJobCap(ciWorkflow);
  assertReviewLabels(ciWorkflow, readFileSync(path.join(ROOT, VERDICT_WORKFLOW_PATH), 'utf8'));
  const captureGroups = readCaptureGroups();
  const lists = discoverUnits(captureGroups);
  const units = buildTestUnits(
    lists,
    options.timings
      ? unitTimings.readTimingManifest(options.timings)
      : unitTimings.readTimingManifest(),
    captureGroups,
    readPoolSubjects(),
  );
  const full = packTestJobs(units, ALL_FLAGS);
  verifyJobCoverage(lists, captureGroups, full);
  const fullSpread = assertBalanced(full);
  const spare = evaluateSpareSlot(units, full);
  const jobs = packTestJobs(units, flags);
  const plan = { jobCounts: counts, spread: Number(fullSpread.toFixed(2)), spare, jobs };
  if (options.planOut) {
    mkdirSync(path.dirname(options.planOut), { recursive: true });
    writeFileSync(options.planOut, `${JSON.stringify(plan, null, 2)}\n`);
  }
  const output = formatPlanOutput(flags, jobs);
  if (options.githubOutput) appendFileSync(options.githubOutput, output, 'utf8');
  console.log(
    `Coverage ok: engine-core ${lists.engine.length} files, CLI core ${lists.cli.length} files, ` +
      `capture ${Object.keys(captureGroups).length} groups over ${CI_PLAN.testJobs} tests jobs; ` +
      `full LPT loads [${full.map((job) => (job.load / 1000).toFixed(1)).join(', ')}] s, ` +
      `spread ${fullSpread.toFixed(1)}%; jobs per run ${JSON.stringify(counts)} (cap ${CI_PLAN.jobCap})`,
  );
  console.log(
    `Spare 12th slot ${spare.gains ? 'earned' : 'not earned'}: largest unit ${spare.largestUnit} ` +
      `(${(spare.largestUnitMs / 1000).toFixed(1)} s) vs critical path ` +
      `${(spare.criticalPathMs / 1000).toFixed(1)} s`,
  );
  process.stdout.write(output);
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
