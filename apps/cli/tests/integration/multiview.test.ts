import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { WORLD } from './support/multiviewworld';

const CLI = path.resolve(__dirname, '../../dist/ashfox.cjs');

const parseLastErrorJson = (text: string) => {
  const line = text
    .trim()
    .split('\n')
    .reverse()
    .find((e) => e.startsWith('{'));
  assert.ok(line, `expected JSON diagnostic line in:\n${text}`);
  return JSON.parse(line) as {
    readonly ok: boolean;
    readonly error: { readonly code: string; readonly message: string };
  };
};

const checkChromeUnavailableAndPrecedence = async (world: string, root: string): Promise<void> => {
  const options = {
    env: { ...process.env, ASHFOX_CHROME_PATH: path.join(root, 'missing-chrome') },
  };
  const gear = path.join(root, 'gear.glb');
  fs.writeFileSync(gear, Uint8Array.of(1, 2, 3));
  const out = (name: string) => path.join(root, name);
  const [equipOut, browserOut, unknownOut, weatherOut, topOut, multiOut] = [
    'equip-rejected.png',
    'browser-missing.png',
    'unknown-view.png',
    'invalid-weather.png',
    'top-no-chrome.png',
    'multi-no-chrome',
  ].map(out);
  const cases = [
    ['render', world, '--view', 'east', '--equip', `main_hand=${gear}`, '--output', equipOut!],
    ['render', world, '--view', 'missing_view', '--output', unknownOut!],
    ['render', world, '--view', 'invalid_weather', '--output', weatherOut!],
    ['render', world, '--view', 'east', '--output', browserOut!],
    ['render', world, '--view', 'top_map', '--output', topOut!],
    ['render', world, '--view', 'east', '--view', 'missing_view', '--output', multiOut!],
    ['render', world, '--view', 'east', '--view', 'east'],
  ];
  const [equipRes, unknownRes, weatherRes, browserRes, topRes, multiRes, argsRes] =
    await Promise.all(cases.map((args) => commandOutput(args, options)));
  const expectErr = (
    res: { status: number | null; stdout: string; stderr: string },
    status: number,
    code: string,
    missing?: string,
  ) => {
    assert.equal(res.status, status, res.stdout + res.stderr);
    const err = parseLastErrorJson(res.stderr).error;
    assert.equal(err.code, code);
    if (missing) assert.ok(!fs.existsSync(missing));
    return err;
  };
  assert.equal(
    expectErr(equipRes!, 2, 'observe.option', equipOut).message,
    'equipment requires a model source',
  );
  const unknownErr = expectErr(unknownRes!, 2, 'observe.view', unknownOut);
  expectErr(weatherRes!, 2, 'observe.option', weatherOut);
  const browserErr = expectErr(browserRes!, 3, 'capture.browser', browserOut);
  assert.match(browserErr.message, /Chrome\/Chromium is required for rendering/);
  assert.equal(topRes!.status, 0, topRes!.stdout + topRes!.stderr);
  assert.ok(decodePngBytesRgba(fs.readFileSync(topOut!)), 'top_map renders without Chrome');
  assert.deepEqual(expectErr(multiRes!, 3, 'capture.browser', multiOut), browserErr);
  const cpuFirst = await commandOutput(
    ['render', world, '--view', 'top_map', '--view', 'missing_view', '--output', multiOut!],
    options,
  );
  assert.deepEqual(expectErr(cpuFirst, 2, 'observe.view', multiOut), unknownErr);
  expectErr(argsRes!, 2, 'observe.arguments');
};

const checkCpuBeforeBrowserFailure = async (world: string, root: string): Promise<void> => {
  const output = path.join(root, 'cpu-first-no-chrome');
  const result = await commandOutput(
    ['render', world, '--view', 'top_map', '--view', 'east', '--output', output],
    { env: { ...process.env, ASHFOX_CHROME_PATH: path.join(root, 'missing-chrome') } },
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
    const reply = await commandOutput(args, {
      env: { ...process.env, ASHFOX_RENDER_TRACE: '1' },
    });
    assert.equal(reply.status, 3, reply.stderr);
    assert.equal(parseLastErrorJson(reply.stderr).error.code, 'observe.output');
    assert.ok(parseLastErrorJson(reply.stderr).error.message.includes(occupied));
    assert.doesNotMatch(reply.stderr, /rendering (top_map|second_map)/);
    assert.deepEqual(fs.readdirSync(directory), ['second_map.png']);
    if (kind === 'file') assert.equal(fs.readFileSync(occupied, 'utf8'), 'keep');
    else assert.equal(fs.readlinkSync(occupied), 'absent.png');
    fs.unlinkSync(occupied);
  }
  const retry = await commandOutput(args);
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
