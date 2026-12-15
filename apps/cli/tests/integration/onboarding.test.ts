'use strict';
import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess, { ChildProcess, spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mock } from 'node:test';
import { Worker } from 'node:worker_threads';
import { runOnboarding } from '../../src/onboarding/cli';
import { runJob } from '@ashfox/asset-build';
import type { SoundSource } from '../../../../packages/audio-core/src/contract';
import { readSource } from '../../../../packages/audio-core/src/readSource';
import { readCanvasDims } from '../../../../packages/engine-core/src/project/sprite/readLayer';
import { ChromeRenderer } from '../../src/observe/chrome';
const cli = path.join(__dirname, '../../dist/ashfox.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-onboarding-'));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: temp,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      ASHFOX_CHROME_PATH: path.join(temp, 'missing-chrome'),
    },
  });
const verifySoundSources = (reported: readonly string[]): void => {
  const fixtures = {
    noise: { color: 'pink' },
    osc: { waveform: 'sine', pitch: 440 },
    fm: { pitch: 440, ratio: 2, index: 1 },
    vocal: { pitch: 220, vowels: 'ah' },
    chirp: { pitch: 1000, brightness: 0.5 },
    material: { material: 'steel', pitch: 440 },
    granular: { texture: 'ember', density: 50 },
    whoosh: { velocity: 1 },
    waveguide: { model: 'string', pitch: 440 },
    shockwave: { pitch: 100 },
    particles: { texture: 'gravel', density: 100 },
  } satisfies Record<SoundSource['kind'], Record<string, unknown>>;
  assert.deepEqual(reported, Object.keys(fixtures));
  for (const [kind, fields] of Object.entries(fixtures))
    assert.equal(readSource({ kind, ...fields }, 'voice.source').kind, kind);
  for (const kind of ['unsupported', '', 42, undefined]) {
    assert.throws(
      () => readSource({ kind }, 'voice.source'),
      /voice.source.kind: unsupported source/,
    );
  }
};

const verifySpriteSizes = (reported: readonly number[]): void => {
  assert.deepEqual(reported, [64, 128, 256]);
  for (const size of reported)
    assert.deepEqual(readCanvasDims('sprite.ashfox', [size, size]), [size, size]);
  for (const size of [16, 32, 63, 65, 127, 129, 255, 257])
    assert.throws(() => readCanvasDims('sprite.ashfox', [size, size]), /canvas/);
  assert.throws(() => readCanvasDims('sprite.ashfox', [64, 128]), /canvas/);
};

interface RenderLimits {
  readonly stdinBytes: number;
  readonly workerJobSeconds: number;
  readonly chromeCommandSeconds: number;
  readonly mediaBytes: number;
}

const verifyStdinBudget = (limit: number): void => {
  assert.equal(limit, 16 * 1024 * 1024);
  // Invalid JSON at the exact byte limit must reach the JSON reader, one extra
  // byte must fail in the bounded stdin reader before attempting to parse it.
  const input = Buffer.alloc(limit + 1, 0x20);
  const check = (length: number) =>
    spawnSync(process.execPath, [cli, 'check', '--input-json', '--json'], {
      cwd: temp,
      encoding: 'utf8',
      input: input.subarray(0, length),
      timeout: 120000,
    });
  const atLimit = check(limit);
  assert.equal(atLimit.status, 2, atLimit.stderr);
  assert.equal(JSON.parse(atLimit.stdout).diagnostics[0].code, 'observe.arguments');
  const overLimit = check(limit + 1);
  assert.equal(overLimit.status, 2, overLimit.stderr);
  assert.equal(JSON.parse(overLimit.stdout).diagnostics[0].code, 'observe.budget');
};

const verifyWorkerJobTimeout = async (seconds: number): Promise<void> => {
  assert.equal(seconds, 300);
  const blockedWorker = path.join(temp, 'timeout.cjs');
  fs.writeFileSync(blockedWorker, 'setInterval(() => {}, 1000);');
  const controller = new AbortController();
  mock.timers.enable({ apis: ['setTimeout'] });
  const terminate = mock.method(Worker.prototype, 'terminate');
  const pending = runJob(blockedWorker, null, controller.signal);
  const failure = assert.rejects(pending, {
    code: 'build.timeout',
    exitCode: 3,
    message: `Worker job exceeded ${seconds} seconds`,
  });
  // Attach a handler even if a boundary assertion fails and cleanup aborts the job.
  void failure.catch(() => {});
  try {
    mock.timers.tick(seconds * 1000 - 1);
    assert.equal(terminate.mock.calls.length, 0, 'worker survives until the advertised deadline');
    mock.timers.tick(1);
    assert.equal(terminate.mock.calls.length, 1, 'worker is terminated at the job deadline');
    await failure;
  } finally {
    controller.abort();
    await pending.catch(() => {});
    terminate.mock.restore();
    mock.timers.reset();
    fs.rmSync(blockedWorker);
  }
};

