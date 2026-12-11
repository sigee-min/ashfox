'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { poolSize } = require('../tests/unitTimings');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PRETTIER_FILE_RE = /^(?:apps|packages|scripts|config)\/.+\.(?:ts|tsx|js|mjs|cjs)$/u;
const TS_FILE_RE = /\.(?:ts|mts|cts|tsx)$/u;
const q = (...names) => names.map((name) => `scripts/quality/${name}`);
const f = (...files) => ({ files });
const qf = (...names) => ({ files: q(...names) });
const t = (...tracks) => ({ tracks });
const M = Object.freeze([
  'config/development-manifest.json',
  'config/development-manifest.schema.json',
]);

const resolvePrettierArgs = (baseArgs) => (env) => {
  const raw = env.ASHFOX_CI_STATIC_TASKS;
  if (
    !raw ||
    raw === 'all' ||
    env.ASHFOX_CI_PRETTIER_ALL === 'true' ||
    !env.ASHFOX_CI_CHANGED_FILES
  )
    return baseArgs;
  const changed = JSON.parse(env.ASHFOX_CI_CHANGED_FILES);
  if (!Array.isArray(changed)) return baseArgs;
  const targets = changed.filter(
    (file) =>
      PRETTIER_FILE_RE.test(file) &&
      !file.includes('scripts/release/project/') &&
      fs.existsSync(path.join(REPO_ROOT, file)),
  );
  return targets.length === 0 ? null : [...baseArgs.slice(0, -1), ...targets];
};

const resolveTscArgs = (baseArgs, buildInfoName) => (env) => {
  const dir = env.ASHFOX_TSBUILDINFO_DIR;
  if (!dir) return baseArgs;
  fs.mkdirSync(dir, { recursive: true });
  return [...baseArgs, '--incremental', '--tsBuildInfoFile', path.join(dir, buildInfoName)];
};

const PRETTIER_ARGS = Object.freeze([
  '--config',
  'config/prettier.config.js',
  '--ignore-path',
  'config/.prettierignore',
  '--check',
  '{apps,packages,scripts,config}/**/*.{ts,tsx,js,mjs,cjs}',
]);
const TSC_MAIN_ARGS = Object.freeze(['-p', 'tsconfig.json', '--noEmit']);
const TSC_TESTS_ARGS = Object.freeze(['-p', 'config/tsconfig.tests.json', '--noEmit']);
// Keep executable paths literal so the deadcode gate can discover runner entrypoints.
const node = (name, file, extra = {}) => ({ name, cmd: process.execPath, args: [file], ...extra });

