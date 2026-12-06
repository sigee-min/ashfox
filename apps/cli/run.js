'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { discoverTests, parseShardSpec, selectTests } = require('../../scripts/tests/discovery');

// Tests run as isolated processes in a bounded pool; `npm run typecheck` owns type checking.
const CLI_TEST_WEIGHTS = {
  'world.test.ts': 100,
  'structure.test.ts': 63,
  'librarysearch.test.ts': 30,
  'worldparallel.test.ts': 23,
  'docs.test.ts': 21,
  'configuration.test.ts': 18,
  'exports.test.ts': 16,
  'cuelinker.test.ts': 13,
  'sound.test.ts': 12,
  'devloop.test.ts': 12,
  'build.test.ts': 11,
  'libdocs.test.ts': 10,
  'packaudio.test.ts': 10,
  'vfxcurve.test.ts': 10,
  'onboarding.test.ts': 9,
  'standalone.test.ts': 9,
  'vfxblend.test.ts': 9,
  'dxdev.test.ts': 9,
  'audit.test.ts': 9,
  'sdkrealworld.test.ts': 7,
  'game.test.ts': 7,
  'sourcediag.test.ts': 7,
  'minecraft.test.ts': 7,
  'devmemo.test.ts': 6,
  'packs.test.ts': 6,
};
const cliTestWeight = (file) => CLI_TEST_WEIGHTS[path.basename(file)] ?? 4;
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
    else if (arg.startsWith('--shard=')) shard = arg.slice('--shard='.length);
    else if (arg === '--jobs') jobs = argv[++i] ?? '';
    else if (arg.startsWith('--jobs=')) jobs = arg.slice('--jobs='.length);
    else if (Object.hasOwn(profiles, arg)) profile = arg;
    else if (arg !== '--') {
      throw new Error(
        'Usage: node run.js [default|core|perf|packs|capture] [--shard i/n] [--jobs n]',
      );
    }
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  const jobCount = jobs ? Number(jobs) : Math.max(2, Math.min(4, cpus));
  if (!Number.isInteger(jobCount) || jobCount < 1) throw new Error(`Invalid --jobs value: ${jobs}`);
  return { profile, shard: shard ? parseShardSpec(shard) : undefined, jobs: jobCount };
};

const TS_REGISTER_PATH = path.resolve(__dirname, '../../scripts/tests/tsRegister.js');

const runFile = (file, compileCacheDir) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['-r', TS_REGISTER_PATH, file], {
      cwd: __dirname,
      env: {
        ...process.env,
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCacheDir,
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
    { shard: options.shard, weight: cliTestWeight, label: `CLI ${options.profile} tests` },
  );
  const cliDistPath = path.join(__dirname, 'dist/ashfox.cjs');
  if (process.env.ASHFOX_CLI_PREBUILT !== '1' || !fs.existsSync(cliDistPath)) {
    require('./build');
  }
  const compileCacheDir =
    process.env.NODE_COMPILE_CACHE || path.join(os.tmpdir(), 'ashfox-v8-compile-cache');
  const queue = [...tests].sort((left, right) => cliTestWeight(right) - cliTestWeight(left));
  const failures = [];
  const worker = async () => {
    while (queue.length > 0 && failures.length === 0) {
      const result = await runFile(queue.shift(), compileCacheDir);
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