const verifyChromeCommandTimeout = async (seconds: number): Promise<void> => {
  assert.equal(seconds, 120);
  const child = new ChildProcess();
  const commands = new PassThrough();
  const replies = new PassThrough();
  Object.assign(child, { stdio: [null, null, null, commands, replies] });
  const requests: { id: number; method: string }[] = [];
  commands.on('data', (bytes: Buffer) => {
    const request = JSON.parse(bytes.toString().replace(/\0$/, ''));
    requests.push(request);
    if (request.method === 'Browser.close') child.emit('close', 0, null);
  });
  const spawn = mock.method(childProcess, 'spawn', () => child);
  const originalChrome = process.env.ASHFOX_CHROME_PATH;
  process.env.ASHFOX_CHROME_PATH = process.execPath;
  const renderer = new ChromeRenderer();
  mock.timers.enable({ apis: ['setTimeout'] });
  const starting = renderer.start();
  const failure = assert.rejects(starting, {
    code: 'capture.timeout',
    exitCode: 3,
    message: `Chrome command exceeded ${seconds} seconds`,
  });
  void failure.catch(() => {});
  try {
    assert.equal(requests[0]?.method, 'Target.createTarget');
    mock.timers.tick(seconds * 1000 - 1);
    assert.equal(requests.length, 1);
    replies.write(JSON.stringify({ id: requests[0].id, result: { targetId: 'target' } }) + '\0');
    await Promise.resolve();
    assert.equal(requests[1]?.method, 'Target.attachToTarget');

    // The second command receives its own full budget, not the remainder of
    // a single render-wide deadline.
    mock.timers.tick(seconds * 1000 - 1);
    assert.equal(requests.length, 2);
    mock.timers.tick(1);
    assert.equal(requests[2]?.method, 'Browser.close');
    await failure;
  } finally {
    child.emit('close', 0, null);
    await renderer.close();
    await starting.catch(() => {});
    mock.timers.reset();
    spawn.mock.restore();
    if (originalChrome === undefined) delete process.env.ASHFOX_CHROME_PATH;
    else process.env.ASHFOX_CHROME_PATH = originalChrome;
  }
};

const verifyRenderLimits = async (render: { version: number; limits: RenderLimits }) => {
  assert.equal(render.version, 2);
  assert.deepEqual(Object.keys(render.limits), [
    'stdinBytes',
    'workerJobSeconds',
    'chromeCommandSeconds',
    'mediaBytes',
  ]);
  assert.equal(render.limits.mediaBytes, 32 * 1024 * 1024);
  verifyStdinBudget(render.limits.stdinBytes);
  await verifyWorkerJobTimeout(render.limits.workerJobSeconds);
  await verifyChromeCommandTimeout(render.limits.chromeCommandSeconds);
};

