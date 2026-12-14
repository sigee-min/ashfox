import discovery from '../tests/discovery.js';
import { isStandard } from './ciTiers.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertExactPartition } from './ciAssignments.mjs';
const ROOT = path.resolve(import.meta.dirname, '../..');
const CAPTURE_GROUPS_PATH = 'apps/cli/tests/integration/captureGroups.json';
const CLI_RUNNER_PATH = 'apps/cli/run.js';
/** `{ group: file }` from the capture group map; each group runs one capture file. */
export const readCaptureGroups = (root = ROOT) =>
  JSON.parse(readFileSync(path.join(root, CAPTURE_GROUPS_PATH), 'utf8'));

/** CLI files whose subject is the parallel asset-build pool; one full-CPU phase per file. */
export const readPoolSubjects = (root = ROOT) => {
  const source = readFileSync(path.join(root, CLI_RUNNER_PATH), 'utf8');
  const match = /POOL_SUBJECT_TESTS = new Set\(\[([^\]]+)\]\)/.exec(source);
  if (!match) throw new Error(`${CLI_RUNNER_PATH} must declare POOL_SUBJECT_TESTS`);
  return new Set([...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]));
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

// Plan validation runs in jobs without build tooling. Use the runners' recursive
// discovery and compare the result to their unsharded lists during preparation.
export const discoveredIds = (root = ROOT, groups = readCaptureGroups(root)) => {
  const files = (workspace) =>
    discovery
      .discoverTests(path.join(root, workspace, 'tests'))
      .map((file) => path.relative(root, file).split(path.sep).join('/'));
  const captures = new Set(Object.values(groups));
  return [
    ...files('packages/engine-core'),
    ...files('apps/cli').filter((file) => !captures.has(path.basename(file))),
    ...Object.keys(groups).map((group) => '#' + group),
  ];
};

export const discoverUnits = (captureGroups) => {
  const capture = runList(CLI_RUNNER, ['capture'], {
    ASHFOX_CAPTURE_GROUP: '',
  });
  const groups = Object.keys(captureGroups);
  if (capture.length === 0 || groups.length === 0) {
    throw new Error(`capture: expected capture files and groups, got ${capture.length} files`);
  }
  const covered = new Set();
  for (const group of groups) {
    const selected = runList(CLI_RUNNER, ['capture'], {
      ASHFOX_CAPTURE_GROUP: group,
    });
    if (
      selected.length !== 1 ||
      selected[0] !== 'apps/cli/tests/integration/' + captureGroups[group] ||
      !capture.includes(selected[0])
    ) {
      throw new Error(
        `capture: group "${group}" selected [${selected.join(', ')}]; expected 1 discovered capture file`,
      );
    }
    covered.add(selected[0]);
  }
  const uncovered = capture.filter((file) => !covered.has(file));
  if (uncovered.length)
    throw new Error(`capture: uncovered capture files [${uncovered.join(', ')}]`);
  const lists = {
    engine: runList(ENGINE_RUNNER, []),
    cli: runList(CLI_RUNNER, ['default']),
  };
  assertExactPartition('discovered tests', discoveredIds(ROOT, captureGroups), [
    lists.engine,
    lists.cli,
    groups.map((group) => '#' + group),
  ]);
  return lists;
};

/**
 * Union-equals-unsharded proof: the packed jobs cover every unit exactly once, and each
 * runner selects exactly its job's listed files when handed them through ASHFOX_TEST_FILES.
 */
export const verifyJobCoverage = (lists, captureGroups, jobs, tier, selected = jobs) => {
  const include = (id) => tier === 'nightly' || isStandard(id);

  assertExactPartition(
    'engine-core',
    lists.engine.filter(include),
    jobs.map((job) => job.engine),
  );
  assertExactPartition(
    'CLI core',
    lists.cli.filter(include),
    jobs.map((job) => job.cli),
  );
  assertExactPartition(
    'capture',
    Object.keys(captureGroups).filter((group) => include('#' + group)),
    jobs.map((job) => job.capture),
  );
  const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-ci-plan-'));
  try {
    selected.forEach((job, index) => {
      for (const { kind, runner, args } of [
        { kind: 'engine', runner: ENGINE_RUNNER, args: [] },
        { kind: 'cli', runner: CLI_RUNNER, args: ['default'] },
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

const VOLATILE_UNITS_PATH = 'scripts/config/ci-test-volatile.json';

/** Planner unit keys flagged for variance isolation by measured CI runs. */
export const readVolatileUnits = (root = ROOT) => {
  const keys = JSON.parse(readFileSync(path.join(root, VOLATILE_UNITS_PATH), 'utf8'));
  if (
    !Array.isArray(keys) ||
    keys.some((key) => typeof key !== 'string' || !/^(engine|cli|capture):.+$/.test(key)) ||
    new Set(keys).size !== keys.length
  ) {
    throw new Error(`${VOLATILE_UNITS_PATH}: expected unique kind:id unit keys`);
  }
  return new Set(keys);
};