const BASE_GROUPS = Object.freeze({
  quality: [
    {
      name: 'prettier',
      cmd: process.execPath,
      bin: 'prettier/bin/prettier.cjs',
      args: [...PRETTIER_ARGS],
      resolveArgs: resolvePrettierArgs(PRETTIER_ARGS),
    },
    {
      name: 'tsc:main',
      cmd: process.execPath,
      bin: 'typescript/bin/tsc',
      args: [...TSC_MAIN_ARGS],
      resolveArgs: resolveTscArgs(TSC_MAIN_ARGS, 'main.tsbuildinfo'),
    },
    {
      name: 'tsc:tests',
      cmd: process.execPath,
      bin: 'typescript/bin/tsc',
      args: [...TSC_TESTS_ARGS],
      resolveArgs: resolveTscArgs(TSC_TESTS_ARGS, 'tests.tsbuildinfo'),
    },
    node('doctest', 'scripts/quality/doctest.js'),
    node('doctest:test', 'scripts/quality/doctest.test.js'),
    node('tests:test', 'scripts/tests/test.js'),
    node('complexity', 'scripts/quality/complexity.js'),
    node('complexity:test', 'scripts/quality/complexity.test.js'),
    node('architecture', 'scripts/quality/architecture.js'),
    node('architecture:test', 'scripts/quality/architecture.test.js'),
    node('manifest', 'scripts/quality/manifest/index.js'),
    node('manifest:test', 'scripts/quality/manifest/test.js'),
    node('check', 'scripts/quality/check.js'),
    node('check:test', 'scripts/quality/check.test.js'),
    node('scriptArch', 'scripts/quality/scriptArchitecture.js'),
    node('scriptArch:test', 'scripts/quality/scriptArchitecture.test.js'),
    node('commit', 'scripts/quality/commitConvention.js'),
    node('commit:test', 'scripts/quality/commitConvention.test.js'),
    node('prCheck:test', 'scripts/quality/prCheck.test.js'),
    node('ciClassify:test', 'scripts/quality/classifyCiChanges.test.mjs'),
    node('previewGate:test', 'scripts/preview/prPreviewGate.test.mjs'),
    node('previewPublish:test', 'scripts/preview/prPreviewPublish.test.mjs'),
    node('ciShardPlan:test', 'scripts/quality/ciShardPlan.test.mjs'),
    node('ciTimings:test', 'scripts/quality/ciTimings.test.mjs'),
    node('ciWorkflow:test', 'scripts/quality/ciWorkflow.test.mjs'),
    node('ciCpuMeter:test', 'scripts/quality/ciCpuMeter.test.mjs'),
    node('zeroLegacy', 'scripts/quality/zeroLegacy.js'),
    node('zeroLegacy:test', 'scripts/quality/zeroLegacy.test.js'),
    node('sdkParity', 'scripts/quality/sdkParity.js'),
    node('sdkParity:test', 'scripts/quality/sdkParity.test.js'),
    node('sdkParityEmitted:test', 'scripts/quality/sdkParityEmitted.test.js'),
  ],
  deadcode: [
    node('deadcode', 'scripts/quality/deadcode.js'),
    node('deadcode:test', 'scripts/quality/deadcode.test.js'),
  ],
  release: [
    node('release:validate', 'scripts/release/validate.js'),
    node('release:validate:test', 'scripts/release/validate.test.js'),
    node('release:publish:test', 'scripts/release/publish.test.js'),
    node('release:stable:test', 'scripts/release/stable.test.js'),
  ],
});

const ARCH_FILES = q(
  'architecture.js',
  'layout.js',
  'fitness.js',
  'sourceSizeRatchet.js',
  'source-size-baseline.json',
  'repositoryPolicyGate.js',
  'moduleGraph.js',
);
const DEADCODE_FILES = q('deadcode.js', 'deadcodeAst.js', 'deadcodeReach.js', 'deadcodeScope.js');
const CTX_FILES = q('workspaceContext.js', 'astCache.js');
const SDK_FILES = q('sdkParity.js', 'sdkParitySources.js', 'sdkParitySpec.js');
const CHECK_FILES = q('check.js', 'patterns.js', 'repositoryPolicyGate.js');
const COMPLEXITY_ROOTS = [
  'apps/cli/src/',
  'packages/asset-build/src/',
  'packages/audio-core/src/',
  'packages/engine-core/src/',
  'packages/render-core/src/',
];