const main = async (): Promise<void> => {
  const help = run('--help');
  for (const result of [run(), help, run('help')]) {
    assert.equal(result.status, 0);
    assert.match(result.stdout, /init <new-folder>/);
  }
  const initHelp = run('init', '--help');
  for (const args of [[], ['init'], ['render'], ['library']]) {
    const short = args.length
      ? await commandOutput([...args, '-h'], '', process.env, temp)
      : run('-h');
    assert.equal(short.status, 0);
    const long = !args.length
      ? help
      : args[0] === 'init'
        ? initHelp
        : await commandOutput([...args, '--help'], '', process.env, temp);
    assert.equal(short.stdout, long.stdout);
    assert.equal(short.stderr, '');
  }
  assert.equal(run('init', '--json', '-h').stdout, initHelp.stdout);
  assert.equal(fs.existsSync(path.join(temp, '-h')), false);
  const search = run('library', 'search', '-h', '--json');
  assert.equal(search.status, 0);
  assert.equal(JSON.parse(search.stdout).result.query, '-h');
  assert.equal(run('--version').stdout.trim(), require('../../../../package.json').version);
  assert.notEqual(run('--version', 'extra').status, 0);
  const diagnosed = run('doctor', '--json');
  assert.equal(diagnosed.status, 0);
  const diagnosis = JSON.parse(String(diagnosed.stdout)).result;
  assert.equal(diagnosis.version, require('../../../../package.json').version);
  assert.equal('cliVersion' in diagnosis, false);
  assert.deepEqual(diagnosis.packs.itemDefinitions, ['modern']);
  assert.deepEqual(diagnosis.packs.metadata, ['range']);
  assert.equal(diagnosis.capture.available, false);
  assert.equal(diagnosis.ogg.available, true);
  assert.equal(diagnosis.ogg.builtin, true);
  assert.deepEqual(diagnosis.commands, [
    'init',
    'doctor',
    'check',
    'render',
    'build',
    'dev',
    'library',
    'docs',
  ]);
  assert.ok(Array.isArray(diagnosis.outputs));
  verifySoundSources(diagnosis.sound.sources);
  verifySpriteSizes(diagnosis.sprite.sizes);
  await verifyRenderLimits(diagnosis.render);
  assert.deepEqual(fs.readdirSync(temp), []);
  const invalid = run('init');
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Usage: ashfox init/);
  const invalidJson = run('init', '--json');
  assert.equal(invalidJson.status, 2);
  assert.equal(JSON.parse(String(invalidJson.stdout)).ok, false);
  assert.equal(invalidJson.stderr, '');
  assert.notEqual(run('init', 'assets', '--bogus').status, 0);
  assert.equal(run('init', 'assets', '--json').status, 0);
  assert.equal(
    fs.existsSync(path.join(temp, 'assets/package.json')),
    false,
    'does not create a nested npm project',
  );
  assert.match(
    fs.readFileSync(path.join(temp, 'assets/.gitattributes'), 'utf8'),
    /^\*\.ashfox text eol=lf$/m,
    'init keeps sources LF across checkouts',
  );
  const workspace = 'assets/.ashfoxworkspace.mjs';
  assert.match(
    fs.readFileSync(path.join(temp, workspace), 'utf8'),
    /format: 'ashfox-workspace',\s*version: 1,/,
  );
  const checked = run('check', workspace, '--json');
  assert.equal(checked.status, 0, checked.stderr);
  const dialRel = 'assets/assets/sprites/wayfinder_dial.ashfox';
  const original = fs.readFileSync(path.join(temp, dialRel));
  assert.notEqual(run('init', 'assets').status, 0);
  assert.deepEqual(fs.readFileSync(path.join(temp, dialRel)), original);
  const built = run('build', dialRel, '--json');
  assert.equal(built.status, 0, built.stderr);
  const exportsList = JSON.parse(built.stdout).result.exports as Array<{
    id: string;
    directory: string;
  }>;
  const builtDir = exportsList.find((item) => item.id === 'items_wayfinder_dial')?.directory;
  assert.ok(builtDir);
  assert.equal(
    fs.readFileSync(path.join(builtDir, 'items_wayfinder_dial.png')).subarray(1, 4).toString(),
    'PNG',
  );
  assert.throws(() => runOnboarding(['init', path.join(temp, 'missing/child')]), {
    code: 'init.parent',
    exitCode: 2,
  });
  assert.equal(fs.existsSync(path.join(temp, 'missing')), false);
  fs.mkdirSync(path.join(temp, 'empty'));
  fs.writeFileSync(path.join(temp, 'file'), 'preserve');
  fs.symlinkSync(path.join(temp, 'assets'), path.join(temp, 'link'), 'junction');
  for (const target of ['empty', 'file', 'link'])
    assert.throws(() => runOnboarding(['init', path.join(temp, target)]), {
      code: 'init.destination',
      exitCode: 2,
    });
  assert.equal(fs.readFileSync(path.join(temp, 'file'), 'utf8'), 'preserve');
  assert.deepEqual(fs.readFileSync(path.join(temp, dialRel)), original);
  assert.equal(run('init', './-h').status, 0);
  assert.ok(fs.existsSync(path.join(temp, '-h/.ashfoxworkspace.mjs')));
  assert.equal(run('init', '-h').status, 0);
  const plain = run('init', 'my-game');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Build: ashfox build my-game\/\.ashfoxworkspace\.mjs --json$/m);
  assert.match(plain.stdout, /^Integration: node my-game\/assets\.mjs$/m);
  assert.equal(run('init', 'my assets').status, 0);
  assert.equal(run('build', 'my assets/assets/sprites/wayfinder_dial.ashfox', '--json').status, 0);
  for (const args of [
    ['doctor', '--json', '--json'],
    ['doctor', 'extra'],
    ['--help', 'extra'],
  ]) {
    assert.throws(() => runOnboarding(args), { code: 'cli.arguments', exitCode: 2 });
  }
  console.log(
    'CLI onboarding: runtime capabilities and limits, help/version, optional tools, offline starter and collision preservation pass',
  );
};

void main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
