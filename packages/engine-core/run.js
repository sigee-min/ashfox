const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('../../scripts/tests/tsRegister');
const {
  discoverTests,
  parseShardSpec,
  requireTests,
  selectTests,
} = require('../../scripts/tests/discovery');
const { createTimingRecorder, poolSize, timingWeight } = require('../../scripts/tests/unitTimings');

const parseRunnerArgs = (argv) => {
  let shard = process.env.ASHFOX_TEST_SHARD || '';
  let jobs = process.env.ASHFOX_TEST_JOBS || '';
  let filter = '';
  let list = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') list = true;
    else if (arg === '--shard') shard = argv[++i] ?? '';
    else if (arg.startsWith('--shard=')) shard = arg.slice('--shard='.length);
    else if (arg === '--jobs') jobs = argv[++i] ?? '';
    else if (arg.startsWith('--jobs=')) jobs = arg.slice('--jobs='.length);
    else if (!arg.startsWith('-') && !filter) filter = arg;
    else if (arg !== '--') throw new Error(`Unexpected engine-core test argument: ${arg}`);
  }
  return {
    filter: filter || undefined,
    list,
    shard: shard ? parseShardSpec(shard) : undefined,
    jobs: poolSize(jobs),
  };
};

// Longest measured file first, so the pool's tail is the shortest files.
const orderTestsForLpt = (files, weight) =>
  [...files].sort((left, right) => weight(right) - weight(left));

