const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('../../scripts/tests/tsRegister');
const { discoverTests, parseShardSpec, selectTests } = require('../../scripts/tests/discovery');
const { runParallelPool } = require('../../scripts/tests/pool');
const { createTimingRecorder, poolSize, timingWeight } = require('../../scripts/tests/unitTimings');

const CACHE_SCHEMA_VERSION = 'v3';

// Fingerprint the toolchain once before forking. Hashing it inside a fixture makes
// every compiler file a runtime data dependency of every test using that fixture.
const hashDirectoryTree = (dir, relBase, hash) => {
  if (!fs.existsSync(dir)) return;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      hashDirectoryTree(full, rel, hash);
    } else if (entry.isFile() && /\.(?:[cm]?js|tsx?|ashfox)$/.test(entry.name)) {
      hash.update(rel);
      hash.update('\0');
      hash.update(fs.readFileSync(full));
      hash.update('\0');
    }
  }
};

const compilerSourceHash = (root) => {
  const hash = crypto.createHash('sha256');
  hash.update(CACHE_SCHEMA_VERSION);
  hash.update('\0');
  for (const rel of [
    'packages/engine-core/src',
    'packages/audio-core/src',
    'packages/internal-contracts/src',
    'library/std',
  ]) {
    hashDirectoryTree(path.join(root, rel), rel, hash);
  }
  return hash.digest('hex');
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
  return {
    filter: filter || undefined,
    list,
    shard: shard ? parseShardSpec(shard) : undefined,
    jobs: poolSize(jobs),
  };
};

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

// Browser shims installed by a test (e.g. `globalThis.self` for GLTFLoader)
// must not leak into later files in the same pooled worker, where Three.js
// WebGLRenderer reads `typeof self !== 'undefined'` and expects
// `self.cancelAnimationFrame` on dispose.
const ISOLATED_GLOBALS = ['self', 'window', 'requestAnimationFrame', 'cancelAnimationFrame'];

const snapshotGlobals = () =>
  ISOLATED_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);

const restoreGlobals = (snapshot) => {
  for (const [key, descriptor] of snapshot) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
};

const runTestFile = async (file) => {
  const snapshot = snapshotGlobals();
  globalThis.__ashfoxEngineTestPromises = [];
  try {
    require(file);
    await Promise.all(globalThis.__ashfoxEngineTestPromises);
  } finally {
    restoreGlobals(snapshot);
  }
};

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
    // Fixture compile, load and wait time of this unit (tests/support/fixturecache.ts).
    globalThis.__ashfoxFixtureStats = { compileMs: 0, compileCpuMs: 0, waitMs: 0, loadMs: 0 };
    try {
      await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
      await runTestFile(msg.file);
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
  for (const file of selected) {
    await runTestFile(file);
    const code = failedExitCode();
    if (code !== null) throw new Error(`engine-core tests set process.exitCode=${code}`);
  }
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
  const {
    FIXTURE_CACHE_DIR_ENV,
    FIXTURE_COMPILER_HASH_ENV,
  } = require('./tests/support/fixturecache');
  if (process.env[FIXTURE_CACHE_DIR_ENV]) {
    process.env[FIXTURE_COMPILER_HASH_ENV] = compilerSourceHash(options.repoRoot);
  }
  // One pool per runner sized to the CPUs; `--jobs 1` is the in-process debugging mode.
  const jobs = Math.min(options.jobs, selected.length);
  const recorder = createTimingRecorder('engine-core');
  if (options.jobs === 1) await runInProcess(selected);
  else {
    await runParallelPool({
      tests: selected,
      workerCount: jobs,
      weight,
      recorder,
      unitLabel: 'test files',
      createWorker: createPoolWorker,
    });
  }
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
