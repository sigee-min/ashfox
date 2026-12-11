import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { mock } from 'node:test';
import { decodePngBytesRgba, type WorldGltfBundle } from '@ashfox/engine-core';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
import { runCliAsync } from './support/clispawn';
import { WORLD } from './support/multiviewworld';

const CLI = path.resolve(__dirname, '../../dist/ashfox.cjs');

const VIEWS = ['east_wet', 'east', 'top_map', 'west'];
const viewArgs = VIEWS.flatMap((view) => ['--view', view]);

const assertUsage = async (
  input: string,
  args: readonly string[],
  message: RegExp,
): Promise<void> => {
  const result = await runCliAsync('render', input, ...args);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.arguments');
  assert.match(reply.error.message, message);
};

const checkUsageErrors = async (world: string, root: string): Promise<void> => {
  const output = path.join(root, 'rejected');
  const sprite = path.resolve(__dirname, '../../../../showcase/assets/sprites/arcane_ingot.ashfox');
  await Promise.all([
    assertUsage(world, viewArgs, /require --output <dir>/),
    assertUsage(world, [...viewArgs, '--output', '-'], /require --output <dir>/),
    assertUsage(
      world,
      ['--view', 'east', '--view', 'east', '--output', output],
      /Duplicate --view/,
    ),
    assertUsage(world, [...viewArgs, '--output', world], /require an output directory/),
    assertUsage(sprite, [...viewArgs, '--output', output], /require a world source/),
  ]);
  assert.ok(!fs.existsSync(output), 'usage failures must not create the output directory');
};

const enableTrace = (): (() => void) => {
  const previous = process.env.ASHFOX_RENDER_TRACE;
  process.env.ASHFOX_RENDER_TRACE = '1';
  return () => {
    if (previous === undefined) delete process.env.ASHFOX_RENDER_TRACE;
    else process.env.ASHFOX_RENDER_TRACE = previous;
  };
};

const traceStage = (line: string): string => line.trimEnd().replace(/^render \+\d+ms /, '');

