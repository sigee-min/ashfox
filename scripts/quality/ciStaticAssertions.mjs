import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import unitTimings from '../tests/unitTimings.js';
import { classifyStaticTasks } from './classifyCiChanges.mjs';
import parallelChecks from './runParallelChecks.js';

export const assertStaticChecks = async (root) => {
  // Static, site, and docs delivery groups keep declared inputs and literal paths for deadcode.
  const staticTasks = parallelChecks.GROUPS.static;
  const siteTasks = parallelChecks.GROUPS.site;
  const docsTasks = parallelChecks.GROUPS.docs;
  parallelChecks.assertStaticTaskInputs(staticTasks);
  parallelChecks.assertStaticTaskInputs(siteTasks);
  parallelChecks.assertStaticTaskInputs(docsTasks);
  const runnerSource = readFileSync(
    path.join(root, 'scripts/quality/runParallelChecks.js'),
    'utf8',
  );
  assert.ok(
    classifyStaticTasks(['scripts/quality/runParallelChecks.js']).staticTasks.includes('deadcode'),
  );
  assert.deepEqual(
    classifyStaticTasks(['scripts/quality/taskTelemetry.js']),
    classifyStaticTasks(['scripts/quality/runParallelChecks.js']),
  );
  assert.deepEqual(
    classifyStaticTasks(['scripts/quality/ciStaticAssertions.mjs']),
    classifyStaticTasks(['scripts/quality/ciWorkflow.test.mjs']),
  );
  for (const task of [...staticTasks, ...siteTasks, ...docsTasks].filter((task) => !task.bin)) {
    assert.ok(runnerSource.includes(`'${task.args[0]}'`), `${task.name} literal path for deadcode`);
  }
  assert.throws(
    () => parallelChecks.assertStaticTaskInputs([...staticTasks, { name: 'orphan', inputs: {} }]),
    /missing declared inputs: orphan/,
  );
  assert.throws(
    () =>
      parallelChecks.parseSelectedTasks(
        '["prettier","nonexistent-task"]',
        new Set(staticTasks.map((t) => t.name)),
      ),
    /unknown task\(s\): nonexistent-task/,
  );
  const byStatic = (name) => staticTasks.find((task) => task.name === name);
  const bySite = (name) => siteTasks.find((task) => task.name === name);
  const byDocs = (name) => docsTasks.find((task) => task.name === name);
  const docsBuild = bySite('docs:build');
  const prCheckTask = byStatic('pr-check');
  assert.equal(docsBuild.skipReason({ ASHFOX_DOCS_DELIVERY_HIT: 'true' }), 'cache-hit');
  assert.equal(docsBuild.skipReason({}), null);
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
  const pEnv = (files, all = 'false') => ({
    ASHFOX_CI_STATIC_TASKS: '["prettier"]',
    ASHFOX_CI_PRETTIER_ALL: all,
    ASHFOX_CI_CHANGED_FILES: JSON.stringify(files),
  });
  const pRun = (files, all) => prettierTask.resolveArgs(pEnv(files, all));
  const nonFormatting = [
    'scripts/config/development-manifest.schema.json',
    'scripts/release/project/assets.mjs',
  ];
  assert.deepEqual(
    pRun(['scripts/quality/runParallelChecks.js', 'README.md', ...nonFormatting]).slice(5),
    ['scripts/quality/runParallelChecks.js'],
  );
  for (const file of nonFormatting) {
    const scope = classifyStaticTasks([file]);
    const env = {
      ...pEnv([file], String(scope.prettierAll)),
      ASHFOX_CI_STATIC_TASKS: JSON.stringify(
        scope.staticTasks.filter((name) => name === 'prettier'),
      ),
    };
    assert.deepEqual(await parallelChecks.runTasks([prettierTask], env), [], file);
  }
  assert.deepEqual(pRun(['scripts/quality/deleted-file.js']), { skip: 'deleted-only-inputs' });
  assert.equal(pRun(['README.md']), null);
  assert.equal(
    pRun(['scripts/config/prettier.config.js'], 'true').at(-1),
    '{apps,packages,scripts}/**/*.{ts,tsx,js,mjs,cjs}',
  );
  const tempTs = mkdtempSync(path.join(os.tmpdir(), 'ashfox-tsbi-'));
  try {
    const tscArgs = byStatic('tsc:main').resolveArgs({ ASHFOX_TSBUILDINFO_DIR: tempTs });
    assert.ok(
      tscArgs.includes('--incremental') && tscArgs.includes(path.join(tempTs, 'main.tsbuildinfo')),
    );
  } finally {
    rmSync(tempTs, { recursive: true, force: true });
  }

  // Fail-closed execution: distinguish explicit skips from runs, validate prerequisites, reject omissions.
  const run = parallelChecks.runTasks;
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
      ASHFOX_CI_STATIC_TASKS: '["docs:build","site:build","pr-check","prettier"]',
      ASHFOX_DOCS_DELIVERY_HIT: 'true',
      GITHUB_EVENT_NAME: 'push',
      ASHFOX_CI_PRETTIER_ALL: 'false',
      ASHFOX_CI_CHANGED_FILES: '["scripts/quality/deleted-file.js"]',
    },
  );
  const byName = Object.fromEntries(skippedRuns.map((e) => [e.name, e]));
  assert.deepEqual(
    ['docs:build', 'pr-check', 'prettier'].map((n) => byName[n].skipReason),
    ['cache-hit', 'event-not-applicable', 'deleted-only-inputs'],
  );
  assert.equal(byName['site:build'].status, 'passed');
  await assert.rejects(
    run([okTask('docs:build'), okTask('site:build', { needs: ['docs:build'] })], {
      ASHFOX_CI_STATIC_TASKS: '["site:build"]',
    }),
    /missing prerequisite docs:build/,
  );
  const [badRes] = await run([okTask('bad', { resolveArgs: () => null })], {});
  assert.deepEqual([badRes.status, badRes.code], ['failed', 1]);
  const [missingPrettier] = await run([prettierTask], pEnv(['README.md']));
  assert.deepEqual([missingPrettier.status, missingPrettier.code], ['failed', 1]);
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
