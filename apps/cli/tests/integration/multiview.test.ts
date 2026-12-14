import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { WORLD } from './support/multiviewworld';

const CLI = path.resolve(__dirname, '../../dist/ashfox.cjs');

const runCliEnv = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

const parseLastErrorJson = (text: string) => {
  const line = text
    .trim()
    .split('\n')
    .reverse()
    .find((entry) => entry.startsWith('{'));
  assert.ok(line, `expected JSON diagnostic line in:\n${text}`);
  return JSON.parse(line) as {
    readonly ok: boolean;
    readonly error: { readonly code: string; readonly message: string };
  };
};

const checkChromeUnavailableAndPrecedence = async (world: string, root: string): Promise<void> => {
  const env = { ASHFOX_CHROME_PATH: path.join(root, 'missing-chrome') };
  const gear = path.join(root, 'gear.glb');
  fs.writeFileSync(gear, Uint8Array.of(1, 2, 3));
  const equipOut = path.join(root, 'equip-rejected.png');
  const browserOut = path.join(root, 'browser-missing.png');
  const unknownOut = path.join(root, 'unknown-view.png');
  const weatherOut = path.join(root, 'invalid-weather.png');
  const topOut = path.join(root, 'top-no-chrome.png');
  const multiOut = path.join(root, 'multi-no-chrome');
  const [equipRes, unknownRes, weatherRes, browserRes, topRes, multiRes, argsRes] =
    await Promise.all([
      runCliEnv(
        ['render', world, '--view', 'east', '--equip', `main_hand=${gear}`, '--output', equipOut],
        env,
      ),
      runCliEnv(['render', world, '--view', 'missing_view', '--output', unknownOut], env),
      runCliEnv(['render', world, '--view', 'invalid_weather', '--output', weatherOut], env),
      runCliEnv(['render', world, '--view', 'east', '--output', browserOut], env),
      runCliEnv(['render', world, '--view', 'top_map', '--output', topOut], env),
      runCliEnv(
        ['render', world, '--view', 'east', '--view', 'missing_view', '--output', multiOut],
        env,
      ),
      runCliEnv(['render', world, '--view', 'east', '--view', 'east'], env),
    ]);
  assert.equal(equipRes.status, 2, equipRes.stdout + equipRes.stderr);
  const equipErr = parseLastErrorJson(equipRes.stderr);
  assert.equal(equipErr.error.code, 'observe.option');
  assert.equal(equipErr.error.message, 'equipment requires a model source');
  assert.ok(!fs.existsSync(equipOut));

  assert.equal(unknownRes.status, 2, unknownRes.stdout + unknownRes.stderr);
  assert.equal(parseLastErrorJson(unknownRes.stderr).error.code, 'observe.view');
  assert.ok(!fs.existsSync(unknownOut));

  assert.equal(weatherRes.status, 2, weatherRes.stdout + weatherRes.stderr);
  assert.equal(parseLastErrorJson(weatherRes.stderr).error.code, 'observe.option');
  assert.ok(!fs.existsSync(weatherOut));

  assert.equal(browserRes.status, 3, browserRes.stdout + browserRes.stderr);
  const browserErr = parseLastErrorJson(browserRes.stderr);
  assert.equal(browserErr.error.code, 'capture.browser');
  assert.match(browserErr.error.message, /Chrome\/Chromium is required for rendering/);
  assert.ok(!fs.existsSync(browserOut));

  assert.equal(topRes.status, 0, topRes.stdout + topRes.stderr);
  assert.ok(decodePngBytesRgba(fs.readFileSync(topOut)), 'top_map renders without Chrome');
  assert.equal(multiRes.status, 3, multiRes.stdout + multiRes.stderr);
  assert.deepEqual(parseLastErrorJson(multiRes.stderr), browserErr);
  assert.ok(!fs.existsSync(multiOut));
  const cpuFirst = await runCliEnv(
    ['render', world, '--view', 'top_map', '--view', 'missing_view', '--output', multiOut],
    env,
  );
  assert.equal(cpuFirst.status, 2, cpuFirst.stdout + cpuFirst.stderr);
  assert.deepEqual(parseLastErrorJson(cpuFirst.stderr), parseLastErrorJson(unknownRes.stderr));
  assert.ok(!fs.existsSync(multiOut));
  assert.equal(argsRes.status, 2, argsRes.stdout + argsRes.stderr);
  assert.equal(parseLastErrorJson(argsRes.stderr).error.code, 'observe.arguments');
};

const checkCpuBeforeBrowserFailure = async (world: string, root: string): Promise<void> => {
  const output = path.join(root, 'cpu-first-no-chrome');
  const result = await runCliEnv(
    ['render', world, '--view', 'top_map', '--view', 'east', '--output', output],
    { ASHFOX_CHROME_PATH: path.join(root, 'missing-chrome') },
  );
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.equal(parseLastErrorJson(result.stderr).error.code, 'capture.browser');
  assert.deepEqual(fs.readdirSync(output), ['top_map.png']);
  assert.ok(decodePngBytesRgba(fs.readFileSync(path.join(output, 'top_map.png'))));
};

type BlockedStage = 'warmup' | 'capture';

