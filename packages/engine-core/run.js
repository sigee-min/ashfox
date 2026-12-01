process.env.DISABLE_V8_COMPILE_CACHE = process.env.DISABLE_V8_COMPILE_CACHE || '1';

const { fork } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { register } = require('ts-node');
const {
  discoverTests,
  parseShardSpec,
  requireTests,
  selectTests,
} = require('../../scripts/tests/discovery');

const HEAVY_TEST_PATTERN =
  /perfcache|perfhotloop|directory|portable|lod|structure|world|drawcall|collider|intcull/;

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
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--shard') shard = argv[++i] ?? '';
    else if (arg.startsWith('--shard=')) shard = arg.slice('--shard='.length);
    else if (arg === '--jobs') jobs = argv[++i] ?? '';
    else if (arg.startsWith('--jobs=')) jobs = arg.slice('--jobs='.length);
    else if (!arg.startsWith('-') && !filter) filter = arg;
    else if (arg !== '--') throw new Error(`Unexpected engine-core test argument: ${arg}`);
  }
  const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  return {
    filter: filter || undefined,
    shard: shard ? parseShardSpec(shard) : undefined,
    jobs: jobs ? parseJobsValue(jobs) : Math.max(1, Math.min(4, cpuCount)),
  };
};

const orderTestsForLpt = (files) => [
  ...files.filter((file) => HEAVY_TEST_PATTERN.test(file)),
  ...files.filter((file) => !HEAVY_TEST_PATTERN.test(file)),
];

const runChildWorker = () => {
  register({ transpileOnly: true, compilerOptions: { module: 'CommonJS' } });
  process.on('message', async (msg) => {
    if (!msg || msg.type === 'exit') process.exit(0);
    if (msg.type !== 'run') return;
    globalThis.__ashfoxEngineTestPromises = [];
    try {
      require(msg.file);
      await Promise.all(globalThis.__ashfoxEngineTestPromises);
      process.send({ type: 'done', file: msg.file, ok: true });
    } catch (error) {
      const detail = error && error.stack ? error.stack : String(error);
      process.send({ type: 'done', file: msg.file, ok: false, error: detail });
      process.exitCode = 1;
    }
  });
};

const runInProcess = async (selected) => {
  register({ transpileOnly: true, compilerOptions: { module: 'CommonJS' } });
  globalThis.__ashfoxEngineTestPromises = [];
  requireTests(selected);
  await Promise.all(globalThis.__ashfoxEngineTestPromises);
};

const createPoolWorker = (state) => {
  const child = fork(__filename, [], {
    env: { ...process.env, ASHFOX_ENGINE_WORKER: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let current = null;
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => {
    out += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    err += String(chunk);
  });
  const dispatchNext = () => {
    if (state.failed || state.queue.length === 0) {
      current = null;
      child.send({ type: 'exit' });
      return;
    }
    current = state.queue.shift();
    out = '';
    err = '';
    child.send({ type: 'run', file: current });
  };
  child.on('message', (msg) => {
    if (!msg || msg.type !== 'done') return;
    current = null;
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    if (!msg.ok) {
      state.fail(new Error(`Test failed (${msg.file}):\n${msg.error}`));
      return;
    }
    state.completed += 1;
    if (state.completed === state.total) state.succeed();
    else dispatchNext();
  });
  child.on('exit', (code) => {
    if (!current || state.failed) return;
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    state.fail(new Error(`Test worker exited unexpectedly (${code}) during ${current}`));
  });
  return { child, dispatchNext };
};

const runParallelPool = (selected, workerCount) =>
  new Promise((resolve, reject) => {
    const queue = orderTestsForLpt(selected);
    const workers = [];
    const state = {
      queue,
      total: queue.length,
      completed: 0,
      failed: false,
      succeed: () => {
        for (const w of workers) {
          if (w.child.connected) w.child.send({ type: 'exit' });
        }
        resolve();
      },
      fail: (error) => {
        if (state.failed) return;
        state.failed = true;
        for (const w of workers) w.child.kill();
        reject(error);
      },
    };
    const count = Math.min(workerCount, queue.length);
    for (let i = 0; i < count; i += 1) {
      const worker = createPoolWorker(state);
      workers.push(worker);
      worker.dispatchNext();
    }
  });

const main = async () => {
  if (process.env.ASHFOX_ENGINE_WORKER === '1') {
    runChildWorker();
    return;
  }
  const testsDir = path.join(__dirname, 'tests');
  const tests = discoverTests(testsDir);
  const options = { ...parseRunnerArgs(process.argv.slice(2)), label: 'engine-core tests' };
  const selected = selectTests(tests, options);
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
