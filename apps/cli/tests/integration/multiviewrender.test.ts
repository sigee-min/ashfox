import { readRenderControls } from '@ashfox/render-core/observation/contract';
import { ChromeRenderer } from '../../src/observe/chrome';
import { renderMedia } from '../../src/observe/operations';
import { assertWorldPng } from './support/worldframe';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { type WorldGltfBundle } from '@ashfox/engine-core';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
import { commandOutput } from './support/observecheck';
import { WORLD } from './support/multiviewworld';

const VIEWS = ['east_wet', 'east', 'top_map', 'west'];
const viewArgs = VIEWS.flatMap((view) => ['--view', view]);

const assertUsage = async (
  input: string,
  args: readonly string[],
  message: RegExp,
): Promise<void> => {
  const result = await commandOutput(['render', input, ...args]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.arguments');
  assert.match(reply.error.message, message);
};

const checkUsageErrors = async (world: string, root: string): Promise<void> => {
  const output = path.join(root, 'rejected');
  const sprite = path.resolve(
    __dirname,
    '../../../../docs/showcase/assets/sprites/seed_pouch.ashfox',
  );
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
  const result = await commandOutput(['render', world, ...args]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  return result.stderr.split('\n').map(traceStage);
};

const checkTrace = (trace: readonly string[]): void => {
  assert.equal(trace.filter((stage) => stage === 'snapshot sealed').length, 1, trace.join('\n'));
  assert.equal(trace.filter((stage) => stage === 'world compiled').length, 1);
  // Wet then dry at the same camera, another angle and a CPU map share one WebGL chunk set.
  assert.deepEqual(
    trace.filter((stage) => stage.startsWith('world chunks ')),
    ['world chunks 4/4'],
  );
  assert.ok(trace.indexOf('world chunks 4/4') < trace.indexOf('prepared'), trace.join('\n'));
  assert.ok(trace.indexOf('world compiled') < trace.indexOf('browser start'), trace.join('\n'));
  assert.ok(trace.indexOf('browser start') < trace.indexOf('world chunks 4/4'), trace.join('\n'));
  assert.ok(trace.indexOf('browser ready') < trace.indexOf('payload loaded'), trace.join('\n'));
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
    const image = assertWorldPng(fs.readFileSync(path.join(output, `${view}.png`)), 96, 64, view);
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

const compileStub = async (
  ..._args: Parameters<typeof import('@ashfox/asset-build').compileWorldBundleParallel>
): Promise<WorldGltfBundle> => ({
  chunkSize: 32,
  surfaceIds: [],
  chunks: [],
  horizonGlbPath: 'horizon.glb',
  horizonGlbBytes: new Uint8Array(0),
  horizonDrawCalls: 0,
  textures: [],
  manifestPath: 'world.json',
  manifestJson: '',
});

const captureTrace = (delivered: string[]) => {
  // Worker stderr writes are acknowledged asynchronously. The parent can terminate the
  // preparation worker as soon as it returns, so its trace must already be delivered then.
  return mock.method(process.stderr, 'write', (...args: unknown[]) => {
    const done = args.at(-1);
    assert.ok(typeof done === 'function', 'trace writes must await their delivery callback');
    setImmediate(() => {
      delivered.push(traceStage(String(args[0])));
      done();
    });
    return false;
  });
};

// The expensive bundle exporter is mocked only for the cache-key boundary: the real world
// preparation and frustum selector must distinguish equally sized but different chunk sets.
const checkDistinctSets = async (world: string): Promise<void> => {
  const assetBuild: typeof import('@ashfox/asset-build') = require('@ashfox/asset-build');
  const preparation = mock.fn(assetBuild.prepareWorldSnapshot);
  const compile = mock.fn(compileStub);
  const preparationHook = mock.getter(assetBuild, 'prepareWorldSnapshot', () => preparation);
  const compileHook = mock.getter(assetBuild, 'compileWorldBundleParallel', () => compile);
  const restoreTrace = enableTrace();
  const delivered: string[] = [];
  const stderrHook = captureTrace(delivered);
  try {
    const snapshot = sealObservation({ file: world });
    const prepared = await prepareObservation(snapshot, {
      previewViews: ['east_edge', 'west_edge', 'east_edge_again', 'top_map'],
    });
    assert.deepEqual(delivered, [
      'snapshot sealed',
      'world compiled',
      'world chunks 2/4',
      'world chunks 2/4',
    ]);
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
    assert.deepEqual(
      [...prepared.worldView!.selections.keys()],
      ['east_edge', 'west_edge', 'east_edge_again', 'top_map'],
    );
    for (const [last, controls, code] of [
      ['missing', undefined, 'observe.view'],
      ['top_map', readRenderControls({ cameraPreset: 'portrait_subject' }), 'observe.option'],
    ] as const) {
      await assert.rejects(
        () =>
          prepareObservation(snapshot, {
            previewViews: ['east', 'west', last],
            controls,
            warmupChannel: 'invalid-batch',
          }),
        { code, exitCode: 2 },
      );
      assert.equal(compile.mock.callCount(), 2, last);
      assert.equal(delivered.filter((stage) => stage === 'world compiled').length, 1, last);
    }
    const bundles = prepared.worldView?.bundles;
    assert.ok(bundles);
    assert.equal(bundles.size, 3);
    assert.equal(bundles.get('east_edge'), bundles.get('east_edge_again'));
    assert.notEqual(bundles.get('east_edge'), bundles.get('west_edge'));
    assert.ok(!bundles.has('top_map'));
    await assert.rejects(
      () => prepareObservation(snapshot, { previewViews: ['invalid_weather'] }),
      {
        message: 'world preview with camera = "top" does not support weather, wetness, or rain',
      },
    );
    assert.equal(compile.mock.callCount(), 2, 'invalid weather must not export chunks');
  } finally {
    stderrHook.mock.restore();
    restoreTrace();
    compileHook.mock.restore();
    preparationHook.mock.restore();
  }
};

const checkLookupScale = async (world: string) => {
  const assetBuild: typeof import('@ashfox/asset-build') = require('@ashfox/asset-build');
  const snapshot = sealObservation({ file: world });
  const base = assetBuild.prepareWorldSnapshot(snapshot, undefined, { previewViews: ['top_map'] });
  const renderer = new ChromeRenderer();
  const signal = new AbortController().signal;
  for (const count of [16, 32]) {
    let reads = 0;
    const names = Array.from({ length: count }, (_, i) => (i === 0 ? 'default' : 'map_' + i));
    const previews = names.map((name, i) => ({
      get name() {
        reads++;
        return name;
      },
      camera: 'top' as const,
      width: 64 + i,
      height: 64,
    }));
    previews.push({ name: 'default', camera: 'top', width: 128, height: 64 });
    const declarations = { ...base.declarations, previews };
    const hook = mock.getter(assetBuild, 'prepareWorldSnapshot', () => () => ({
      ...base,
      declarations,
    }));
    try {
      const [first, ...rest] = names.reverse();
      const prepared = await prepareObservation(snapshot, {
        previewViews: [first!, ...rest],
        warmupChannel: 'lookup-test',
      });
      for (const [i, name] of names.entries()) {
        const media = await renderMedia(prepared, name, renderer, signal);
        assert.equal(Buffer.from(media.bytes).readUInt32BE(16), 64 + count - 1 - i);
      }
      assert.ok(reads <= 5 * count, 'name reads: ' + reads);
      await assert.rejects(() => renderMedia(prepared, 'missing', renderer, signal), {
        code: 'observe.view',
        message: /Unknown preview view: missing.*Declared views: default, default, map_1, map_2,/,
      });
    } finally {
      hook.mock.restore();
    }
  }
};

const runTests = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-multiview-'));
  try {
    const world = path.join(root, 'multiview_probe.ashfox');
    fs.writeFileSync(world, WORLD);
    await checkUsageErrors(world, root);
    for (const [last, flags, code] of [
      ['missing', [], 'observe.view'],
      ['top_map', ['--camera', 'portrait_subject'], 'observe.option'],
    ] as const) {
      const output = path.join(root, last);
      const restore = enableTrace();
      const result = await commandOutput([
        'render',
        world,
        '--view',
        'east',
        '--view',
        'west',
        '--view',
        last,
        ...flags,
        '--output',
        output,
      ]).finally(restore);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.stderr.includes(code), result.stderr);
      assert.equal(result.stderr.match(/browser start|world chunks |rendering /g)?.length ?? 0, 0);
      assert.ok(!fs.existsSync(output));
    }
    await checkLookupScale(world);
    await checkDistinctSets(world);
    const output = path.join(root, 'views');
    const eastWetSingle = path.join(root, 'east_wet.png');
    const eastSingle = path.join(root, 'east.png');
    const westSingle = path.join(root, 'west.png');
    const topMapSingle = path.join(root, 'top_map.png');
    const restoreTrace = enableTrace();
    const [multiTrace, eastWetResult, eastResult, westResult, topMapTrace] = await Promise.all([
      renderTraced(world, [...viewArgs, '--output', output]),
      commandOutput(['render', world, '--view', 'east_wet', '--output', eastWetSingle]),
      commandOutput(['render', world, '--view', 'east', '--output', eastSingle]),
      commandOutput(['render', world, '--view', 'west', '--output', westSingle]),
      renderTraced(world, ['--view', 'top_map', '--output', topMapSingle]),
    ]).finally(restoreTrace);
    for (const r of [eastWetResult, eastResult, westResult]) {
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
    checkTrace(multiTrace);
    // CPU-only top map views must not launch headless Chrome.
    assert.equal(
      topMapTrace.filter((stage) => stage === 'browser start').length,
      0,
      topMapTrace.join('\n'),
    );
    checkOutputs(output, {
      east_wet: eastWetSingle,
      east: eastSingle,
      west: westSingle,
      top_map: topMapSingle,
    });
    const eastMulti = fs.readFileSync(path.join(output, 'east.png'));
    const westMulti = fs.readFileSync(path.join(output, 'west.png'));
    assert.notEqual(Buffer.compare(eastMulti, westMulti), 0);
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