/** Per-task declared inputs for `static`; `classifyCiChanges.mjs` is the sole evaluator. */
const STATIC_INPUTS = Object.freeze({
  prettier: {
    patterns: [PRETTIER_FILE_RE],
    files: ['config/prettier.config.js', 'config/.prettierignore', ...M],
  },
  'tsc:main': { patterns: [TS_FILE_RE], files: ['tsconfig.json', 'config/tsconfig.json'] },
  'tsc:tests': { patterns: [TS_FILE_RE], files: ['tsconfig.json', 'config/tsconfig.tests.json'] },
  doctest: { tracks: ['docs'], files: q('doctest.js') },
  'doctest:test': { tracks: ['docs'], files: q('doctest.js', 'doctest.test.js') },
  'tests:test': { prefixes: ['scripts/tests/'] },
  complexity: {
    prefixes: COMPLEXITY_ROOTS,
    files: [...q('complexity.js', 'complexity-baseline.json'), ...CTX_FILES, ...M],
  },
  'complexity:test': f(
    ...q('complexity.js', 'complexity.test.js', 'complexity-baseline.json'),
    ...M,
  ),
  architecture: {
    prefixes: ['apps/', 'packages/', 'library/sdk/three/'],
    files: [...ARCH_FILES, ...CTX_FILES, ...M],
  },
  'architecture:test': f(...ARCH_FILES, ...q('architecture.test.js'), ...M),
  manifest: { prefixes: ['scripts/quality/manifest/'], files: [...M] },
  'manifest:test': {
    prefixes: ['scripts/quality/manifest/'],
    files: [...M, ...q('runParallelChecks.js')],
  },
  check: { prefixes: ['apps/', 'packages/'], files: [...CHECK_FILES, ...CTX_FILES, ...M] },
  'check:test': f(...CHECK_FILES, ...q('check.test.js'), ...M),
  scriptArch: { prefixes: ['scripts/', 'apps/'], files: [...q('scriptArchitecture.js'), ...M] },
  'scriptArch:test': f(...q('scriptArchitecture.js', 'scriptArchitecture.test.js'), ...M),
  commit: { alwaysOnPr: true, files: [...q('commitConvention.js'), ...M] },
  'commit:test': f(...q('commitConvention.js', 'commitConvention.test.js'), ...M),
  'prCheck:test': qf('prCheck.js', 'prCheck.test.js', 'commitConvention.js'),
  'ciClassify:test': qf(
    'classifyCiChanges.mjs',
    'classifyCiChanges.test.mjs',
    'runParallelChecks.js',
  ),
  'previewGate:test': f(
    'scripts/preview/prPreviewGate.mjs',
    'scripts/preview/prPreviewGate.test.mjs',
    ...q('classifyCiChanges.mjs'),
  ),
  'previewPublish:test': f(
    'scripts/preview/prPreviewPublish.mjs',
    'scripts/preview/prPreviewPublish.test.mjs',
  ),
  'ciShardPlan:test': qf(
    'ciShardPlan.mjs',
    'ciShardPlan.test.mjs',
    'ciTestJob.mjs',
    'ciWorkflow.mjs',
    'runParallelChecks.js',
  ),
  'ciTimings:test': qf('ciTimings.mjs', 'ciTimings.test.mjs', 'classifyCiChanges.mjs'),
  'ciWorkflow:test': qf(
    'ciWorkflow.mjs',
    'ciWorkflow.test.mjs',
    'classifyCiChanges.mjs',
    'runParallelChecks.js',
  ),
  'ciCpuMeter:test': qf('ciCpuMeter.mjs', 'ciCpuMeter.test.mjs', 'runParallelChecks.js'),
  zeroLegacy: {
    prefixes: ['apps/', 'packages/', 'library/', 'showcase/', 'docs/', 'skills/ashfox/'],
    files: [...q('zeroLegacy.js', 'retiredRegistry.js'), 'README.md', ...M],
  },
  'zeroLegacy:test': qf('zeroLegacy.js', 'zeroLegacy.test.js', 'retiredRegistry.js'),
  sdkParity: { tracks: ['engine'], files: SDK_FILES },
  'sdkParity:test': { tracks: ['engine'], files: [...SDK_FILES, ...q('sdkParity.test.js')] },
  'sdkParityEmitted:test': {
    tracks: ['engine'],
    files: [...SDK_FILES, ...q('sdkParityEmitted.test.js')],
  },
  deadcode: {
    prefixes: ['apps/', 'packages/', 'library/sdk/'],
    files: [
      'config/tsconfig.deadcode.json',
      ...M,
      ...DEADCODE_FILES,
      ...CTX_FILES,
      ...q('moduleGraph.js', 'runParallelChecks.js'),
    ],
  },
  'deadcode:test': f(
    'config/tsconfig.deadcode.json',
    ...M,
    ...DEADCODE_FILES,
    ...q('deadcode.test.js'),
  ),
  audit: {
    files: ['package.json', 'package-lock.json', ...q('audit.js')],
    patterns: [/^(?:apps|packages)\/[^/]+\/package\.json$/u],
  },
  'release:validate': { prefixes: ['scripts/release/'], files: ['package.json', ...M] },
  'release:validate:test': f('scripts/release/validate.js', 'scripts/release/validate.test.js'),
  'release:publish:test': f('scripts/release/publish.js', 'scripts/release/publish.test.js'),
  'release:stable:test': f('scripts/release/stable.js', 'scripts/release/stable.test.js'),
  'test:skill': { tracks: ['cli'], prefixes: ['scripts/skill/', 'skills/'] },
  'pr-check': {
    alwaysOnPr: true,
    files: [...q('prCheck.js', 'commitConvention.js'), 'config/development-manifest.json'],
  },
});

