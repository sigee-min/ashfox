'use strict';

const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PRETTIER_BIN = require.resolve('prettier/bin/prettier.cjs');
const TSC_BIN = require.resolve('typescript/bin/tsc');

const GROUPS = Object.freeze({
  quality: [
    {
      name: 'prettier',
      cmd: process.execPath,
      args: [
        PRETTIER_BIN,
        '--config',
        'config/prettier.config.js',
        '--ignore-path',
        'config/.prettierignore',
        '--check',
        '{apps,packages,scripts,config}/**/*.{ts,tsx,js,mjs,cjs}',
      ],
    },
    { name: 'tsc:main', cmd: process.execPath, args: [TSC_BIN, '-p', 'tsconfig.json', '--noEmit'] },
    {
      name: 'tsc:tests',
      cmd: process.execPath,
      args: [TSC_BIN, '-p', 'config/tsconfig.tests.json', '--noEmit'],
    },
    { name: 'doctest', cmd: process.execPath, args: ['scripts/quality/doctest.js'] },
    { name: 'doctest:test', cmd: process.execPath, args: ['scripts/quality/doctest.test.js'] },
    { name: 'tests:test', cmd: process.execPath, args: ['scripts/tests/test.js'] },
    { name: 'complexity', cmd: process.execPath, args: ['scripts/quality/complexity.js'] },
    {
      name: 'complexity:test',
      cmd: process.execPath,
      args: ['scripts/quality/complexity.test.js'],
    },
    { name: 'architecture', cmd: process.execPath, args: ['scripts/quality/architecture.js'] },
    {
      name: 'architecture:test',
      cmd: process.execPath,
      args: ['scripts/quality/architecture.test.js'],
    },
    { name: 'manifest', cmd: process.execPath, args: ['scripts/quality/manifest/index.js'] },
    { name: 'manifest:test', cmd: process.execPath, args: ['scripts/quality/manifest/test.js'] },
    { name: 'check', cmd: process.execPath, args: ['scripts/quality/check.js'] },
    { name: 'check:test', cmd: process.execPath, args: ['scripts/quality/check.test.js'] },
    { name: 'scriptArch', cmd: process.execPath, args: ['scripts/quality/scriptArchitecture.js'] },
    {
      name: 'scriptArch:test',
      cmd: process.execPath,
      args: ['scripts/quality/scriptArchitecture.test.js'],
    },
    { name: 'commit', cmd: process.execPath, args: ['scripts/quality/commitConvention.js'] },
    {
      name: 'commit:test',
      cmd: process.execPath,
      args: ['scripts/quality/commitConvention.test.js'],
    },
    { name: 'prCheck:test', cmd: process.execPath, args: ['scripts/quality/prCheck.test.js'] },
    {
      name: 'ciClassify:test',
      cmd: process.execPath,
      args: ['scripts/quality/classifyCiChanges.test.mjs'],
    },
    {
      name: 'ciShardPlan:test',
      cmd: process.execPath,
      args: ['scripts/quality/ciShardPlan.test.mjs'],
    },
    {
      name: 'ciTimings:test',
      cmd: process.execPath,
      args: ['scripts/quality/ciTimings.test.mjs'],
    },
    { name: 'zeroLegacy', cmd: process.execPath, args: ['scripts/quality/zeroLegacy.js'] },
    {
      name: 'zeroLegacy:test',
      cmd: process.execPath,
      args: ['scripts/quality/zeroLegacy.test.js'],
    },
    { name: 'sdkParity', cmd: process.execPath, args: ['scripts/quality/sdkParity.js'] },
    {
      name: 'sdkParity:test',
      cmd: process.execPath,
      args: ['scripts/quality/sdkParity.test.js'],
    },
    {
      name: 'sdkParityEmitted:test',
      cmd: process.execPath,
      args: ['scripts/quality/sdkParityEmitted.test.js'],
    },
  ],
  deadcode: [
    { name: 'deadcode', cmd: process.execPath, args: ['scripts/quality/deadcode.js'] },
    { name: 'deadcode:test', cmd: process.execPath, args: ['scripts/quality/deadcode.test.js'] },
  ],
  release: [
    { name: 'release:validate', cmd: process.execPath, args: ['scripts/release/validate.js'] },
    {
      name: 'release:validate:test',
      cmd: process.execPath,
      args: ['scripts/release/validate.test.js'],
    },
    {
      name: 'release:publish:test',
      cmd: process.execPath,
      args: ['scripts/release/publish.test.js'],
    },
    {
      name: 'release:stable:test',
      cmd: process.execPath,
      args: ['scripts/release/stable.test.js'],
    },
  ],
});

const runTask = (task) =>
  new Promise((resolve) => {
    const child = spawn(task.cmd, task.args, {
      cwd: REPO_ROOT,
      env: process.env,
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
    child.on('error', (error) => {
      resolve({ name: task.name, code: 1, stdout, stderr: `${stderr}${error.message}\n` });
    });
    child.on('close', (code, signal) => {
      const exitCode = code ?? (signal ? 1 : 0);
      resolve({ name: task.name, code: exitCode, signal, stdout, stderr });
    });
  });

const runGroup = async (groupName) => {
  const tasks = GROUPS[groupName];
  if (!tasks) {
    throw new Error(
      `Unknown check group "${groupName}". Expected: ${Object.keys(GROUPS).join(', ')}`,
    );
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  const concurrency = Math.max(1, Math.min(tasks.length, cpus));
  const results = new Array(tasks.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await runTask(tasks[index]);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  let failed = false;
  for (const res of results) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.code !== 0) {
      failed = true;
      console.error(
        `[${res.name}] failed with exit ${res.code}${res.signal ? ` (${res.signal})` : ''}`,
      );
    }
  }
  if (failed) process.exitCode = 1;
};

const main = async () => {
  const group = process.argv[2] || 'quality';
  await runGroup(group);
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({ GROUPS });
