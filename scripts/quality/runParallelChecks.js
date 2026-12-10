'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { poolSize } = require('../tests/unitTimings');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PRETTIER_BIN = require.resolve('prettier/bin/prettier.cjs');
const TSC_BIN = require.resolve('typescript/bin/tsc');

const BASE_GROUPS = Object.freeze({
  quality: [
    {
      name: 'prettier',
      cmd: process.execPath,
      args: [
        PRETTIER_BIN,
        '--config',
        'config/prettier.config.js',
        '--ignore-path',
        'config/.prettierignore',
        '--check',
        '{apps,packages,scripts,config}/**/*.{ts,tsx,js,mjs,cjs}',
      ],
    },
    { name: 'tsc:main', cmd: process.execPath, args: [TSC_BIN, '-p', 'tsconfig.json', '--noEmit'] },
    {
      name: 'tsc:tests',
      cmd: process.execPath,
      args: [TSC_BIN, '-p', 'config/tsconfig.tests.json', '--noEmit'],
    },
    { name: 'doctest', cmd: process.execPath, args: ['scripts/quality/doctest.js'] },
    { name: 'doctest:test', cmd: process.execPath, args: ['scripts/quality/doctest.test.js'] },
    { name: 'tests:test', cmd: process.execPath, args: ['scripts/tests/test.js'] },
    { name: 'complexity', cmd: process.execPath, args: ['scripts/quality/complexity.js'] },
    {
      name: 'complexity:test',
      cmd: process.execPath,
      args: ['scripts/quality/complexity.test.js'],
    },
    { name: 'architecture', cmd: process.execPath, args: ['scripts/quality/architecture.js'] },
    {
      name: 'architecture:test',
      cmd: process.execPath,
      args: ['scripts/quality/architecture.test.js'],
    },
    { name: 'manifest', cmd: process.execPath, args: ['scripts/quality/manifest/index.js'] },
    { name: 'manifest:test', cmd: process.execPath, args: ['scripts/quality/manifest/test.js'] },
    { name: 'check', cmd: process.execPath, args: ['scripts/quality/check.js'] },
    { name: 'check:test', cmd: process.execPath, args: ['scripts/quality/check.test.js'] },
    { name: 'scriptArch', cmd: process.execPath, args: ['scripts/quality/scriptArchitecture.js'] },
    {
      name: 'scriptArch:test',
      cmd: process.execPath,
      args: ['scripts/quality/scriptArchitecture.test.js'],
    },
    { name: 'commit', cmd: process.execPath, args: ['scripts/quality/commitConvention.js'] },
    {
      name: 'commit:test',
      cmd: process.execPath,
      args: ['scripts/quality/commitConvention.test.js'],
    },
    { name: 'prCheck:test', cmd: process.execPath, args: ['scripts/quality/prCheck.test.js'] },
    {
      name: 'ciClassify:test',
      cmd: process.execPath,
      args: ['scripts/quality/classifyCiChanges.test.mjs'],
    },
    {
      name: 'previewGate:test',
      cmd: process.execPath,
      args: ['scripts/preview/prPreviewGate.test.mjs'],
    },
    {
      name: 'previewPublish:test',
      cmd: process.execPath,
      args: ['scripts/preview/prPreviewPublish.test.mjs'],
    },
    {
      name: 'ciShardPlan:test',
      cmd: process.execPath,
      args: ['scripts/quality/ciShardPlan.test.mjs'],
    },
    {
      name: 'ciTimings:test',
      cmd: process.execPath,
      args: ['scripts/quality/ciTimings.test.mjs'],
    },
    {
      name: 'ciWorkflow:test',
      cmd: process.execPath,
      args: ['scripts/quality/ciWorkflow.test.mjs'],
    },
    {
      name: 'ciCpuMeter:test',
      cmd: process.execPath,
      args: ['scripts/quality/ciCpuMeter.test.mjs'],
    },
    { name: 'zeroLegacy', cmd: process.execPath, args: ['scripts/quality/zeroLegacy.js'] },
    {
      name: 'zeroLegacy:test',
      cmd: process.execPath,
      args: ['scripts/quality/zeroLegacy.test.js'],
    },
    { name: 'sdkParity', cmd: process.execPath, args: ['scripts/quality/sdkParity.js'] },
    {
      name: 'sdkParity:test',
      cmd: process.execPath,
      args: ['scripts/quality/sdkParity.test.js'],
    },
    {
      name: 'sdkParityEmitted:test',
      cmd: process.execPath,
      args: ['scripts/quality/sdkParityEmitted.test.js'],
    },
  ],
  deadcode: [
    { name: 'deadcode', cmd: process.execPath, args: ['scripts/quality/deadcode.js'] },
    { name: 'deadcode:test', cmd: process.execPath, args: ['scripts/quality/deadcode.test.js'] },
  ],
  release: [
    { name: 'release:validate', cmd: process.execPath, args: ['scripts/release/validate.js'] },
    {
      name: 'release:validate:test',
      cmd: process.execPath,
      args: ['scripts/release/validate.test.js'],
    },
    {
      name: 'release:publish:test',
      cmd: process.execPath,
      args: ['scripts/release/publish.test.js'],
    },
    {
      name: 'release:stable:test',
      cmd: process.execPath,
      args: ['scripts/release/stable.test.js'],
    },
  ],
});

