'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { register } = require('../../scripts/tests/tsRegister');
const { discoverTests, parseShardSpec, selectTests } = require('../../scripts/tests/discovery');

const { createTimingRecorder, poolSize, timingWeight } = require('../../scripts/tests/unitTimings');

// Tests run in one persistent forked worker pool sized to the CPUs; `npm run typecheck`
// owns type checking.
const TIMEOUT_MS = 900_000;
const TESTS_PREFIX = path.join(__dirname, 'tests') + path.sep;
// Test workers build assets single-threaded (ASHFOX_JOBS=1) so the forked pool is the only
// fan-out. Files whose subject is the parallel asset-build pool set ASHFOX_JOBS to
// os.availableParallelism() themselves and each take their own LPT shard slot, so at most
// one nested pool runs per shard.
const POOL_SUBJECT_TESTS = new Set([
  'build.test.ts',
  'perfcaching.test.ts',
  'worldparallel.test.ts',
  'worldparallel2.test.ts',
]);
const isPoolSubject = (file) => POOL_SUBJECT_TESTS.has(path.basename(file));

/** Headless WebGL capture units: they need Chrome and run only in the `capture` profile. */
const CAPTURE_GROUP_FILES = require('./tests/integration/captureGroups.json');
const CAPTURE_TESTS = new Set(['capture.test.ts', 'treecapture.test.ts', 'forestcapture.test.ts']);
const isCapture = (file) => CAPTURE_TESTS.has(path.basename(file));

const profiles = {
  default: (file) => !isCapture(file),
  core: (file) => !isCapture(file) && path.basename(file) !== 'perfcaching.test.ts',
  perf: (file) => path.basename(file) === 'perfcaching.test.ts',
  packs: (file) => ['packs.test.ts', 'packaudio.test.ts'].includes(path.basename(file)),
  capture: isCapture,
};

/*
 * Capture units run one at a time: each `ashfox render` already fans world chunk export out
 * across every core, so parallel capture units oversubscribe the runner and starve each render.
 */
const PROFILE_JOBS = { capture: 1 };

const parseArgs = (argv) => {
  let profile = 'default';
  let shard = process.env.ASHFOX_TEST_SHARD || '';
  let jobs = process.env.ASHFOX_TEST_JOBS || '';
  let list = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') list = true;
    else if (arg === '--shard') shard = argv[++i] ?? '';
    else if (arg.startsWith('--shard=')) shard = arg.slice('--shard='.length);
    else if (arg === '--jobs') jobs = argv[++i] ?? '';
    else if (arg.startsWith('--jobs=')) jobs = arg.slice('--jobs='.length);
    else if (Object.hasOwn(profiles, arg)) profile = arg;
    else if (arg !== '--') {
      throw new Error(
        'Usage: node run.js [default|core|perf|packs|capture] [--shard i/n] [--jobs n] [--list]',
      );
    }
  }
  const resolvedJobs = jobs ? poolSize(jobs) : (PROFILE_JOBS[profile] ?? poolSize(jobs));
  return {
    profile,
    list,
    shard: shard ? parseShardSpec(shard) : undefined,
    jobs: resolvedJobs,
  };
};

const snapshotEnv = () => ({ ...process.env });

const restoreEnv = (snapshot) => {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(snapshot, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (process.env[key] !== value) process.env[key] = value;
  }
};

const snapshotGlobals = () =>
  new Map(Object.keys(globalThis).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

const restoreGlobals = (snapshot) => {
  for (const key of Object.keys(globalThis)) {
    if (!snapshot.has(key)) delete globalThis[key];
  }
  for (const [key, desc] of snapshot) {
    if (desc) Object.defineProperty(globalThis, key, desc);
  }
};

const clearTestRequireCache = (entryFile) => {
  delete require.cache[entryFile];
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(TESTS_PREFIX)) delete require.cache[key];
  }
};

const formatError = (err) => (err && err.stack ? err.stack : String(err));

const runWorkerTestFile = (file) => {
  const envSnapshot = snapshotEnv();
  const cwdSnapshot = process.cwd();
  const globalsSnapshot = snapshotGlobals();
  process.exitCode = 0;
  let settled = false;
  let failureError = null;
  const finish = () => {
    if (settled) return;
    settled = true;
    process.off('beforeExit', finish);
    process.off('uncaughtException', onError);
    process.off('unhandledRejection', onError);
    if (process.channel) process.channel.ref();
    const code = process.exitCode;
    process.exitCode = 0;
    restoreEnv(envSnapshot);
    if (process.cwd() !== cwdSnapshot) process.chdir(cwdSnapshot);
    restoreGlobals(globalsSnapshot);
    clearTestRequireCache(file);
    if (failureError) {
      process.send({
        type: 'done',
        file,
        ok: false,
        error: formatError(failureError),
      });
    } else if (code !== undefined && code !== 0) {
      process.send({
        type: 'done',
        file,
        ok: false,
        error: `test set process.exitCode=${code}`,
      });
    } else {
      process.send({ type: 'done', file, ok: true });
    }
  };
  const onError = (err) => {
    if (!failureError) failureError = err;
    finish();
  };
  process.once('beforeExit', finish);
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
  if (process.channel) process.channel.unref();
  try {
    require(file);
  } catch (err) {
    onError(err);
  }
};