// Async work is owned by one authority: a test file registers every promise in
// globalThis.__ashfoxEngineTestPromises. A bare top-level `run().catch(...)`
// escapes that registry, so the runner rejects it before running anything.
const UNREGISTERED_ASYNC_PATTERN = /^(?:void\s+)?[A-Za-z_$][\w$]*\(\)\s*\.(?:catch|then)\(/m;

const assertRegisteredAsync = (files) => {
  const offenders = files.filter((file) =>
    UNREGISTERED_ASYNC_PATTERN.test(fs.readFileSync(file, 'utf8')),
  );
  if (offenders.length > 0) {
    throw new Error(
      `Test files run async work outside globalThis.__ashfoxEngineTestPromises:\n${offenders.join('\n')}\n` +
        'Register the promise (`const pending = run(); globalThis.__ashfoxEngineTestPromises?.push(pending);`).',
    );
  }
};

const failedExitCode = () =>
  process.exitCode === undefined || process.exitCode === 0 ? null : process.exitCode;

const runChildWorker = () => {
  register();
  const { MeshoptEncoder, MeshoptDecoder } = require('meshoptimizer');
  process.on('message', async (msg) => {
    // Never force exit(0): disconnect and let pending work drain, so a late
    // failure still decides this worker's exit code.
    if (!msg || msg.type === 'exit') {
      process.disconnect();
      return;
    }
    if (msg.type !== 'run') return;
    globalThis.__ashfoxEngineTestPromises = [];
    // Fixture compile, load and wait time of this unit (tests/support/fixturecache.ts).
    globalThis.__ashfoxFixtureStats = { compileMs: 0, compileCpuMs: 0, waitMs: 0, loadMs: 0 };
    try {
      await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
      require(msg.file);
      await Promise.all(globalThis.__ashfoxEngineTestPromises);
      const code = failedExitCode();
      if (code !== null) throw new Error(`test set process.exitCode=${code}`);
      process.send({
        type: 'done',
        file: msg.file,
        ok: true,
        fixture: globalThis.__ashfoxFixtureStats,
      });
    } catch (error) {
      const detail = error && error.stack ? error.stack : String(error);
      process.exitCode = 1;
      process.send({ type: 'done', file: msg.file, ok: false, error: detail });
    }
  });
};

const runInProcess = async (selected) => {
  register();
  const { MeshoptEncoder, MeshoptDecoder } = require('meshoptimizer');
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  globalThis.__ashfoxEngineTestPromises = [];
  requireTests(selected);
  await Promise.all(globalThis.__ashfoxEngineTestPromises);
  const code = failedExitCode();
  if (code !== null) throw new Error(`engine-core tests set process.exitCode=${code}`);
};

const createPoolWorker = (state) => {
  const child = fork(__filename, [], {
    env: { ...process.env, ASHFOX_ENGINE_WORKER: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const ran = [];
  let current = null;
  let startedAt = 0;
  let out = '';
  let err = '';
  const flush = () => {
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    out = '';
    err = '';
  };
  child.stdout.on('data', (chunk) => {
    out += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    err += String(chunk);
  });
  const dispatchNext = () => {
    if (state.failed || state.queue.length === 0) {
      current = null;
      if (child.connected) child.send({ type: 'exit' });
      return;
    }
    current = state.queue.shift();
    ran.push(current);
    flush();
    startedAt = performance.now();
    child.send({ type: 'run', file: current });
  };
  child.on('message', (msg) => {
    if (!msg || msg.type !== 'done') return;
    current = null;
    flush();
    if (!msg.ok) {
      state.fail(new Error(`Test failed (${msg.file}):\n${msg.error}`));
      return;
    }
    state.recorder.unit(msg.file, performance.now() - startedAt, msg.fixture);
    state.completed += 1;
    dispatchNext();
  });
  child.on('close', (code, signal) => {
    flush();
    if (state.failed) return;
    if (current) {
      state.fail(new Error(`Test worker exited unexpectedly (${code}) during ${current}`));
    } else if (code !== 0) {
      state.fail(
        new Error(
          `Test worker exited with ${code ?? signal} after its files finished; ` +
            `a late async failure escaped the promise registry in one of:\n${ran.join('\n')}`,
        ),
      );
    } else state.workerClosed();
  });
  return { child, dispatchNext };
};

const runParallelPool = (selected, workerCount, weight, recorder) =>
  new Promise((resolve, reject) => {
    const queue = orderTestsForLpt(selected, weight);
    const workers = [];
    let closed = 0;
    const state = {
      queue,
      recorder,
      total: queue.length,
      completed: 0,
      failed: false,
      // Success needs every file done AND every worker drained with exit code 0.
      workerClosed: () => {
        closed += 1;
        if (closed < workers.length) return;
        if (state.completed === state.total) resolve();
        else state.fail(new Error(`Only ${state.completed}/${state.total} test files completed.`));
      },
      fail: (error) => {
        if (state.failed) return;
        state.failed = true;
        for (const w of workers) w.child.kill();
        reject(error);
      },
    };
    const count = Math.min(workerCount, queue.length);
    for (let i = 0; i < count; i += 1) workers.push(createPoolWorker(state));
    for (const worker of workers) worker.dispatchNext();
  });

// `--list` prints the repository-relative files a shard owns; CI proves shard coverage with it.
const printTestList = (files) => {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const relative = files.map((file) => path.relative(repoRoot, file).split(path.sep).join('/'));
  process.stdout.write(`${JSON.stringify(relative)}\n`);
};

const main = async () => {
  if (process.env.ASHFOX_ENGINE_WORKER === '1') {
    runChildWorker();
    return;
  }
  const testsDir = process.env.ASHFOX_ENGINE_TEST_DIR || path.join(__dirname, 'tests');
  const tests = discoverTests(testsDir);
  const weight = timingWeight('engine-core');
  const options = {
    ...parseRunnerArgs(process.argv.slice(2)),
    label: 'engine-core tests',
    listFile: process.env.ASHFOX_TEST_FILES || undefined,
    repoRoot: path.resolve(__dirname, '..', '..'),
    weight,
  };
  const selected = selectTests(tests, options);
  if (options.list) {
    printTestList(selected);
    return;
  }
  assertRegisteredAsync(selected);
  // One pool per runner sized to the CPUs; `--jobs 1` is the in-process debugging mode.
  const jobs = Math.min(options.jobs, selected.length);
  const recorder = createTimingRecorder('engine-core');
  if (options.jobs === 1) await runInProcess(selected);
  else await runParallelPool(selected, jobs, weight, recorder);
  recorder.write();
  const shardTag = options.listFile
    ? ` (listed: ${selected.length} files, ${jobs} workers)`
    : options.shard
      ? ` (shard ${options.shard.index}/${options.shard.total}: ${selected.length} files, ${jobs} workers)`
      : ` (${selected.length} files, ${jobs} workers)`;
  console.log(`engine-core tests ok${shardTag}`);
};

if (process.env.ASHFOX_ENGINE_WORKER === '1') {
  runChildWorker();
} else {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