const node = (name, script, extra = {}) => ({
  name,
  cmd: process.execPath,
  args: [script],
  ...extra,
});

/**
 * Affected tracks for the `static` job, published by `classifyCiChanges.mjs` (the only
 * affected-change detector) through prepare as `ASHFOX_CI_TRACKS=engine=true,cli=false,...`.
 * Unset (a local run) means every track; a push to main and every repo-wide input set all true.
 */
const trackOn = (track) => (env) => {
  if (!env.ASHFOX_CI_TRACKS) return true;
  const flags = new Map(env.ASHFOX_CI_TRACKS.split(',').map((pair) => pair.split('=')));
  if (!flags.has(track)) throw new Error(`ASHFOX_CI_TRACKS has no ${track} track`);
  return flags.get(track) === 'true';
};

/** Workspace-scoped static gates and the classifier track whose closure owns their inputs. */
const STATIC_TRACKS = Object.freeze({
  sdkParity: 'engine',
  'sdkParity:test': 'engine',
  'sdkParityEmitted:test': 'engine',
});

const scoped = (task) =>
  STATIC_TRACKS[task.name] ? { ...task, when: trackOn(STATIC_TRACKS[task.name]) } : task;

/** Site consumers share the static job's pool and depend on its actual delivery artifacts. */
const siteTask = (task) => ({ ...task, when: trackOn('site') });
const SITE_BUILD = siteTask(
  node('site:build', 'apps/site/scripts/build.mjs', {
    needs: ['docs:build'],
  }),
);
const SITE_CHECKS = [
  node('site:docs', 'apps/site/scripts/docs.test.mjs'),
  node('site:locales', 'apps/site/scripts/locales.test.mjs'),
  node('site:viewer', 'apps/site/scripts/viewer.test.mjs'),
  node('site:studio', 'apps/site/scripts/studio.test.mjs'),
  node('site:check', 'apps/site/scripts/check.mjs'),
  node('public:build', 'scripts/public/build.js'),
  node('public:test', 'scripts/public/test.js', { needs: ['public:build'] }),
].map((task) => siteTask({ ...task, needs: ['site:build', ...(task.needs ?? [])] }));

/**
 * The CI `static` job: every static and site gate in one pool. Tasks with `needs` wait for a real
 * artifact dependency; `when` drops a task that does not apply to this event or the PR's
 * affected tracks. Repo-wide gates (format, typecheck, deadcode, architecture) always run.
 */