const SITE_BUILD = node('site:build', 'apps/site/scripts/build.mjs', {
  needs: ['docs:build'],
  inputs: t('site'),
});
const SITE_CHECKS = [
  node('site:docs', 'apps/site/scripts/docs.test.mjs'),
  node('site:locales', 'apps/site/scripts/locales.test.mjs'),
  node('site:viewer', 'apps/site/scripts/viewer.test.mjs'),
  node('site:studio', 'apps/site/scripts/studio.test.mjs'),
  node('site:check', 'apps/site/scripts/check.mjs'),
  node('public:build', 'scripts/public/build.js'),
  node('public:test', 'scripts/public/test.js', { needs: ['public:build'] }),
].map((task) => ({ ...task, needs: ['site:build', ...(task.needs ?? [])], inputs: t('site') }));

/** Every static and site gate in one pool; each task declares its own inputs. */
const STATIC = Object.freeze(
  [
    node('docs:build', 'scripts/docs/build.js', {
      when: (env) => env.ASHFOX_DOCS_DELIVERY_HIT !== 'true',
      inputs: t('docs'),
    }),
    SITE_BUILD,
    node('docs:test', 'scripts/docs/test.js', { needs: ['docs:build'], inputs: t('docs') }),
    ...BASE_GROUPS.deadcode,
    ...BASE_GROUPS.quality,
    node('audit', 'scripts/quality/audit.js'),
    ...BASE_GROUPS.release,
    node('test:skill', 'scripts/skill/test.js'),
    node('pr-check', 'scripts/quality/prCheck.js', {
      when: (env) => env.GITHUB_EVENT_NAME === 'pull_request',
    }),
    node('audio-core:test', 'packages/audio-core/run.js', { inputs: t('sound') }),
    node('release:sound', 'scripts/release/sound.js', { inputs: t('sound') }),
    ...SITE_CHECKS,
  ].map((task) => (task.inputs ? task : { ...task, inputs: STATIC_INPUTS[task.name] })),
);

const hasDeclaredInput = (inputs) =>
  Boolean(
    inputs &&
    ['tracks', 'prefixes', 'files', 'patterns'].some(
      (key) => Array.isArray(inputs[key]) && inputs[key].length > 0,
    ),
  );

const assertStaticTaskInputs = (tasks = STATIC) => {
  const missing = tasks.filter((task) => !hasDeclaredInput(task.inputs)).map((task) => task.name);
  if (missing.length > 0) {
    throw new Error(`STATIC task(s) missing declared inputs: ${missing.join(', ')}`);
  }
};

assertStaticTaskInputs(STATIC);
const GROUPS = Object.freeze({ ...BASE_GROUPS, static: STATIC });

