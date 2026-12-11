import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import { decodePngBytesRgba, type WorldGltfBundle } from '@ashfox/engine-core';
import { DEFAULT_VIEW } from '@ashfox/render-core/observation/contract';
import { ChromeRenderer } from '../../src/observe/chrome';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
import { startWorldAssetServer } from '../../src/observe/worldServer';
import { resolveWorldViewCamera } from '../../src/observe/worldView';
import { runCli } from './support/clispawn';

const { SDK_TEXT_LOADERS } = require('../../../../scripts/shared/sdkLibrary') as {
  readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
};

const WORLD = `ashfox 1
world multiview_probe {
  terrain {
    size = 64u;
    chunk_size = 32u;
    chunk_quads = 4;
    seed = 11;
    edge = landlocked;
    sea_level = -40;
    hydrology { rivers = 0; lakes = false; }
  }
  preview east_wet {
    camera = perspective;
    position = (40, 32, 64);
    target = (0, 4, 0);
    width = 96;
    height = 64;
    weather = rain;
    wetness = 1;
    reflections = puddle_env;
    background = transparent;
  }
  preview east {
    camera = perspective;
    position = (40, 32, 64);
    target = (0, 4, 0);
    width = 96;
    height = 64;
  }
  preview west {
    camera = perspective;
    position = (-40, 32, 64);
    target = (0, 4, 0);
    fov = 54;
    width = 96;
    height = 64;
  }
  preview east_edge {
    camera = perspective;
    position = (36, 8, 0);
    target = (44, 8, 0);
    width = 96;
    height = 64;
  }
  preview west_edge {
    camera = perspective;
    position = (-36, 8, 0);
    target = (-44, 8, 0);
    width = 96;
    height = 64;
  }
  preview east_edge_again {
    camera = perspective;
    position = (37, 8, 0);
    target = (45, 8, 0);
    width = 96;
    height = 64;
  }
  preview top_map {
    camera = top;
    width = 96;
    height = 64;
  }
  preview invalid_weather {
    camera = perspective;
    weather = rain;
    wetness = 0;
    reflections = puddle_env;
  }
  region valley {
    landform = continent;
    at = (0, 0);
    radius = 30;
    elevation = 4;
    climate = temperate;
  }
}
`;

const WATER_WORLD = `ashfox 1
world multiview_water_probe {
  terrain {
    size = 64u;
    chunk_size = 32u;
    chunk_quads = 4;
    seed = 11;
    edge = ocean;
    sea_level = 6;
    hydrology { rivers = 0; lakes = false; }
  }
  preview water_opaque {
    camera = perspective;
    position = (32, 18, 44);
    target = (0, 6, 0);
    width = 96;
    height = 64;
  }
  preview water_transparent {
    camera = perspective;
    position = (-28, 16, 40);
    target = (4, 6, -4);
    fov = 52;
    width = 96;
    height = 64;
    background = transparent;
  }
  region island {
    landform = island;
    at = (0, 0);
    radius = 14;
    elevation = 10;
    climate = temperate;
  }
}
`;

const VIEWS = ['east_wet', 'east', 'top_map', 'west'];
const viewArgs = VIEWS.flatMap((view) => ['--view', view]);

const assertUsage = (input: string, args: readonly string[], message: RegExp): void => {
  const result = runCli('render', input, ...args);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.arguments');
  assert.match(reply.error.message, message);
};

