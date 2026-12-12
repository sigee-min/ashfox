import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import groups from './ciGroups.js';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import unitTimings from '../tests/unitTimings.js';
import { classifyStaticTasks } from './classifyCiChanges.mjs';
import parallelChecks from './runParallelChecks.js';

const assertPlanFailureTelemetry = (root) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ashfox-static-'));
  try {
    const output = path.join(dir, 'timings', 'static.json');
    const result = spawnSync(process.execPath, ['scripts/quality/runParallelChecks.js', 'static'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        ASHFOX_CI_PLAN: path.join(dir, 'missing-plan.json'),
        ASHFOX_STATIC_TIMINGS_OUT: output,
        GITHUB_STEP_SUMMARY: '',
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ENOENT.*missing-plan\.json/);
    assert.doesNotMatch(result.stderr, /circular dependency/);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), {
      group: 'static',
      totalDurationMs: 0,
      tasks: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const assertStaticChecks = async (root) => {
  assertPlanFailureTelemetry(root);
  // Static, site, and docs delivery groups keep declared inputs and literal paths for deadcode.
  const staticTasks = groups.GROUPS.static;
  const siteTasks = groups.GROUPS.site;
  const docsTasks = groups.GROUPS.docs;
  groups.assertStaticTaskInputs(staticTasks);
  groups.assertStaticTaskInputs(siteTasks);
  groups.assertStaticTaskInputs(docsTasks);
  const groupSource = readFileSync(path.join(root, 'scripts/quality/ciGroups.js'), 'utf8');
  for (const task of [...staticTasks, ...siteTasks, ...docsTasks].filter((task) => !task.bin)) {
    assert.ok(groupSource.includes(`'${task.args[0]}'`), `${task.name} literal path for deadcode`);
  }
  assert.throws(
    () => groups.assertStaticTaskInputs([...staticTasks, { name: 'orphan', inputs: {} }]),
    /missing declared inputs: orphan/,
  );
  assert.throws(
    () =>
      parallelChecks.parseSelectedTasks(
        ['prettier', 'nonexistent-task'],
        new Set(staticTasks.map((t) => t.name)),
      ),
    /unknown task\(s\): nonexistent-task/,
  );
  const byStatic = (name) => staticTasks.find((task) => task.name === name);
  const bySite = (name) => siteTasks.find((task) => task.name === name);
  const byDocs = (name) => docsTasks.find((task) => task.name === name);
  const docsBuild = bySite('docs:build');
  const prCheckTask = byStatic('pr-check');
  assert.equal(docsBuild.skipReason, undefined);
  assert.equal(prCheckTask.skipReason({ GITHUB_EVENT_NAME: 'pull_request' }), null);
  assert.equal(prCheckTask.skipReason({ GITHUB_EVENT_NAME: 'push' }), 'event-not-applicable');

  // Heavy site/docs delivery tasks run in parallel test shards, never on the static critical path.
  assert.deepEqual(
    staticTasks.filter((t) => /^(?:site|public):|^docs:(?:build|test)$/.test(t.name)),
    [],
  );
  const build = bySite('site:build');
  assert.deepEqual(build.needs, ['docs:build']);
  for (const task of siteTasks.filter((t) => /^(?:site|public):/.test(t.name) && t !== build)) {
    assert.ok(task.needs.includes('site:build'));
  }
  assert.deepEqual(bySite('public:test').needs, ['site:build', 'public:build']);
  assert.deepEqual(byDocs('docs:test').needs, ['docs:build']);

  // Prettier narrows to changed files, explicitly skips deleted-only inputs, and fails closed on empty.
  const prettierTask = byStatic('prettier');
  const pEnv = (files, all = false) => ({
    staticTasks: ['prettier'],
    prettierAll: all,
    changedFiles: files,
  });
  const pRun = (files, all) => prettierTask.resolveArgs(pEnv(files, all));
  const nonFormatting = ['scripts/release/project/assets.mjs'];
  assert.deepEqual(
    pRun(['scripts/quality/runParallelChecks.js', 'README.md', ...nonFormatting]).slice(5),
    ['scripts/quality/runParallelChecks.js'],
  );
  for (const file of nonFormatting) {
    const scope = classifyStaticTasks([file]);
    assert.deepEqual(
      await parallelChecks.runTasks([prettierTask], {}, undefined, {
        scope: { ...scope, staticTasks: scope.staticTasks.filter((name) => name === 'prettier') },
      }),
      [],
      file,
    );
  }
  assert.deepEqual(pRun(['scripts/quality/deleted-file.js']), { skip: 'deleted-only-inputs' });
  assert.deepEqual(pRun(['apps/other/scripts/release/project/deleted.js']), {
    skip: 'deleted-only-inputs',
  });
  assert.equal(pRun(['README.md']), null);
  assert.equal(
    pRun(['scripts/config/prettier.config.js'], true).at(-1),
    '{apps,packages,scripts}/**/*.{ts,tsx,js,mjs,cjs}',
  );
  assert.deepEqual(byStatic('tsc:build').args, ['scripts/quality/ciTypes.mjs']);

  // Fail-closed execution: distinguish explicit skips from runs, validate prerequisites, reject omissions.
  const run = (tasks, env, exec) =>
    parallelChecks.runTasks(tasks, env, exec, { scope: env, budgets: { block: 9000 } });
  const okTask = (name, extra = {}) => ({
    name,
    cmd: process.execPath,
    args: ['-e', 'process.exit(0)'],
    ...extra,
  });
  const skippedRuns = await run(
    [
      okTask('docs:build', { skipReason: docsBuild.skipReason }),
      okTask('site:build', { needs: ['docs:build'] }),
      okTask('pr-check', { skipReason: prCheckTask.skipReason }),
      { ...prettierTask, args: ['-e', 'process.exit(0)'] },
    ],
    {
      staticTasks: ['docs:build', 'site:build', 'pr-check', 'prettier'],
      GITHUB_EVENT_NAME: 'push',
      prettierAll: false,
      changedFiles: ['scripts/quality/deleted-file.js'],
    },
  );
  const byName = Object.fromEntries(skippedRuns.map((e) => [e.name, e]));
  assert.deepEqual(
    ['docs:build', 'pr-check', 'prettier'].map((n) => byName[n].skipReason),
    [undefined, 'event-not-applicable', 'deleted-only-inputs'],
  );
  assert.equal(byName['site:build'].status, 'passed');
  await assert.rejects(
    run([okTask('docs:build'), okTask('site:build', { needs: ['docs:build'] })], {
      staticTasks: ['site:build'],
    }),
    /missing prerequisite docs:build/,
  );
  const [badRes] = await run([okTask('bad', { resolveArgs: () => null })], {});
  assert.deepEqual([badRes.status, badRes.code], ['failed', 1]);
  const [missingPrettier] = await run([prettierTask], pEnv(['README.md']));
  assert.deepEqual([missingPrettier.status, missingPrettier.code], ['failed', 1]);
  const [rejected] = await run([okTask('rejected')], {}, async () => {
    throw new Error('executor failed');
  });
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.stderr, /executor failed/);
  const [ghostRes] = await run([okTask('ghost')], {}, async () => null);
  assert.equal(ghostRes.status, 'failed');
  assert.match(ghostRes.stderr, /selected task never ran/);

  // Per-task telemetry table sorts slowest first, shows explicit status, and includes totals.
  const summary = parallelChecks.formatTaskSummary([
    { name: 'fast', status: 'passed', durationMs: 250, code: 0 },
    { name: 'slow', status: 'passed', durationMs: 4200, code: 0 },
    { name: 'docs:build', status: 'skipped', skipReason: 'cache-hit', durationMs: 0, code: 0 },
  ]);
  assert.ok(
    summary.indexOf('| slow | passed | 4.20 | 0 |') <
      summary.indexOf('| fast | passed | 0.25 | 0 |'),
  );
  assert.ok(summary.includes('| docs:build | skipped (cache-hit) | 0.00 | 0 |'));
  assert.match(summary, /\*\*Total task wall time:\*\* 4\.45 s \(3 tasks\)/);
  assert.equal(classifyStaticTasks(['docs/index.md'], { eventName: 'push' }).staticTasks, 'all');
  const cpus = os.availableParallelism();
  assert.equal(unitTimings.poolSize('', 64 * 1024 ** 3), cpus);
  assert.equal(unitTimings.poolSize('', 16 * 1024 ** 3), Math.min(cpus, 6));
  assert.equal(unitTimings.poolSize('', 1024 ** 3), 1);
  assert.equal(unitTimings.poolSize('3', 1024 ** 3), 3);
};