const runChildWorker = () => {
  process.chdir(__dirname);
  register();
  process.on('message', (msg) => {
    if (!msg || msg.type === 'exit') {
      process.disconnect();
      return;
    }
    if (msg.type === 'run') runWorkerTestFile(msg.file);
  });
};

const createPoolWorker = (state, compileCacheDir) => {
  const child = fork(__filename, [], {
    cwd: __dirname,
    env: {
      ...process.env,
      ASHFOX_CLI_WORKER: '1',
      ASHFOX_JOBS: '1',
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCacheDir,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let current = null;
  let startedAt = 0;
  let output = '';
  let timer = null;
  const flush = () => {
    if (output) {
      process.stdout.write(output);
      output = '';
    }
  };
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  const dispatchNext = () => {
    if (state.failed || state.queue.length === 0) {
      current = null;
      if (child.connected) child.send({ type: 'exit' });
      return;
    }
    current = state.queue.shift();
    timer = setTimeout(() => {
      if (current) {
        const timedOut = current;
        current = null;
        flush();
        child.kill('SIGKILL');
        state.fail(new Error(`CLI test timed out (${path.relative(__dirname, timedOut)})`));
      }
    }, TIMEOUT_MS);
    startedAt = performance.now();
    child.send({ type: 'run', file: current });
  };
  child.on('message', (msg) => {
    if (!msg || msg.type !== 'done') return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const finished = current;
    current = null;
    flush();
    if (!msg.ok) {
      const rel = path.relative(__dirname, msg.file || finished || '');
      state.fail(new Error(`CLI test failed (${rel}):\n${msg.error}`));
      return;
    }
    state.recorder.unit(finished, performance.now() - startedAt);
    state.completed += 1;
    dispatchNext();
  });
  child.on('close', (code, signal) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    flush();
    if (state.failed) return;
    if (current) {
      const rel = path.relative(__dirname, current);
      state.fail(
        new Error(`CLI test failed (${rel}): exit ${code}${signal ? ` signal ${signal}` : ''}`),
      );
    } else if (code !== 0) {
      state.fail(new Error(`CLI test worker exited with ${code ?? signal}`));
    } else {
      state.workerClosed();
    }
  });
  return { child, dispatchNext };
};

const runParallelPool = (tests, workerCount, compileCacheDir, weight, recorder) =>
  new Promise((resolve, reject) => {
    const queue = [...tests].sort((left, right) => weight(right) - weight(left));
    const workers = [];
    let closed = 0;
    const state = {
      queue,
      recorder,
      total: queue.length,
      completed: 0,
      failed: false,
      workerClosed: () => {
        closed += 1;
        if (closed < workers.length) return;
        if (state.completed === state.total) resolve();
        else state.fail(new Error(`Only ${state.completed}/${state.total} CLI tests completed.`));
      },
      fail: (error) => {
        if (state.failed) return;
        state.failed = true;
        for (const w of workers) w.child.kill();
        reject(error);
      },
    };
    const count = Math.min(workerCount, queue.length);
    for (let i = 0; i < count; i += 1) workers.push(createPoolWorker(state, compileCacheDir));
    for (const worker of workers) worker.dispatchNext();
  });

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const weight = timingWeight('cli');
  const group = process.env.ASHFOX_CAPTURE_GROUP;
  let discovered = discoverTests(path.join(__dirname, 'tests')).filter(profiles[options.profile]);
  if (options.profile === 'capture' && group) {
    if (!Object.hasOwn(CAPTURE_GROUP_FILES, group)) {
      const expected = Object.keys(CAPTURE_GROUP_FILES).join('|');
      throw new Error(`Unknown ASHFOX_CAPTURE_GROUP "${group}"; expected ${expected}`);
    }
    const targetFile = CAPTURE_GROUP_FILES[group];
    discovered = discovered.filter((file) => path.basename(file) === targetFile);
  }
  const tests = selectTests(discovered, {
    shard: options.shard,
    weight,
    exclusive: isPoolSubject,
    label: `CLI ${options.profile} tests`,
    listFile: process.env.ASHFOX_TEST_FILES || undefined,
    repoRoot: path.resolve(__dirname, '..', '..'),
  });
  if (options.list) {
    // CI proves shard coverage from this repository-relative listing; nothing is built or run.
    const repoRoot = path.resolve(__dirname, '..', '..');
    const relative = tests.map((file) => path.relative(repoRoot, file).split(path.sep).join('/'));
    process.stdout.write(`${JSON.stringify(relative)}\n`);
    return;
  }
  const cliDistPath = path.join(__dirname, 'dist/ashfox.cjs');
  if (process.env.ASHFOX_CLI_PREBUILT !== '1' || !fs.existsSync(cliDistPath)) {
    require('./build');
  }
  const compileCacheDir =
    process.env.NODE_COMPILE_CACHE || path.join(os.tmpdir(), 'ashfox-v8-compile-cache');
  // A capture group runs one capture file, so its unit is `<file>#<group>`.
  const recorder = createTimingRecorder('cli', group ? `#${group}` : '');
  if (tests.length > 0) {
    await runParallelPool(tests, options.jobs, compileCacheDir, weight, recorder);
  }
  recorder.write();
  const workers = Math.min(options.jobs, tests.length);
  console.log(`CLI ${options.profile} tests ok (${tests.length} files, ${workers} workers)`);
};

if (process.env.ASHFOX_CLI_WORKER === '1') {
  runChildWorker();
} else {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