// The classifier's docs track owns the full delivery-input closure, not just doc edits.
const STATIC = Object.freeze([
  node('docs:build', 'scripts/docs/build.js', {
    when: (env) => env.ASHFOX_DOCS_DELIVERY_HIT !== 'true' && trackOn('docs')(env),
  }),
  SITE_BUILD,
  node('docs:test', 'scripts/docs/test.js', { needs: ['docs:build'], when: trackOn('docs') }),
  ...BASE_GROUPS.deadcode,
  ...BASE_GROUPS.quality.map(scoped),
  node('audit', 'scripts/quality/audit.js'),
  ...BASE_GROUPS.release,
  node('test:skill', 'scripts/skill/test.js', { when: trackOn('cli') }),
  node('pr-check', 'scripts/quality/prCheck.js', {
    when: (env) => env.GITHUB_EVENT_NAME === 'pull_request',
  }),
  node('audio-core:test', 'packages/audio-core/run.js', { when: trackOn('sound') }),
  node('release:sound', 'scripts/release/sound.js', { when: trackOn('sound') }),
  ...SITE_CHECKS,
]);

const GROUPS = Object.freeze({ ...BASE_GROUPS, static: STATIC });

const runTask = (task) =>
  new Promise((resolve) => {
    const child = spawn(task.cmd, task.args, {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      resolve({ name: task.name, code: 1, stdout, stderr: `${stderr}${error.message}\n` });
    });
    child.on('close', (code, signal) => {
      const exitCode = code ?? (signal ? 1 : 0);
      resolve({ name: task.name, code: exitCode, signal, stdout, stderr });
    });
  });

/**
 * Runs one group in a single pool sized to the CPUs. A task starts once every task it
 * `needs` passed; a failed dependency fails its dependents without running them.
 */
const runTasks = async (tasks, env = process.env) => {
  const active = tasks.filter((task) => !task.when || task.when(env));
  const dropped = new Set(tasks.filter((task) => !active.includes(task)).map((task) => task.name));
  const known = new Set(tasks.map((task) => task.name));
  for (const task of active) {
    for (const need of task.needs ?? []) {
      if (!known.has(need)) throw new Error(`${task.name} needs unknown task ${need}`);
    }
  }
  const state = new Map([...dropped].map((name) => [name, 'passed']));
  const results = [];
  const pending = [...active];
  const cpus = poolSize('');
  let running = 0;
  await new Promise((resolve) => {
    const pump = () => {
      for (let i = 0; i < pending.length && running < cpus;) {
        const task = pending[i];
        const needs = (task.needs ?? []).map((need) => state.get(need));
        if (needs.some((status) => status === 'failed')) {
          pending.splice(i, 1);
          state.set(task.name, 'failed');
          results.push({ name: task.name, code: 1, stdout: '', stderr: 'dependency failed\n' });
          continue;
        }
        if (needs.some((status) => status !== 'passed')) {
          i += 1;
          continue;
        }
        pending.splice(i, 1);
        running += 1;
        runTask(task).then((result) => {
          running -= 1;
          state.set(task.name, result.code === 0 ? 'passed' : 'failed');
          results.push(result);
          pump();
        });
      }
      if (running > 0) return;
      for (const task of pending.splice(0)) {
        results.push({ name: task.name, code: 1, stdout: '', stderr: 'needs never passed\n' });
      }
      resolve();
    };
    pump();
  });
  return results;
};

const runGroup = async (groupName) => {
  const tasks = GROUPS[groupName];
  if (!tasks) {
    throw new Error(
      `Unknown check group "${groupName}". Expected: ${Object.keys(GROUPS).join(', ')}`,
    );
  }
  const results = await runTasks(tasks);
  let failed = false;
  for (const res of results) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.code !== 0) {
      failed = true;
      console.error(
        `[${res.name}] failed with exit ${res.code}${res.signal ? ` (${res.signal})` : ''}`,
      );
    }
  }
  if (failed) process.exitCode = 1;
};

const main = async () => {
  const group = process.argv[2] || 'quality';
  await runGroup(group);
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({ GROUPS, runTasks });
