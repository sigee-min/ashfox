'use strict';

const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { discoverTests, parseShardSpec, selectTests } = require('../../scripts/tests/discovery');

// Tests run as isolated processes in a bounded pool; `npm run typecheck` owns type checking.
const HEAVY_TEST_PATTERN = /structure|world|docs|configuration|sound|packaudio|onboarding/;
const TIMEOUT_MS = 900_000;

const profiles = {
  default: (file) => path.basename(file) !== 'capture.test.ts',
  core: (file) =>
    path.basename(file) !== 'capture.test.ts' && path.basename(file) !== 'perfcaching.test.ts',
  perf: (file) => path.basename(file) === 'perfcaching.test.ts',
  packs: (file) => ['packs.test.ts', 'packaudio.test.ts'].includes(path.basename(file)),
  capture: (file) => path.basename(file) === 'capture.test.ts',
};

const parseArgs = (argv) => {
  let profile = 'default';
  let shard = process.env.ASHFOX_TEST_SHARD || '';
  let jobs = process.env.ASHFOX_TEST_JOBS || '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--shard') shard = argv[++i] ?? '';
    else if (arg === '--jobs') jobs = argv[++i] ?? '';
    else if (Object.hasOwn(profiles, arg)) profile = arg;
    else if (arg !== '--') {
      throw new Error(
        'Usage: node run.js [default|core|perf|packs|capture] [--shard i/n] [--jobs n]',
      );
    }
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  // CLI builds use about two cores each, so half the cores keeps every build within its 120s budget.
  const jobCount = jobs ? Number(jobs) : Math.max(1, Math.min(4, Math.floor(cpus / 2)));
  if (!Number.isInteger(jobCount) || jobCount < 1) throw new Error(`Invalid --jobs value: ${jobs}`);
  return { profile, shard: shard ? parseShardSpec(shard) : undefined, jobs: jobCount };
};

const runFile = (file) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['-r', 'ts-node/register', file], {
      cwd: __dirname,
      env: {
        ...process.env,
        TS_NODE_PROJECT: path.resolve(__dirname, '../../config/tsconfig.tests.json'),
        TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS' }),
        TS_NODE_TRANSPILE_ONLY: 'true',
      },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ file, ok: code === 0, code, signal, output });
    });
  });

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  const tests = selectTests(
    discoverTests(path.join(__dirname, 'tests')).filter(profiles[options.profile]),
    { shard: options.shard, label: `CLI ${options.profile} tests` },
  );
  require('./build');
  const queue = [
    ...tests.filter((file) => HEAVY_TEST_PATTERN.test(path.basename(file))),
    ...tests.filter((file) => !HEAVY_TEST_PATTERN.test(path.basename(file))),
  ];
  const failures = [];
  const worker = async () => {
    while (queue.length > 0 && failures.length === 0) {
      const result = await runFile(queue.shift());
      process.stdout.write(result.output);
      if (!result.ok) failures.push(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.jobs, queue.length) }, worker));
  for (const failure of failures) {
    console.error(
      `CLI test failed (${path.relative(__dirname, failure.file)}): exit ${failure.code}${failure.signal ? ` signal ${failure.signal}` : ''}`,
    );
  }
  if (failures.length > 0) process.exitCode = 1;
  else
    console.log(`CLI ${options.profile} tests ok (${tests.length} files, ${options.jobs} workers)`);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
