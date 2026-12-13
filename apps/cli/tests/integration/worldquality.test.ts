import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { LOOK_QUALITY_TIERS } from '@ashfox/engine-core/exports/worldSdk';
import { build, type BuildOptions } from 'esbuild';
import { deriveTimeStages } from '../../../../packages/engine-core/src/compiler/world/atmoLook';
import { presetLook } from '../../src/observe/studioLook';
import { validateSinglePreview } from '../../../../packages/engine-core/src/project/directory/previewDecl';
import { DEFAULT_VIEW, readRenderControls } from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { ChromeRenderer } from '../../src/observe/chrome';
import { renderMedia } from '../../src/observe/operations';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';

const views = ['lagoon', 'reef', 'inlet', 'sunset', 'flags', 'reset'] as const;
const preview = (name: string, options: string) => `
  preview ${name} {
    camera = perspective;
    position = (32, 18, 44);
    target = (0, 6, 0);
    camera { fov = 52; }
    width = 99;
    height = 67;
    stage = golden_hour;
    weather = rain;
    wetness = 0.4;
    rain = 0.25;
    ${options}
  }`;

const source = `ashfox 1
world tidal_glass {
  terrain {
    size = 64u;
    chunk_size = 32u;
    chunk_quads = 4;
    seed = 11;
    edge = ocean;
    sea_level = 6;
    hydrology { rivers = 0; lakes = false; }
  }
  ${preview(views[0], 'quality = high;')}
  ${preview(views[1], 'quality = balanced;')}
  ${preview(views[2], '')}
  ${preview(views[3], 'look = golden_hour; quality = high;')}
  ${preview(views[4], 'look = overcast_moody; quality = mobile;')}
  ${preview(views[5], '')}
  region island {
    landform = island;
    at = (0, 0);
    radius = 14;
    elevation = 10;
    climate = temperate;
  }
}`;

async function checkStagePolicy(
  asset: Awaited<ReturnType<typeof prepareObservation>>,
  browser: ChromeRenderer,
  signal: AbortSignal,
): Promise<void> {
  const view = asset.worldView;
  assert.ok(view);
  const bundle = view.bundles.get('sunset')!;
  const manifest = JSON.parse(bundle.manifestJson);
  const original = view.world.look;
  const override = presetLook('golden_hour');
  const urbanStages = deriveTimeStages(override, true);
  assert.notDeepEqual(urbanStages, deriveTimeStages(override));
  for (const atmosphereProfile of ['modern_urban', 'harbor_after_rain']) {
    const worldState = {
      ...manifest.worldState,
      atmosphereProfile,
      urbanStageLighting: true,
      timeStages: deriveTimeStages(original, true),
    };
    const urbanBundle = { ...bundle, manifestJson: JSON.stringify({ ...manifest, worldState }) };
    const bundles = new Map(view.bundles);
    for (const name of ['sunset', 'reset']) bundles.set(name, urbanBundle);
    const urbanAsset = { ...asset, worldView: { ...view, bundles } };
    await renderMedia(urbanAsset, 'sunset', browser, signal);
    assert.deepEqual(await browser.evaluate('AshfoxObserver.stages()'), {
      atmosphereProfile,
      defaultStage: override.anchorStage,
      timeStages: urbanStages,
    });
    await renderMedia(urbanAsset, 'reset', browser, signal);
    assert.deepEqual(await browser.evaluate('AshfoxObserver.stages()'), {
      atmosphereProfile,
      defaultStage: original.anchorStage,
      timeStages: worldState.timeStages,
    });
  }
}

function checkDeclarations(): void {
  assert.throws(
    () => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, quality: 'high', camera: 'top' }),
    /does not support quality/,
  );
  const read = (kind: Parameters<typeof validateSinglePreview>[0], quality: unknown) =>
    validateSinglePreview(
      kind,
      { name: 'tide', properties: { quality } },
      new Set(),
      'tide.ashfox',
    );
  for (const tier of Object.keys(LOOK_QUALITY_TIERS))
    assert.equal(read('world', tier).quality, tier);
  for (const invalid of ['cinema', 'constructor', '', 1, null])
    assert.throws(() => read('world', invalid), /Invalid quality/);
  for (const kind of ['model', 'structure', 'vfx'] as const)
    assert.equal(read(kind, 'high').quality, 'high');
  for (const kind of ['sprite', 'sound'] as const)
    assert.throws(() => read(kind, 'high'), /quality requires a 3D asset/);
}

