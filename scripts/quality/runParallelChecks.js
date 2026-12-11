'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { poolSize } = require('../tests/unitTimings');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PRETTIER_IGNORE = 'config/.prettierignore';
const PRETTIER_SCOPE_FILES = Object.freeze([
  'config/prettier.config.js',
  PRETTIER_IGNORE,
  'config/development-manifest.json',
  'package.json',
  'package-lock.json',
]);
// The checked-in ignore file uses unanchored literal directories. Reject any new
// syntax we cannot model so detection falls back to full scope, never under-selects.
const prettierFilePattern = () => {
  const dirs = fs
    .readFileSync(path.join(REPO_ROOT, PRETTIER_IGNORE), 'utf8')
    .split(/\r?\n/u)
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const match = /^(?:\*\*\/([\w.-]+(?:\/[\w.-]+)*)|([\w.-]+))\/$/u.exec(line);
      if (!match) throw new Error(`Unsupported Prettier directory ignore: ${line}`);
      return (match[1] ?? match[2]).replaceAll('.', '\\.');
    });
  const excluded = dirs.length ? `(?!(?:.*/)?(?:${dirs.join('|')})/)` : '';
  return new RegExp(
    `^${excluded}(?:apps|packages|scripts|config)/.+\\.(?:ts|tsx|js|mjs|cjs)$`,
    'u',
  );
};
const TS_FILE_RE = /\.(?:ts|mts|cts|tsx)$/u;
const w = (s) => s.split(' ');
const q = (s) => w(s).map((name) => `scripts/quality/${name}`);
const f = (...files) => ({ files });
const qf = (s) => ({ files: q(s) });
const t = (...tracks) => ({ tracks });
const M = Object.freeze(
  w('config/development-manifest.json config/development-manifest.schema.json'),
);
const MANIFEST_PREFIX = 'scripts/quality/manifest/';
const UNIT_TIMINGS = 'scripts/tests/unitTimings.js';
const TS_REGISTER = 'scripts/tests/tsRegister.js';
const pf = (prefixes, files) => ({ prefixes, files });
const mf = (...files) => pf([MANIFEST_PREFIX], [...files, ...M]);
const mq = (s, ...extra) => mf(...q(s), ...extra);
const qu = (s) => f(...q(s), UNIT_TIMINGS);
const pre = (s) => w(s).map((name) => `scripts/preview/${name}`);
const rel = (s) => w(s).map((name) => `scripts/release/${name}`);
const doc = (s) => ({
  tracks: ['docs'],
  prefixes: ['skills/ashfox/'],
  files: [...q(s), TS_REGISTER],
});
const sdk = (s = '') => ({ tracks: ['engine'], files: [...SDK_FILES, ...(s ? q(s) : [])] });

const resolvePrettierArgs = (baseArgs) => (env) => {
  const raw = env.ASHFOX_CI_STATIC_TASKS;
  if (!raw || raw === 'all' || env.ASHFOX_CI_PRETTIER_ALL === 'true') return baseArgs;
  if (!env.ASHFOX_CI_CHANGED_FILES) return baseArgs;
  const changed = JSON.parse(env.ASHFOX_CI_CHANGED_FILES);
  if (!Array.isArray(changed)) return baseArgs;
  const pattern = prettierFilePattern();
  const matching = changed.filter((file) => pattern.test(file));
  if (matching.length === 0) return null;
  const targets = matching.filter((file) => fs.existsSync(path.join(REPO_ROOT, file)));
  return targets.length === 0
    ? { skip: 'deleted-only-inputs' }
    : [...baseArgs.slice(0, -1), ...targets];
};

const resolveTscArgs = (baseArgs, buildInfoName) => (env) => {
  const dir = env.ASHFOX_TSBUILDINFO_DIR;
  if (!dir) return baseArgs;
  fs.mkdirSync(dir, { recursive: true });
  return [...baseArgs, '--incremental', '--tsBuildInfoFile', path.join(dir, buildInfoName)];
};

const PRETTIER_ARGS = Object.freeze(
  w(
    '--config config/prettier.config.js --ignore-path config/.prettierignore --check {apps,packages,scripts,config}/**/*.{ts,tsx,js,mjs,cjs}',
  ),
);
const TSC_MAIN_ARGS = Object.freeze(['-p', 'tsconfig.json', '--noEmit']);
const TSC_TESTS_ARGS = Object.freeze(['-p', 'config/tsconfig.tests.json', '--noEmit']);
// Keep executable paths literal so the deadcode gate can discover runner entrypoints.
const node = (name, file, extra = {}) => ({ name, cmd: process.execPath, args: [file], ...extra });
const bin = (name, tool, args, resolveArgs) => ({
  name,
  cmd: process.execPath,
  bin: tool,
  args: [...args],
  resolveArgs,
});