const renderTraced = async (world: string, args: readonly string[]): Promise<readonly string[]> => {
  const result = await runCliAsync('render', world, ...args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  return result.stderr.split('\n').map(traceStage);
};

const checkTrace = (trace: readonly string[]): void => {
  assert.equal(trace.filter((stage) => stage === 'world compiled').length, 1);
  // Wet then dry at the same camera, another angle and a CPU map share one WebGL chunk set.
  assert.deepEqual(
    trace.filter((stage) => stage.startsWith('world chunks ')),
    ['world chunks 4/4'],
  );
  assert.ok(trace.indexOf('world chunks 4/4') < trace.indexOf('prepared'), trace.join('\n'));
  for (const stage of [
    'browser start',
    'browser ready',
    'browser closed',
    'world asset server up',
  ]) {
    assert.equal(trace.filter((entry) => entry === stage).length, 1, trace.join('\n'));
  }
  assert.deepEqual(
    trace.filter((stage) => stage.startsWith('rendering ')),
    VIEWS.map((view) => `rendering ${view}`),
  );
};

const checkOutputs = (output: string, singleReferences: Readonly<Record<string, string>>): void => {
  assert.deepEqual(fs.readdirSync(output).sort(), VIEWS.map((view) => `${view}.png`).sort());
  for (const view of VIEWS) {
    const image = decodePngBytesRgba(fs.readFileSync(path.join(output, `${view}.png`)));
    assert.ok(image, `${view} renders a decodable PNG`);
    assert.deepEqual([image.width, image.height], [96, 64]);
    if (view === VIEWS[0]) {
      assert.ok(image.rgba.some((channel, i) => i % 4 === 3 && channel < 255));
    }
  }
  for (const [view, single] of Object.entries(singleReferences)) {
    const many = fs.readFileSync(path.join(output, `${view}.png`));
    assert.equal(Buffer.compare(many, fs.readFileSync(single)), 0, `${view} PNG parity`);
  }
  assert.notEqual(
    Buffer.compare(
      fs.readFileSync(path.join(output, 'east.png')),
      fs.readFileSync(path.join(output, 'west.png')),
    ),
    0,
  );
};

// The expensive bundle exporter is mocked only for the cache-key boundary: the real world
// preparation and frustum selector must distinguish equally sized but different chunk sets.
const checkDistinctSets = async (world: string): Promise<void> => {
  const assetBuild: typeof import('@ashfox/asset-build') = require('@ashfox/asset-build');
  const preparation = mock.fn(assetBuild.prepareWorldSnapshot);
  const compile = mock.fn(
    async (
      ..._args: Parameters<typeof assetBuild.compileWorldBundleParallel>
    ): Promise<WorldGltfBundle> => ({
      chunkSize: 32,
      chunks: [],
      horizonGlbPath: 'horizon.glb',
      horizonGlbBytes: new Uint8Array(0),
      horizonDrawCalls: 0,
      textures: [],
      manifestPath: 'world.json',
      manifestJson: '',
    }),
  );
  const preparationHook = mock.getter(assetBuild, 'prepareWorldSnapshot', () => preparation);
  const compileHook = mock.getter(assetBuild, 'compileWorldBundleParallel', () => compile);
  const restoreTrace = enableTrace();
  const delivered: string[] = [];
  // Worker stderr writes are acknowledged asynchronously. The parent can terminate the
  // preparation worker as soon as it returns, so its trace must already be delivered then.
  const stderrHook = mock.method(process.stderr, 'write', (...args: unknown[]) => {
    const done = args.at(-1);
    assert.ok(typeof done === 'function', 'trace writes must await their delivery callback');
    setImmediate(() => {
      delivered.push(traceStage(String(args[0])));
      done();
    });
    return false;
  });
  try {
    const snapshot = sealObservation({ file: world });
    const prepared = await prepareObservation(snapshot, {
      previewViews: ['east_edge', 'west_edge', 'east_edge_again', 'top_map'],
    });
    assert.deepEqual(delivered, ['world compiled', 'world chunks 2/4', 'world chunks 2/4']);
    assert.equal(preparation.mock.callCount(), 1);
    assert.equal(compile.mock.callCount(), 2);
    const coords = compile.mock.calls.map((call) => call.arguments[1]?.coordinates);
    assert.deepEqual(coords, [
      [
        [1, 0],
        [1, 1],
      ],
      [
        [0, 0],
        [0, 1],
      ],
    ]);
    const bundles = prepared.worldView?.bundles;
    assert.ok(bundles);
    assert.equal(bundles.size, 3);
    assert.equal(bundles.get('east_edge'), bundles.get('east_edge_again'));
    assert.notEqual(bundles.get('east_edge'), bundles.get('west_edge'));
    assert.ok(!bundles.has('top_map'));
    await assert.rejects(
      () => prepareObservation(snapshot, { previewViews: ['invalid_weather'] }),
      /requires positive wetness/,
    );
    assert.equal(compile.mock.callCount(), 2, 'invalid weather must not export chunks');
  } finally {
    stderrHook.mock.restore();
    restoreTrace();
    compileHook.mock.restore();
    preparationHook.mock.restore();
  }
};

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
  const [equipRes, unknownRes, weatherRes, browserRes, topRes] = await Promise.all([
    runCliEnv(
      ['render', world, '--view', 'east', '--equip', `main_hand=${gear}`, '--output', equipOut],
      env,
    ),
    runCliEnv(['render', world, '--view', 'missing_view', '--output', unknownOut], env),
    runCliEnv(['render', world, '--view', 'invalid_weather', '--output', weatherOut], env),
    runCliEnv(['render', world, '--view', 'east', '--output', browserOut], env),
    runCliEnv(['render', world, '--view', 'top_map', '--output', topOut], env),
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
};

const writeStallingChromeScript = (root: string): string => {
  const script = path.join(root, 'fake-chrome.js');
  const shebang = process.execPath.includes(' ') ? '#!/usr/bin/env node' : `#!${process.execPath}`;
  fs.writeFileSync(
    script,
    `${shebang}
'use strict';
const fs = require('node:fs');
const mode = process.env.ASHFOX_FAKE_CHROME_MODE;
const stateFile = process.env.ASHFOX_FAKE_CHROME_STATE;
const input = fs.createReadStream('', { fd: 3 });
const output = fs.createWriteStream('', { fd: 4 });
const send = (payload) => output.write(JSON.stringify(payload) + '\\0');
const mark = (stage) => {
  const tmp = stateFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, stage }));
  fs.renameSync(tmp, stateFile);
};
let buf = '';
input.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  for (;;) {
    const idx = buf.indexOf('\\0');
    if (idx === -1) break;
    const raw = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const msg = JSON.parse(raw);
    if (msg.method === 'Target.createTarget') {
      send({ id: msg.id, result: { targetId: 'target-1' } });
    } else if (msg.method === 'Target.attachToTarget') {
      send({ id: msg.id, result: { sessionId: 'session-1' } });
    } else if (msg.method === 'Runtime.enable') {
      send({ id: msg.id, result: {} });
    } else if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params && msg.params.expression || '');
      if (expr.startsWith('AshfoxObserver.warmupWorld(') && mode === 'warmup') {
        mark('warmup');
        continue;
      }
      if (expr.startsWith('AshfoxObserver.capture(') && mode === 'capture') {
        mark('capture');
        continue;
      }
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

const runSigintAtStage = async (
  world: string,
  fakeChrome: string,
  root: string,
  mode: 'warmup' | 'capture',
): Promise<{ readonly status: number | null; readonly code: string }> => {
  const stateFile = path.join(root, `chrome-state-${mode}.json`);
  const outPng = path.join(root, `cancelled-${mode}.png`);
  const child = spawn(
    process.execPath,
    [CLI, 'render', world, '--view', 'east_edge', '--output', outPng],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ASHFOX_RENDER_TRACE: '1',
        ASHFOX_CHROME_PATH: fakeChrome,
        ASHFOX_FAKE_CHROME_MODE: mode,
        ASHFOX_FAKE_CHROME_STATE: stateFile,
      },
    },
  );
  const stage = mode === 'warmup' ? 'browser ready' : 'payload loaded';
  let stderr = '';
  let signalled = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const lines = createInterface({ input: child.stderr });
  lines.on('line', (line) => {
    // The CLI dispatches the next CDP request before handling SIGINT. The fake browser
    // records that request and stalls its reply so cancellation has to release it.
    if (!signalled && traceStage(line) === stage) signalled = child.kill('SIGINT');
  });
  const deadline = setTimeout(() => {
    child.kill('SIGKILL');
  }, 15_000);
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    assert.equal(signalled, true, `expected SIGINT during ${mode}:\n${stderr}`);
    assert.ok(!fs.existsSync(outPng), `cancelled ${mode} must not write output`);
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      readonly pid: number;
      readonly stage: string;
    };
    assert.equal(state.stage, mode);
    assert.throws(
      () => process.kill(state.pid, 0),
      { code: 'ESRCH' },
      `fake Chrome pid ${state.pid} leaked after SIGINT during ${mode}`,
    );
    const diag = parseLastErrorJson(stderr);
    return { status, code: diag.error.code };
  } finally {
    lines.close();
    clearTimeout(deadline);
  }
};

const checkSigintDuringWarmup = async (world: string, root: string): Promise<void> => {
  const fakeChrome = writeStallingChromeScript(root);
  const [warmupCancel, renderCancel] = await Promise.all([
    runSigintAtStage(world, fakeChrome, root, 'warmup'),
    runSigintAtStage(world, fakeChrome, root, 'capture'),
  ]);
  assert.equal(warmupCancel.status, 130);
  assert.equal(renderCancel.status, 130);
  assert.equal(warmupCancel.status, renderCancel.status);
  assert.equal(warmupCancel.code, 'observe.cancelled');
  assert.equal(renderCancel.code, 'observe.cancelled');
};

const runTests = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-multiview-'));
  try {
    const world = path.join(root, 'multiview_probe.ashfox');
    fs.writeFileSync(world, WORLD);
    await checkUsageErrors(world, root);
    await checkDistinctSets(world);
    await checkChromeUnavailableAndPrecedence(world, root);
    await checkSigintDuringWarmup(world, root);
    const output = path.join(root, 'views');
    const eastWetSingle = path.join(root, 'east_wet.png');
    const topMapSingle = path.join(root, 'top_map.png');
    const restoreTrace = enableTrace();
    const [multiTrace, eastWetResult, topMapTrace] = await Promise.all([
      renderTraced(world, [...viewArgs, '--output', output]),
      runCliAsync('render', world, '--view', 'east_wet', '--output', eastWetSingle),
      renderTraced(world, ['--view', 'top_map', '--output', topMapSingle]),
    ]).finally(restoreTrace);
    assert.equal(eastWetResult.status, 0, eastWetResult.stdout + eastWetResult.stderr);
    checkTrace(multiTrace);
    // CPU-only top map views must not pre-warm or launch headless Chrome.
    assert.equal(
      topMapTrace.filter((stage) => stage === 'browser start').length,
      0,
      topMapTrace.join('\n'),
    );
    checkOutputs(output, { east_wet: eastWetSingle, top_map: topMapSingle });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

runTests()
  .then(() => console.log('multi-view render CLI test ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