// Observe the actual SDK draw state without changing the renderer or the requested tier.
const probe = `
import { Material } from 'three';
import { getActiveWorldPostLook } from '../../../../packages/library/sdk/three/core/worldAtmo';
import { load as loadWorld, capture } from '@ashfox/render-core/observation/browser';
export { capture };
let frame;
let state;
export function stages() {
  const { atmosphereProfile, defaultStage, timeStages } = state;
  return { atmosphereProfile, defaultStage, timeStages };
}
let disposed = 0;
const renderers = new Set();
export function load(payload) {
  state = undefined;
  frame = { stage: payload.world.stage, preset: payload.world.resolvedLook?.preset ?? null, look: payload.world.look, position: payload.world.camPos, fov: payload.world.fovDeg };
  loadWorld(payload);
}
export function report() { return { ...frame, disposed, renderers: renderers.size }; }
const before = Material.prototype.onBeforeRender;
Material.prototype.onBeforeRender = function(renderer, scene, ...args) {
  before.call(this, renderer, scene, ...args);
  if (this.uniforms?.uWaterCausticOctaves) {
    renderers.add(renderer);
    frame.active = getActiveWorldPostLook(scene)?.atmosphere?.preset;
    frame.activeStage = scene.userData.__ashfoxStage;
    const world = scene.children.find(group => group.userData.worldMeta);
    state = world.userData.worldMeta.worldState;
    frame.urbanStageLighting = state.urbanStageLighting;
    frame.water = this.uniforms.uWaterCausticOctaves.value;
    frame.shadows = scene.children.flatMap(group => group.children).filter(light => light.isDirectionalLight && light.castShadow)
      .map(light => light.shadow.mapSize.x);
  }
  if (this.name === 'AshfoxSsr') {
    const target = renderer.getRenderTarget();
    frame.ssr = [target.width, target.height];
    frame.iterations = this.defines.SSR_ITERATIONS;
    target.addEventListener('dispose', () => disposed++);
  }
};`;

async function bundleObserver(): Promise<string> {
  const { SDK_TEXT_LOADERS } = require('../../../../scripts/shared/sdkLibrary') as {
    readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
  };
  const result = await build({
    stdin: {
      contents: probe,
      resolveDir: __dirname,
    },
    bundle: true,
    platform: 'browser',
    globalName: 'AshfoxObserver',
    loader: SDK_TEXT_LOADERS,
    write: false,
  });
  return result.outputFiles[0]!.text;
}

async function verifyShots(file: string, browser: ChromeRenderer): Promise<void> {
  const asset = await prepareObservation(sealObservation({ file }), { previewViews: views });
  assert.ok(asset.worldView);
  assert.equal(new Set(asset.worldView.bundles.values()).size, 1);
  const signal = new AbortController().signal;
  const frames: string[] = [];
  const controls = readRenderControls({ look: 'golden_hour', quality: 'high' });
  for (const [i, name] of views.entries()) {
    const quality = i === 1 ? 'balanced' : 'high';
    const spec = LOOK_QUALITY_TIERS[quality];
    const media = await renderMedia(
      asset,
      name,
      browser,
      signal,
      name === 'flags' ? controls : undefined,
    );
    frames.push(createHash('sha256').update(media.bytes).digest('hex'));
    if (name === 'sunset') {
      assert.deepEqual(await browser.evaluate('AshfoxObserver.stages()'), {
        defaultStage: 'golden_hour',
        timeStages: deriveTimeStages(presetLook('golden_hour')),
      });
    }
    const preset = name === 'sunset' || name === 'flags' ? 'golden_hour' : null;
    assert.deepEqual(await browser.evaluate('AshfoxObserver.report()'), {
      stage: 'golden_hour',
      activeStage: 'golden_hour',
      urbanStageLighting: false,
      preset,
      active: preset ?? asset.worldView.world.look.preset,
      look: { quality, weather: 'rain', wetness: 0.4, rain: 0.25 },
      position: [32, 18, 44],
      fov: 52,
      water: spec.waterCausticOctaves,
      shadows: Array(spec.csmCascades).fill(spec.csmMapSize),
      ssr: [Math.floor(99 * spec.ssrScale), Math.floor(67 * spec.ssrScale)],
      iterations: spec.ssrMaxIterations,
      disposed: Math.min(i, 2),
      renderers: 1,
    });
  }
  assert.equal(LOOK_QUALITY_TIERS.balanced.ssrScale, 0.25);
  assert.equal(frames[2], frames[0]);
  assert.notEqual(frames[1], frames[0]);
  assert.notEqual(frames[3], frames[0]);
  assert.equal(frames[4], frames[3]);
  assert.equal(frames[5], frames[0]);
  await checkStagePolicy(asset, browser, signal);
}

async function run(): Promise<void> {
  checkDeclarations();
  await waitForMeshoptEncoder();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-quality-'));
  const globals = globalThis as typeof globalThis & { ASHFOX_OBSERVER_BUNDLE?: string };
  const previous = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  try {
    const file = path.join(temp, 'assets/worlds/tidal_glass.ashfox');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    globals.ASHFOX_OBSERVER_BUNDLE = await bundleObserver();
    await verifyShots(file, browser);
  } finally {
    await browser.close();
    if (previous === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