const parseSelectedTasks = (raw, known) => {
  if (!raw || raw === 'all') return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid ASHFOX_CI_STATIC_TASKS JSON: ${error.message}`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error('ASHFOX_CI_STATIC_TASKS must be "all" or a JSON array of task names');
  }
  const unknown = parsed.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(`ASHFOX_CI_STATIC_TASKS names unknown task(s): ${unknown.join(', ')}`);
  }
  return new Set(parsed);
};

const runTask = (task, env = process.env) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const resolvedArgs = task.resolveArgs ? task.resolveArgs(env) : task.args;
    if (resolvedArgs === null) {
      resolve({ name: task.name, code: 0, durationMs: 0, stdout: '', stderr: '' });
      return;
    }
    const spawnArgs = task.bin ? [require.resolve(task.bin), ...resolvedArgs] : resolvedArgs;
    const child = spawn(task.cmd, spawnArgs, {
      cwd: REPO_ROOT,
      env,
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
    const done = (code, signal, extraErr = '') =>
      resolve({
        name: task.name,
        code,
        signal,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr: `${stderr}${extraErr}`,
      });
    child.on('error', (error) => done(1, undefined, `${error.message}\n`));
    child.on('close', (code, signal) => done(code ?? (signal ? 1 : 0), signal));
  });

const selectActiveTasks = (tasks, env) => {
  const known = new Set(tasks.map((task) => task.name));
  const selected = parseSelectedTasks(env.ASHFOX_CI_STATIC_TASKS, known);
  const active = tasks.filter(
    (task) => (!selected || selected.has(task.name)) && (!task.when || task.when(env)),
  );
  for (const task of active) {
    for (const need of task.needs ?? []) {
      if (!known.has(need)) throw new Error(`${task.name} needs unknown task ${need}`);
    }
  }
  const dropped = new Set(tasks.filter((task) => !active.includes(task)).map((task) => task.name));
  return { active, dropped };
};

const failResult = (name, message) => ({
  name,
  code: 1,
  durationMs: 0,
  stdout: '',
  stderr: `${message}\n`,
});

const runTasks = async (tasks, env = process.env) => {
  const { active, dropped } = selectActiveTasks(tasks, env);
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
          results.push(failResult(task.name, 'dependency failed'));
          continue;
        }
        if (needs.some((status) => status !== 'passed')) {
          i += 1;
          continue;
        }
        pending.splice(i, 1);
        running += 1;
        runTask(task, env).then((result) => {
          running -= 1;
          state.set(task.name, result.code === 0 ? 'passed' : 'failed');
          results.push(result);
          pump();
        });
      }
      if (running > 0) return;
      for (const task of pending.splice(0))
        results.push(failResult(task.name, 'needs never passed'));
      resolve();
    };
    pump();
  });
  const ran = new Set(results.map((result) => result.name));
  for (const task of active) {
    if (!ran.has(task.name)) results.push(failResult(task.name, 'selected task never ran'));
  }
  return results;
};

const sortResults = (results) =>
  [...results].sort(
    (a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0) || a.name.localeCompare(b.name),
  );

const formatTaskSummary = (results) => {
  const sorted = sortResults(results);
  const totalMs = sorted.reduce((sum, entry) => sum + (entry.durationMs ?? 0), 0);
  const rows = sorted.map(
    (entry) => `| ${entry.name} | ${((entry.durationMs ?? 0) / 1000).toFixed(2)} | ${entry.code} |`,
  );
  return [
    '### Static tasks',
    '| Task | Duration (s) | Exit |',
    '|---|---:|---:|',
    ...rows,
    '',
    `**Total task wall time:** ${(totalMs / 1000).toFixed(2)} s (${sorted.length} tasks)`,
    '',
  ].join('\n');
};

const writeTaskTelemetry = (groupName, results, env = process.env) => {
  if (env.GITHUB_STEP_SUMMARY && groupName === 'static') {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${formatTaskSummary(results)}\n`, 'utf8');
  }
  if (!env.ASHFOX_STATIC_TIMINGS_OUT) return;
  const tasks = sortResults(results).map(({ name, durationMs = 0, code }) => ({
    name,
    durationMs,
    code,
  }));
  const totalDurationMs = tasks.reduce((sum, entry) => sum + entry.durationMs, 0);
  fs.mkdirSync(path.dirname(env.ASHFOX_STATIC_TIMINGS_OUT), { recursive: true });
  fs.writeFileSync(
    env.ASHFOX_STATIC_TIMINGS_OUT,
    `${JSON.stringify({ group: groupName, totalDurationMs, tasks }, null, 2)}\n`,
    'utf8',
  );
};

const runGroup = async (groupName) => {
  const tasks = GROUPS[groupName];
  if (!tasks) throw new Error(`Unknown check group "${groupName}"`);
  const results = await runTasks(tasks);
  writeTaskTelemetry(groupName, results);
  let failed = false;
  for (const res of results) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.code === 0) continue;
    failed = true;
    console.error(
      `[${res.name}] failed with exit ${res.code}${res.signal ? ` (${res.signal})` : ''}`,
    );
  }
  if (failed) process.exitCode = 1;
};

if (require.main === module) {
  runGroup(process.argv[2] || 'quality').catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({
  GROUPS,
  assertStaticTaskInputs,
  formatTaskSummary,
  parseSelectedTasks,
  runTasks,
});