const writeStallingChromeScript = (root: string): string => {
  const script = path.join(root, 'fake-chrome.js');
  const shebang = process.execPath.includes(' ') ? '#!/usr/bin/env node' : `#!${process.execPath}`;
  fs.writeFileSync(
    script,
    `${shebang}
'use strict';
const fs = require('node:fs');
const stateFile = process.env.ASHFOX_FAKE_CHROME_STATE;
const blockedStage = process.env.ASHFOX_FAKE_CHROME_STAGE;
const input = fs.createReadStream('', { fd: 3 });
const output = fs.createWriteStream('', { fd: 4 });
const send = (payload) => output.write(JSON.stringify(payload) + '\\0');
let buf = '';
input.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  for (;;) {
    const idx = buf.indexOf('\\0');
    if (idx === -1) break;
    const raw = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(raw);
    const expr = msg.params?.expression ?? '';
    if ((blockedStage === 'warmup' && msg.method === 'Target.createTarget') ||
        (blockedStage === 'capture' && expr.startsWith('AshfoxObserver.capture('))) {
      fs.writeFileSync(stateFile, String(process.pid));
      process.kill(process.ppid, 'SIGINT');
      continue;
    }
    if (msg.method === 'Target.createTarget') {
      send({ id: msg.id, result: { targetId: 'target-1' } });
    } else if (msg.method === 'Target.attachToTarget') {
      send({ id: msg.id, result: { sessionId: 'session-1' } });
    } else if (msg.method === 'Runtime.enable') {
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'Runtime.evaluate') {
      send({ id: msg.id, result: { result: { value: null } } });
    } else if (msg.method === 'Browser.close') {
      process.exit(0);
    }
  }
});
process.on('SIGTERM', () => process.exit(0));
`,
  );
  fs.chmodSync(script, 0o755);
  return script;
};

const checkSigint = async (
  world: string,
  fakeChrome: string,
  stage: BlockedStage,
): Promise<ReturnType<typeof parseLastErrorJson>> => {
  const root = path.dirname(fakeChrome);
  const stateFile = path.join(root, `chrome-${stage}.pid`);
  const outPng = path.join(root, `cancelled-${stage}.png`);
  // Fake Chrome sends SIGINT from the selected CDP request and leaves it pending.
  const child = spawn(
    process.execPath,
    [CLI, 'render', world, '--view', 'east_edge', '--output', outPng],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        ASHFOX_CHROME_PATH: fakeChrome,
        ASHFOX_FAKE_CHROME_STATE: stateFile,
        ASHFOX_FAKE_CHROME_STAGE: stage,
      },
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code));
  });
  assert.equal(status, 130, stderr);
  const diagnostic = parseLastErrorJson(stderr);
  assert.equal(diagnostic.error.code, 'observe.cancelled');
  assert.equal(diagnostic.error.message, 'Cancelled');
  assert.ok(!fs.existsSync(outPng), 'cancelled render must not write output');
  const pid = Number(fs.readFileSync(stateFile, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(
    () => process.kill(pid, 0),
    { code: 'ESRCH' },
    `fake Chrome pid ${pid} leaked after SIGINT during ${stage}`,
  );
  return diagnostic;
};

const checkDestinationCollisions = async (world: string, root: string): Promise<void> => {
  const directory = path.join(root, 'existing-views');
  fs.mkdirSync(directory);
  const occupied = path.join(directory, 'second_map.png');
  const args = [
    'render',
    world,
    '--view',
    'top_map',
    '--view',
    'second_map',
    '--output',
    directory,
  ];
  for (const kind of ['file', 'dangling link'] as const) {
    if (kind === 'file') fs.writeFileSync(occupied, 'keep');
    else fs.symlinkSync('absent.png', occupied);
    const reply = await runCliEnv(args, { ASHFOX_RENDER_TRACE: '1' });
    assert.equal(reply.status, 3, reply.stderr);
    assert.equal(parseLastErrorJson(reply.stderr).error.code, 'observe.output');
    assert.ok(parseLastErrorJson(reply.stderr).error.message.includes(occupied));
    assert.doesNotMatch(reply.stderr, /rendering (top_map|second_map)/);
    assert.deepEqual(fs.readdirSync(directory), ['second_map.png']);
    if (kind === 'file') assert.equal(fs.readFileSync(occupied, 'utf8'), 'keep');
    else assert.equal(fs.readlinkSync(occupied), 'absent.png');
    fs.unlinkSync(occupied);
  }
  const retry = await runCliEnv(args, {});
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['second_map.png', 'top_map.png']);
};

const runTests = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-multiview-'));
  try {
    const world = path.join(root, 'multiview_probe.ashfox');
    fs.writeFileSync(
      world,
      WORLD.replace(
        'preview top_map {',
        'preview second_map { camera = top; }\n  preview top_map {',
      ),
    );
    const fakeChrome = writeStallingChromeScript(root);
    const warmupCancellation = await checkSigint(world, fakeChrome, 'warmup');
    const captureCancellation = await checkSigint(world, fakeChrome, 'capture');
    assert.deepEqual(warmupCancellation, captureCancellation);
    if (process.argv.includes('--sigint-only')) return;
    await checkChromeUnavailableAndPrecedence(world, root);
    await checkDestinationCollisions(world, root);
    await checkCpuBeforeBrowserFailure(world, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

runTests()
  .then(() => console.log('multi-view render error test ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
