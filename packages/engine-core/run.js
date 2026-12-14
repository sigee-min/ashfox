const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('../../scripts/tests/tsRegister');
const { discoverTests, parseShardSpec, selectTests } = require('../../scripts/tests/discovery');
const { prepareFixtureCompilerHash } = require('../../scripts/tests/fixtureCompiler');
const { runParallelPool, monitor, serve, detached } = require('../../scripts/tests/pool');
const { poolSize } = require('../../scripts/tests/poolSize');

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

const runChildWorker = async () => {
  register();
  const { MeshoptEncoder, MeshoptDecoder } = require('meshoptimizer');
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  serve(async (file) => {
    globalThis.__ashfoxFixtureStats = { compileMs: 0, compileCpuMs: 0, waitMs: 0, loadMs: 0 };
    await runTestFile(file);
    const code = failedExitCode();
    if (code !== null) throw new Error(`test set process.exitCode=${code}`);
    return globalThis.__ashfoxFixtureStats;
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
    detached,
    env: { ...process.env, ASHFOX_ENGINE_WORKER: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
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
  return monitor(child, state, flush);
};

// `--list` prints the repository-relative files a shard owns; CI proves shard coverage with it.
const printTestList = (files) => {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const relative = files.map((file) => path.relative(repoRoot, file).split(path.sep).join('/'));
  process.stdout.write(`${JSON.stringify(relative)}\n`);
};

const main = async () => {
  const testsDir = process.env.ASHFOX_ENGINE_TEST_DIR || path.join(__dirname, 'tests');
  const tests = discoverTests(testsDir);
  const options = {
    ...parseRunnerArgs(process.argv.slice(2)),
    label: 'engine-core tests',
    listFile: process.env.ASHFOX_TEST_FILES || undefined,
    repoRoot: path.resolve(__dirname, '..', '..'),
    tier: process.env.ASHFOX_TEST_TIER,
  };
  const selected = selectTests(tests, options);
  if (options.list) {
    printTestList(selected);
    return;
  }
  assertRegisteredAsync(selected);
  prepareFixtureCompilerHash();
  // Local single-worker debugging runs in-process. CI always supervises file deadlines.
  const jobs = Math.min(options.jobs, selected.length);
  if (options.jobs === 1 && !process.env.ASHFOX_TEST_TIER) await runInProcess(selected);
  else {
    const run = (tests) =>
      runParallelPool({
        tests,
        workerCount: Math.min(jobs, tests.length),
        unitLabel: 'test files',
        createWorker: createPoolWorker,
      });
    // The streetwall build used 89.5 CPU seconds on hosted main. Keep its hash
    // assignment but give it a fresh worker without concurrent world builds.
    const heavy = path.join(testsDir, 'program', 'streetwall.test.ts');
    if (options.tier === 'standard' && selected.includes(heavy)) {
      console.log('Isolating streetwall before the shared pool', {
        jobs,
        cpus: require('node:os').availableParallelism(),
      });
      await run([heavy]);
      const rest = selected.filter((file) => file !== heavy);
      if (rest.length) await run(rest);
    } else await run(selected);
  }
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
