const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { register } = require('../../scripts/tests/tsRegister');
const {
  discoverTests,
  parseShardSpec,
  requireTests,
  selectTests,
} = require('../../scripts/tests/discovery');

const ENGINE_TEST_WEIGHTS = {
  'export/drawcallopt.test.ts': 45,
  'program/perfcache.test.ts': 22,
  'program/stdexport/compile.test.ts': 22,
  'program/lodparts.test.ts': 18,
  'program/structure.test.ts': 17,
  'project/directory.test.ts': 12,
  'program/worldgltf.test.ts': 12,
  'program/worldregions.test.ts': 12,
  'program/perfhotloop.test.ts': 11,
  'program/lod.test.ts': 8,
  'audit/handgrip.test.ts': 7,
  'audit/jointintegrity.test.ts': 6,
  'audit/calibration.test.ts': 6,
  'program/collideropt.test.ts': 6,
  'program/pbrprim.test.ts': 6,
};

const TESTS_DIR_SUFFIX = '/packages/engine-core/tests/';

const testWeight = (file) => {
  const normalized = file.replace(/\\/g, '/');
  const idx = normalized.indexOf(TESTS_DIR_SUFFIX);
  const rel =
    idx >= 0 ? normalized.slice(idx + TESTS_DIR_SUFFIX.length) : path.basename(normalized);
  if (Object.hasOwn(ENGINE_TEST_WEIGHTS, rel)) return ENGINE_TEST_WEIGHTS[rel];
  if (rel.startsWith('animation/') || rel.includes('world')) return 3;
  return 1;
};

const parseJobsValue = (raw) => {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid --jobs value "${raw}"; expected positive integer.`);
  }
  return value;
};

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
  const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  return {
    filter: filter || undefined,
    list,
    shard: shard ? parseShardSpec(shard) : undefined,
    jobs: jobs ? parseJobsValue(jobs) : Math.max(1, Math.min(4, cpuCount)),
  };
};

const orderTestsForLpt = (files) =>
  [...files].sort((left, right) => testWeight(right) - testWeight(left));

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
    try {
      await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
      require(msg.file);
      await Promise.all(globalThis.__ashfoxEngineTestPromises);
      const code = failedExitCode();
      if (code !== null) throw new Error(`test set process.exitCode=${code}`);
      process.send({ type: 'done', file: msg.file, ok: true });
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

const runParallelPool = (selected, workerCount) =>
  new Promise((resolve, reject) => {
    const queue = orderTestsForLpt(selected);
    const workers = [];
    let closed = 0;
    const state = {
      queue,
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
  const options = {
    ...parseRunnerArgs(process.argv.slice(2)),
    label: 'engine-core tests',
    weight: testWeight,
  };
  const selected = selectTests(tests, options);
  if (options.list) {
    printTestList(selected);
    return;
  }
  assertRegisteredAsync(selected);
  const jobs = Math.min(options.jobs, selected.length);
  if (jobs <= 1) await runInProcess(selected);
  else await runParallelPool(selected, jobs);
  const shardTag = options.shard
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