const checkUsageErrors = (world: string, root: string): void => {
  const output = path.join(root, 'rejected');
  assertUsage(world, viewArgs, /require --output <dir>/);
  assertUsage(world, [...viewArgs, '--output', '-'], /require --output <dir>/);
  assertUsage(world, ['--view', 'east', '--view', 'east', '--output', output], /Duplicate --view/);
  assertUsage(world, [...viewArgs, '--output', world], /require an output directory/);
  const sprite = path.resolve(__dirname, '../../../../showcase/assets/sprites/arcane_ingot.ashfox');
  assertUsage(sprite, [...viewArgs, '--output', output], /require a world source/);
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

const renderTraced = (world: string, output: string): readonly string[] => {
  const restoreTrace = enableTrace();
  try {
    const result = runCli('render', world, ...viewArgs, '--output', output);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, '');
    return result.stderr.split('\n').map(traceStage);
  } finally {
    restoreTrace();
  }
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

const checkParity = (world: string, root: string, output: string): void => {
  assert.deepEqual(fs.readdirSync(output).sort(), VIEWS.map((view) => `${view}.png`).sort());
  for (const view of VIEWS) {
    const image = decodePngBytesRgba(fs.readFileSync(path.join(output, `${view}.png`)));
    assert.ok(image, `${view} renders a decodable PNG`);
    assert.deepEqual([image.width, image.height], [96, 64]);
    if (view === VIEWS[0]) {
      assert.ok(image.rgba.some((channel, i) => i % 4 === 3 && channel < 255));
    }
  }
  // Every frame must match a fresh CLI invocation, including the wet/transparent first
  // frame, the same-camera dry view and the changed projection.
  for (const view of VIEWS) {
    const single = path.join(root, `${view}.png`);
    const result = runCli('render', world, '--view', view, '--output', single);
    assert.equal(result.status, 0, result.stdout + result.stderr);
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

const checkWaterOpaqueToTransparentParity = (waterWorld: string, root: string): void => {
  const output = path.join(root, 'water-views');
  const multi = runCli(
    'render',
    waterWorld,
    '--view',
    'water_opaque',
    '--view',
    'water_transparent',
    '--output',
    output,
  );
  assert.equal(multi.status, 0, multi.stdout + multi.stderr);
  const singlePath = path.join(root, 'water_transparent_single.png');
  const single = runCli(
    'render',
    waterWorld,
    '--view',
    'water_transparent',
    '--output',
    singlePath,
  );
  assert.equal(single.status, 0, single.stdout + single.stderr);
  const manyBytes = fs.readFileSync(path.join(output, 'water_transparent.png'));
  const singleBytes = fs.readFileSync(singlePath);
  const decoded = decodePngBytesRgba(manyBytes);
  assert.ok(decoded, 'water_transparent renders a decodable PNG');
  assert.ok(
    decoded.rgba.some((_, i) => i % 4 === 3 && decoded.rgba[i]! < 255),
    'water_transparent keeps transparent sky pixels',
  );
  assert.ok(
    decoded.rgba.some((_, i) => i % 4 === 3 && decoded.rgba[i]! > 0),
    'water_transparent keeps visible foreground water/terrain pixels',
  );
  assert.equal(
    Buffer.compare(manyBytes, singleBytes),
    0,
    'opaque-to-transparent water PNG parity with changed camera',
  );
};

const checkHarnessRegressions = async (world: string, waterWorld: string): Promise<void> => {
  const bundled = await build({
    entryPoints: [path.join(__dirname, 'support/worldharness.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'WorldTextureTest',
    loader: SDK_TEXT_LOADERS,
    write: false,
  });
  const globals = globalThis as typeof globalThis & { ASHFOX_OBSERVER_BUNDLE?: string };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  const waterPrepared = await prepareObservation(sealObservation({ file: waterWorld }), {
    previewViews: ['water_opaque'],
  });
  const dryPrepared = await prepareObservation(sealObservation({ file: world }), {
    previewViews: ['east'],
  });
  assert.ok(waterPrepared.worldView && dryPrepared.worldView);
  const waterServer = await startWorldAssetServer(
    waterPrepared.worldView.world,
    waterPrepared.worldView.bundles.get('water_opaque')!,
    {
      sourcePath: waterPrepared.worldView.sourcePath,
      files: waterPrepared.files,
      workspace: waterPrepared.worldView.workspace,
    },
    new Set(),
  );
  const dryServer = await startWorldAssetServer(
    dryPrepared.worldView.world,
    dryPrepared.worldView.bundles.get('east')!,
    {
      sourcePath: dryPrepared.worldView.sourcePath,
      files: dryPrepared.files,
      workspace: dryPrepared.worldView.workspace,
    },
    new Set(),
  );
  try {
    globals.ASHFOX_OBSERVER_BUNDLE = bundled.outputFiles[0]!.text;
    await browser.start();
    const result = (await browser.evaluate(
      'WorldTextureTest.verifyFoggedRainTransparentSrgb()',
    )) as {
      readonly foregroundPixels: number;
      readonly fogShiftMax: number;
      readonly maxChannelDelta: number;
    };
    assert.ok(result.foregroundPixels > 50, 'fogged rain reference has visible foreground pixels');
    assert.ok(
      result.fogShiftMax >= 15,
      `expected active fog color shift, got ${result.fogShiftMax}`,
    );
    assert.ok(
      result.maxChannelDelta <= 1,
      `ObservationOutput fogged transparent rain diverged from native sRGB by ${result.maxChannelDelta}`,
    );

    const waterElev = (await browser.evaluate(
      'WorldTextureTest.verifyNearbyWaterElevationParity()',
    )) as {
      readonly waterYA: number;
      readonly waterYBReused: number;
      readonly waterYBFresh: number;
      readonly maxChannelDelta: number;
    };
    assert.ok(
      Math.abs(waterElev.waterYA - 0) < 1e-4,
      `expected first water plane at 0.0, got ${waterElev.waterYA}`,
    );
    assert.ok(
      Math.abs(waterElev.waterYBFresh - 0.1) < 1e-4,
      `expected second water plane at 0.1, got ${waterElev.waterYBFresh}`,
    );
    assert.ok(
      Math.abs(waterElev.waterYBReused - waterElev.waterYBFresh) < 1e-5,
      `invalidateReflection retained stale lastWaterY: reused=${waterElev.waterYBReused}, fresh=${waterElev.waterYBFresh}`,
    );
    assert.equal(
      waterElev.maxChannelDelta,
      0,
      `nearby water elevation reflection diverged by ${waterElev.maxChannelDelta}`,
    );

    const waterCam1 = resolveWorldViewCamera(waterPrepared.worldView.world, {
      ...DEFAULT_VIEW,
      camera: 'perspective',
      position: [32, 18, 44],
      target: [0, 6, 0],
      width: 96,
      height: 64,
    });
    const waterCam2 = resolveWorldViewCamera(waterPrepared.worldView.world, {
      ...DEFAULT_VIEW,
      camera: 'perspective',
      position: [-28, 16, 40],
      target: [4, 6, -4],
      width: 96,
      height: 64,
    });
    const dryCam = resolveWorldViewCamera(dryPrepared.worldView.world, {
      ...DEFAULT_VIEW,
      camera: 'perspective',
      position: [40, 32, 64],
      target: [0, 4, 0],
      width: 96,
      height: 64,
    });
    const clearLook = { weather: 'clear', wetness: 0, rain: 0, reflections: 'off' } as const;
    const p1 = {
      manifestUrl: waterServer.manifestUrl,
      structures: waterServer.structures,
      camPos: waterCam1.camPos,
      lookAt: waterCam1.lookAt,
      look: clearLook,
      transparent: false,
    };
    const p2 = {
      manifestUrl: waterServer.manifestUrl,
      structures: waterServer.structures,
      camPos: waterCam2.camPos,
      lookAt: waterCam2.lookAt,
      look: clearLook,
      transparent: true,
    };
    const pOther = {
      manifestUrl: dryServer.manifestUrl,
      structures: dryServer.structures,
      camPos: dryCam.camPos,
      lookAt: dryCam.lookAt,
      look: clearLook,
      transparent: false,
    };
    const disposal = (await browser.evaluate(
      `WorldTextureTest.verifyWaterScopeTextureDisposal(${JSON.stringify(p1)}, ${JSON.stringify(p2)}, ${JSON.stringify(pOther)})`,
    )) as {
      readonly hasRipple: boolean;
      readonly disposedDuringReuse: number;
      readonly disposedAfterScopeChange: number;
    };
    assert.equal(disposal.hasRipple, true, 'water world must borrow an exported ripple normalMap');
    assert.equal(
      disposal.disposedDuringReuse,
      0,
      'ordinary multi-view capture must not dispose the borrowed ripple texture',
    );
    assert.equal(
      disposal.disposedAfterScopeChange,
      1,
      'replacing a water-containing scope must dispose the borrowed ripple texture',
    );
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await browser.close();
    await waterServer.close();
    await dryServer.close();
  }
};

const runTests = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-multiview-'));
  try {
    const world = path.join(root, 'multiview_probe.ashfox');
    const waterWorld = path.join(root, 'multiview_water_probe.ashfox');
    fs.writeFileSync(world, WORLD);
    fs.writeFileSync(waterWorld, WATER_WORLD);
    checkUsageErrors(world, root);
    await checkDistinctSets(world);
    await checkHarnessRegressions(world, waterWorld);
    checkWaterOpaqueToTransparentParity(waterWorld, root);
    const output = path.join(root, 'views');
    checkTrace(renderTraced(world, output));
    checkParity(world, root, output);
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