const BASE_GROUPS = Object.freeze({
  quality: [
    bin('prettier', 'prettier/bin/prettier.cjs', PRETTIER_ARGS, resolvePrettierArgs(PRETTIER_ARGS)),
    bin(
      'tsc:main',
      'typescript/bin/tsc',
      TSC_MAIN_ARGS,
      resolveTscArgs(TSC_MAIN_ARGS, 'main.tsbuildinfo'),
    ),
    bin(
      'tsc:tests',
      'typescript/bin/tsc',
      TSC_TESTS_ARGS,
      resolveTscArgs(TSC_TESTS_ARGS, 'tests.tsbuildinfo'),
    ),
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
  'architecture.js layout.js fitness.js sourceSizeRatchet.js source-size-baseline.json repositoryPolicyGate.js moduleGraph.js',
);
const CTX_FILES = q('workspaceContext.js astCache.js moduleGraph.js');
const DC_BASE = [
  'config/tsconfig.deadcode.json',
  ...q('deadcode.js deadcodeAst.js deadcodeReach.js deadcodeScope.js'),
  ...CTX_FILES,
];
const SDK_FILES = q('sdkParity.js sdkParitySources.js sdkParitySpec.js');
const CHECK_FILES = [...q('check.js patterns.js repositoryPolicyGate.js'), ...CTX_FILES];
const REL_BASE = [...rel('validate.js stable.js instructions.js'), ...M];
const COMP_BASE = [...q('complexity.js complexity-baseline.json'), ...CTX_FILES];
const COMP_ROOTS = w(
  'apps/cli/src/ packages/asset-build/src/ packages/audio-core/src/ packages/engine-core/src/ packages/render-core/src/',
);
const ZL_ROOTS = w('apps/ packages/ library/ showcase/ docs/ skills/ashfox/ scripts/landing/');
const ARCH_ALL = [...ARCH_FILES, ...CTX_FILES];

/** Per-task declared inputs for `static`; `classifyCiChanges.mjs` is the sole evaluator. */
const STATIC_INPUTS = Object.freeze({
  prettier: {
    get patterns() {
      return [prettierFilePattern()];
    },
    files: PRETTIER_SCOPE_FILES,
  },
  'tsc:main': { patterns: [TS_FILE_RE], files: ['tsconfig.json', 'config/tsconfig.json'] },
  'tsc:tests': { patterns: [TS_FILE_RE], files: ['tsconfig.json', 'config/tsconfig.tests.json'] },
  doctest: doc('doctest.js'),
  'doctest:test': doc('doctest.js doctest.test.js'),
  'tests:test': { prefixes: ['scripts/tests/'] },
  complexity: pf([...COMP_ROOTS, MANIFEST_PREFIX], [...COMP_BASE, ...M]),
  'complexity:test': mq('complexity.test.js', ...COMP_BASE),
  architecture: pf(w('apps/ packages/ scripts/ library/ showcase/'), [...ARCH_ALL, ...M]),
  'architecture:test': mq('architecture.test.js', ...ARCH_ALL),
  manifest: mf(),
  'manifest:test': mq('runParallelChecks.js', UNIT_TIMINGS),
  check: pf([...w('apps/ packages/ library/sdk/three/'), MANIFEST_PREFIX], [...CHECK_FILES, ...M]),
  'check:test': mq('check.test.js fitness.js', ...CHECK_FILES, 'config/prettier.config.js'),
  scriptArch: pf(w('scripts/ apps/'), [...q('scriptArchitecture.js'), ...M]),
  'scriptArch:test': f(...q('scriptArchitecture.js scriptArchitecture.test.js'), ...M),
  commit: { alwaysOnPr: true, ...mq('commitConvention.js') },
  'commit:test': mq('commitConvention.js commitConvention.test.js'),
  'prCheck:test': mq('prCheck.js prCheck.test.js commitConvention.js'),
  'ciClassify:test': qu('classifyCiChanges.mjs classifyCiChanges.test.mjs runParallelChecks.js'),
  'previewGate:test': f(
    ...pre('prPreviewGate.mjs prPreviewGate.test.mjs'),
    ...q('classifyCiChanges.mjs'),
  ),
  'previewPublish:test': f(...pre('prPreviewPublish.mjs prPreviewPublish.test.mjs')),
  'ciShardPlan:test': qu(
    'ciShardPlan.mjs ciShardPlan.test.mjs ciTestJob.mjs ciWorkflow.mjs runParallelChecks.js',
  ),
  'ciTimings:test': qu('ciTimings.mjs ciTimings.test.mjs classifyCiChanges.mjs'),
  'ciWorkflow:test': qu(
    'ciWorkflow.mjs ciWorkflow.test.mjs classifyCiChanges.mjs runParallelChecks.js',
  ),
  'ciCpuMeter:test': qu('ciCpuMeter.mjs ciCpuMeter.test.mjs runParallelChecks.js'),
  zeroLegacy: pf(ZL_ROOTS, [
    ...q('zeroLegacy.js retiredRegistry.js astCache.js'),
    'README.md',
    ...M,
  ]),
  'zeroLegacy:test': qf('zeroLegacy.js zeroLegacy.test.js retiredRegistry.js astCache.js'),
  sdkParity: sdk(),
  'sdkParity:test': sdk('sdkParity.test.js'),
  'sdkParityEmitted:test': sdk('sdkParityEmitted.test.js'),
  deadcode: pf(w('apps/ packages/ library/sdk/ scripts/'), [
    ...DC_BASE,
    ...M,
    ...q('runParallelChecks.js'),
  ]),
  'deadcode:test': mq('deadcode.test.js', ...DC_BASE),
  audit: {
    files: ['package.json', 'package-lock.json', ...q('audit.js')],
    patterns: [/^(?:apps|packages)\/[^/]+\/package\.json$/u],
  },
  'release:validate': pf(['scripts/release/', MANIFEST_PREFIX], ['package.json', ...M]),
  'release:validate:test': mf(...REL_BASE, ...rel('validate.test.js')),
  'release:publish:test': mf(...REL_BASE, ...rel('publish.js publish.test.js artifacts.js')),
  'release:stable:test': mf(...REL_BASE, ...rel('stable.test.js promote.js artifacts.js')),
  'test:skill': { tracks: ['cli'], prefixes: w('scripts/skill/ skills/') },
  'pr-check': { alwaysOnPr: true, ...mq('prCheck.js commitConvention.js') },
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

const docsSkip = (env) => (env.ASHFOX_DOCS_DELIVERY_HIT === 'true' ? 'cache-hit' : null);
const prSkip = (env) => (env.GITHUB_EVENT_NAME !== 'pull_request' ? 'event-not-applicable' : null);

/** Every static and site gate in one pool; each task declares its own inputs. */
const STATIC = Object.freeze(
  [
    node('docs:build', 'scripts/docs/build.js', { skipReason: docsSkip, inputs: t('docs') }),
    node('site:build', 'apps/site/scripts/build.mjs', { needs: ['docs:build'], inputs: t('site') }),
    node('docs:test', 'scripts/docs/test.js', { needs: ['docs:build'], inputs: t('docs') }),
    ...BASE_GROUPS.deadcode,
    ...BASE_GROUPS.quality,
    node('audit', 'scripts/quality/audit.js'),
    ...BASE_GROUPS.release,
    node('test:skill', 'scripts/skill/test.js'),
    node('pr-check', 'scripts/quality/prCheck.js', { skipReason: prSkip }),
    node('audio-core:test', 'packages/audio-core/run.js', { inputs: t('sound') }),
    node('release:sound', 'scripts/release/sound.js', { inputs: t('sound') }),
    ...SITE_CHECKS,
  ].map((task) => (task.inputs ? task : { ...task, inputs: STATIC_INPUTS[task.name] })),
);

const hasDeclaredInput = (inputs) =>
  Boolean(
    inputs &&
    w('tracks prefixes files patterns').some(
      (k) => Array.isArray(inputs[k]) && inputs[k].length > 0,
    ),
  );

const assertStaticTaskInputs = (tasks = STATIC) => {
  const missing = tasks.filter((task) => !hasDeclaredInput(task.inputs)).map((task) => task.name);
  if (missing.length > 0)
    throw new Error(`STATIC task(s) missing declared inputs: ${missing.join(', ')}`);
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
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))
    throw new Error('ASHFOX_CI_STATIC_TASKS must be "all" or a JSON array of task names');
  const unknown = parsed.filter((name) => !known.has(name));
  if (unknown.length > 0)
    throw new Error(`ASHFOX_CI_STATIC_TASKS names unknown task(s): ${unknown.join(', ')}`);
  return new Set(parsed);
};

const makeResult = (name, status, code, extra = {}) => ({
  name,
  status,
  code,
  durationMs: 0,
  stdout: '',
  stderr: '',
  ...extra,
});
const skipResult = (name, skipReason) => makeResult(name, 'skipped', 0, { skipReason });
const failResult = (name, message) => makeResult(name, 'failed', 1, { stderr: `${message}\n` });

const resolveCommandArgs = (task, env) => {
  try {
    return { args: task.resolveArgs ? task.resolveArgs(env) : task.args };
  } catch (error) {
    return { error: `argument resolution failed: ${error.message}` };
  }
};

const runTask = (task, env = process.env) =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const { args, error } = resolveCommandArgs(task, env);
    if (error) return resolve(failResult(task.name, error));
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      return resolve(
        typeof args.skip === 'string' && args.skip.length > 0
          ? skipResult(task.name, args.skip)
          : failResult(task.name, 'task argument resolution returned invalid skip'),
      );
    }
    if (!Array.isArray(args)) {
      return resolve(failResult(task.name, 'task argument resolution returned no command'));
    }
    const spawnArgs = task.bin ? [require.resolve(task.bin), ...args] : args;
    const child = spawn(task.cmd, spawnArgs, {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    const done = (code, signal, extraErr = '') =>
      resolve(
        makeResult(task.name, code === 0 ? 'passed' : 'failed', code, {
          signal,
          durationMs: Date.now() - startedAt,
          stdout,
          stderr: `${stderr}${extraErr}`,
        }),
      );
    child.on('error', (err) => done(1, undefined, `${err.message}\n`));
    child.on('close', (code, signal) => done(code ?? (signal ? 1 : 0), signal));
  });

const selectActiveTasks = (tasks, env) => {
  const known = new Set(tasks.map((task) => task.name));
  const selected = parseSelectedTasks(env.ASHFOX_CI_STATIC_TASKS, known);
  const expected = [];
  const active = [];
  const skipped = new Map();
  const dropped = new Set();
  for (const task of tasks) {
    if (selected && !selected.has(task.name)) continue;
    if (task.when && !task.when(env)) {
      dropped.add(task.name);
      continue;
    }
    expected.push(task.name);
    const reason = task.skipReason ? task.skipReason(env) : null;
    if (reason) skipped.set(task.name, reason);
    else active.push(task);
  }
  const activeNames = new Set(active.map((task) => task.name));
  for (const task of active) {
    for (const need of task.needs ?? []) {
      if (!known.has(need)) throw new Error(`${task.name} needs unknown task ${need}`);
      if (!activeNames.has(need) && !dropped.has(need) && skipped.get(need) !== 'cache-hit') {
        throw new Error(`${task.name} requires missing prerequisite ${need}`);
      }
    }
  }
  return { expected, active, skipped, dropped };
};

const runTasks = async (tasks, env = process.env, execTask = runTask) => {
  const { expected, active, skipped, dropped } = selectActiveTasks(tasks, env);
  const state = new Map([
    ...[...dropped].map((name) => [name, 'passed']),
    ...[...skipped].map(([name, reason]) => [name, reason === 'cache-hit' ? 'passed' : 'skipped']),
  ]);
  const results = [...skipped].map(([name, reason]) => skipResult(name, reason));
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
        Promise.resolve(execTask(task, env)).then((result) => {
          running -= 1;
          const recorded =
            result && typeof result.code === 'number'
              ? result
              : failResult(task.name, 'selected task never ran');
          state.set(task.name, recorded.code === 0 ? 'passed' : 'failed');
          results.push(recorded);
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
  const recorded = new Map(results.map((result) => [result.name, result]));
  for (const name of expected) {
    const entry = recorded.get(name);
    if (!entry) results.push(failResult(name, 'selected task never ran'));
    else if (entry.status === 'skipped' && !entry.skipReason) {
      results.push(failResult(name, 'selected task skipped without reason'));
    }
  }
  return results;
};

const sortResults = (results) =>
  [...results].sort(
    (a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0) || a.name.localeCompare(b.name),
  );

const formatStatus = (e) =>
  e.status === 'skipped'
    ? `skipped (${e.skipReason || 'unspecified'})`
    : e.status || (e.code === 0 ? 'passed' : 'failed');

const formatTaskSummary = (results) => {
  const sorted = sortResults(results);
  const totalMs = sorted.reduce((sum, e) => sum + (e.durationMs ?? 0), 0);
  const rows = sorted.map(
    (e) =>
      `| ${e.name} | ${formatStatus(e)} | ${((e.durationMs ?? 0) / 1000).toFixed(2)} | ${e.code} |`,
  );
  return [
    '### Static tasks\n| Task | Status | Duration (s) | Exit |\n|---|---|---:|---:|',
    ...rows,
    `\n**Total task wall time:** ${(totalMs / 1000).toFixed(2)} s (${sorted.length} tasks)\n`,
  ].join('\n');
};

const writeTaskTelemetry = (groupName, results, env = process.env) => {
  if (env.GITHUB_STEP_SUMMARY && groupName === 'static')
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${formatTaskSummary(results)}\n`, 'utf8');
  if (!env.ASHFOX_STATIC_TIMINGS_OUT) return;
  const tasks = sortResults(results).map(({ name, status, skipReason, durationMs = 0, code }) => ({
    name,
    status: status || (code === 0 ? 'passed' : 'failed'),
    ...(skipReason ? { skipReason } : {}),
    durationMs,
    code,
  }));
  const totalDurationMs = tasks.reduce((sum, e) => sum + e.durationMs, 0);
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
  runGroup(process.argv[2] || 'quality').catch((err) => {
    console.error(err);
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
