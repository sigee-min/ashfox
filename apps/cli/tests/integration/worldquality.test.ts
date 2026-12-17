import { applyCameraDesign, writeWorldPreview } from './support/cameraPanel';
import { prepareWorldSnapshot } from '@ashfox/asset-build';
import { execFileSync } from 'node:child_process';
import { assertWorldPng } from './support/worldframe';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba, waitForMeshoptEncoder } from '@ashfox/engine-core';
import { LOOK_QUALITY_TIERS } from '@ashfox/engine-core/exports/worldSdk';
import { build, type BuildOptions } from 'esbuild';
import { NeutralToneMapping, SRGBColorSpace } from 'three';
import { deriveTimeStages } from '../../../../packages/engine-core/src/compiler/world/atmoLook';
import { gradeTint } from '../../../../packages/library/sdk/spec/grade';
import { captureWorldState } from '../../../../packages/render-core/src/captureStages';
import { presetLook } from '../../src/observe/studioLook';
import { validateSinglePreview } from '../../../../packages/engine-core/src/project/directory/previewDecl';
import { DEFAULT_VIEW, readRenderControls } from '@ashfox/render-core/observation/contract';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { ChromeRenderer } from '../../src/observe/chrome';
import { renderMedia } from '../../src/observe/operations';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';

const views = ['lagoon', 'reef', 'inlet', 'sunset', 'flags', 'reset', 'dim'] as const;
const transparentViews = ['clear_normal', 'clear_dim'] as const;
const preview = (name: string, options: string) => `
  preview ${name} {
    camera = perspective;
    at = (32, 18, 44);
    target = (0, 6, 0);
    camera { fov = 52; }
    size = (99, 67);
    stage = golden_hour;
    weather = rain;
    wetness = 0.4;
    rain = 0.25;
    ${options}
  }`;

const transparentPreview = (name: string, ev: number) =>
  preview(name, 'background = transparent;').replace(
    'fov = 52;',
    `fov = 52; exposure_mode = manual; ev_compensation = ${ev};`,
  );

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
  ${preview(views[3], '')}
  ${preview(views[4], 'look = overcast_moody; quality = mobile;')}
  ${preview(views[5], '')}
  ${preview(views[6], '').replace('fov = 52;', 'fov = 52; exposure_mode = manual; ev_compensation = -2;')}
  ${transparentPreview(transparentViews[0], 0)}
  ${transparentPreview(transparentViews[1], -2)}
  region island {
    landform = island;
    at = (0, 0);
    radius = 14;
    elevation = 10;
    climate = temperate;
  }
}`;

// Profile policy only changes metadata. Exercise it without reloading and drawing
// a second world per profile. The real sunset and reset frames check the renderer.
function checkStagePolicy(original: ReturnType<typeof presetLook>): void {
  const override = presetLook('golden_hour');
  const urbanStages = deriveTimeStages(override, true);
  assert.notDeepEqual(urbanStages, deriveTimeStages(override));
  for (const atmosphereProfile of ['modern_urban', 'harbor_after_rain']) {
    const worldState = {
      atmosphereProfile,
      urbanStageLighting: true,
      defaultStage: original.anchorStage,
      timeStages: deriveTimeStages(original, true),
    };
    const snapshot = structuredClone(worldState);
    assert.deepEqual(captureWorldState(worldState, override), {
      ...snapshot,
      defaultStage: override.anchorStage,
      timeStages: urbanStages,
    });
    assert.deepEqual(worldState, snapshot);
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
import { FogExp2, Material } from 'three';
import { load as loadWorld, capture } from '@ashfox/render-core/observation/browser';
export { capture };
let frame;
let previousPayload;
let state;
export function stages() {
  const { atmosphereProfile, defaultStage, timeStages } = state;
  return { atmosphereProfile, defaultStage, timeStages };
}
let disposed = 0;
const trackedSkies = new WeakSet();
const renderers = new Set();
export function load(payload) {
  state = undefined;
  previousPayload=JSON.stringify(payload.world);
  frame = { stage: payload.world.stage, preset: payload.world.resolvedLook.preset, look: payload.world.look, position: payload.world.camPos, fov: payload.world.resolvedCamera.fov };
  loadWorld(payload);
}
export function serialized(){return previousPayload;}
export function report() { return { ...frame, disposed, renderers: renderers.size }; }
const before = Material.prototype.onBeforeRender;
Material.prototype.onBeforeRender = function(renderer, scene, ...args) {
  before.call(this, renderer, scene, ...args);
  if (this.userData?.__ashfoxAerialBound) {
    frame.shadowFilter = this.defines?.ASHFOX_CSM_PCSS ? 'pcss' : 'pcf';
  }
  if (this.name === 'world_sky') {
    frame.clouds = this.uniforms.uCloudLayers.value;
    frame.gradeCool = this.uniforms.uGradeCool.value.toArray();
    frame.gradeWarm = this.uniforms.uGradeWarm.value.toArray();
    if (!trackedSkies.has(this)) {
      trackedSkies.add(this);
      this.addEventListener('dispose', () => disposed++);
    }
  }
  if (this.uniforms?.uWaterCausticOctaves) {
    const owner = scene.userData?.__ashfoxOwnerScene ?? scene;
    renderers.add(renderer);
    const world = owner.children.find(group => group.userData.worldMeta);
    state = world.userData.worldMeta.worldState;
    frame.active = world.userData.worldMeta.atmosphere?.preset;
    frame.activeStage = owner.userData.__ashfoxStage;
    frame.urbanStageLighting = state.urbanStageLighting;
    frame.water = this.uniforms.uWaterCausticOctaves.value;
    frame.shadows = owner.children.flatMap(group => group.children).filter(light => light.isDirectionalLight && light.castShadow)
      .map(light => light.shadow.mapSize.x);
    frame.toneMapping = renderer.toneMapping;
    frame.outputColorSpace = renderer.outputColorSpace;
    frame.exposure = renderer.toneMappingExposure;
    frame.drawSize = [renderer.domElement.width, renderer.domElement.height];
    const aerial = owner.userData.__ashfoxAerial;
    frame.fogMatchesAerial =
      owner.fog instanceof FogExp2 &&
      owner.fog.density > 0 &&
      owner.fog.density === aerial?.uAerialFogDensity?.value;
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

async function verifyShots(file: string, browser: ChromeRenderer): Promise<string> {
  const snapshot = sealObservation({ file });
  const asset = await prepareObservation(snapshot, {
    previewViews: [...views, ...transparentViews],
  });
  assert.ok(asset.worldView);
  assert.equal(new Set(asset.worldView.bundles.values()).size, 1);
  const signal = new AbortController().signal;
  const frames: string[] = [];
  let declarationPayload: unknown;
  const controls = readRenderControls({
    look: 'golden_hour',
    quality: 'high',
    cameraPreset: 'portrait_subject',
    cameraSet: ['focus=subject'],
  });
  const flags = prepareWorldSnapshot(snapshot, undefined, {
    previewViews: ['flags'],
    controls,
  });
  const declared = asset.declarations.previews.find((p) => p.name === 'sunset')!;
  const flagged = flags.declarations.previews.find((p) => p.name === 'flags')!;
  assert.equal(JSON.stringify(flagged.resolvedCamera), JSON.stringify(declared.resolvedCamera));
  assert.equal(flagged.resolvedCamera?.exposure.exposureEv, flagged.resolvedLook?.exposureEv);
  for (const [i, name] of views.entries()) {
    const quality = i === 1 ? 'balanced' : 'high';
    const spec = LOOK_QUALITY_TIERS[quality];
    const media = await renderMedia(
      name === 'flags' ? { ...asset, declarations: flags.declarations } : asset,
      name,
      browser,
      signal,
      name === 'flags' ? controls : undefined,
    );
    if (name === 'sunset')
      declarationPayload = await browser.evaluate('AshfoxObserver.serialized()');
    if (name === 'flags')
      assert.equal(await browser.evaluate('AshfoxObserver.serialized()'), declarationPayload);
    assertWorldPng(media.bytes, 99, 67, name);
    frames.push(createHash('sha256').update(media.bytes).digest('hex'));
    if (name === 'sunset' || name === 'reset') {
      const expected: ReturnType<typeof presetLook> =
        name === 'sunset' ? presetLook('golden_hour') : asset.worldView.world.look;
      assert.deepEqual(await browser.evaluate('AshfoxObserver.stages()'), {
        defaultStage: expected.anchorStage,
        timeStages: deriveTimeStages(expected),
      });
    }
    const expectedLook: ReturnType<typeof presetLook> =
      name === 'sunset' || name === 'flags'
        ? presetLook('golden_hour')
        : asset.worldView.world.look;
    const preset: string = expectedLook.preset;
    const previewDecl = (name === 'flags' ? flags.declarations : asset.declarations).previews.find(
      (p) => p.name === name,
    )!;
    const expectedExposure =
      2 ** (previewDecl.resolvedCamera?.exposure.targetEv ?? expectedLook.exposureEv);
    const cool = { r: 1, g: 1, b: 1 };
    const warm = { r: 1, g: 1, b: 1 };
    gradeTint(
      {
        r: expectedLook.grade.coolRgb[0],
        g: expectedLook.grade.coolRgb[1],
        b: expectedLook.grade.coolRgb[2],
      },
      cool,
    );
    gradeTint(
      {
        r: expectedLook.grade.warmRgb[0],
        g: expectedLook.grade.warmRgb[1],
        b: expectedLook.grade.warmRgb[2],
      },
      warm,
    );
    assert.deepEqual(await browser.evaluate('AshfoxObserver.report()'), {
      stage: 'golden_hour',
      activeStage: 'golden_hour',
      urbanStageLighting: false,
      preset,
      active: preset,
      look: { quality, weather: 'rain', wetness: 0.4, rain: 0.25 },
      position: [32, 18, 44],
      fov: 52,
      water: spec.waterCausticOctaves,
      shadows: Array(spec.csmCascades).fill(spec.csmMapSize),
      shadowFilter: spec.shadowFilter,
      clouds: spec.cloudLayers,
      gradeCool: [cool.r, cool.g, cool.b],
      gradeWarm: [warm.r, warm.g, warm.b],
      toneMapping: NeutralToneMapping,
      outputColorSpace: SRGBColorSpace,
      exposure: expectedExposure,
      drawSize: [99, 67],
      fogMatchesAerial: true,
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
  assert.notEqual(frames[6], frames[5]);
  const foreground = async (name: string) => {
    const media = await renderMedia(asset, name, browser, signal);
    const image = decodePngBytesRgba(media.bytes);
    assert.ok(image);
    const alpha = image.rgba.filter((_, i) => i % 4 === 3);
    assert.ok(alpha.includes(0) && alpha.includes(255));
    let rgb = 0;
    for (let i = 0; i < image.rgba.length; i += 4) {
      if (image.rgba[i + 3] === 255)
        rgb += image.rgba[i]! + image.rgba[i + 1]! + image.rgba[i + 2]!;
    }
    return { alpha, rgb };
  };
  const normal = await foreground(transparentViews[0]);
  const dim = await foreground(transparentViews[1]);
  assert.deepEqual(dim.alpha, normal.alpha);
  assert.ok(dim.rgb < normal.rgb, 'manual -2 EV darkens transparent world foreground');
  checkStagePolicy(asset.worldView.world.look);
  return frames[3]!;
}

async function run(): Promise<void> {
  checkDeclarations();
  await waitForMeshoptEncoder();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-quality-'));
  const globals = globalThis as typeof globalThis & {
    ASHFOX_OBSERVER_BUNDLE?: string;
  };
  const previous = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  try {
    const file = path.join(temp, 'assets/worlds/tidal_glass.ashfox');
    fs.mkdirSync(path.dirname(file), { recursive: true });

    let edited = source;
    for (const [key, value] of Object.entries({
      preset: 'portrait_subject',
      quality: 'high',
      look: 'golden_hour',
      focus: 'subject',
    })) {
      edited = writeWorldPreview(edited, 'sunset', key, value);
      assert.equal(writeWorldPreview(edited, 'sunset', key, value), edited);
    }
    edited = applyCameraDesign(edited, 'default', 'sunset');
    assert.equal(applyCameraDesign(edited, 'default', 'sunset'), edited);
    fs.writeFileSync(file, edited);
    globals.ASHFOX_OBSERVER_BUNDLE = await bundleObserver();
    const declaredHash = await verifyShots(file, browser);
    await browser.close();
    // A fresh CLI process must carry the flags across the preparation worker boundary.
    const flagged = execFileSync(
      process.execPath,
      [
        path.resolve(__dirname, '../../dist/ashfox.cjs'),
        'render',
        file,
        '--view',
        'flags',
        '--camera',
        'portrait_subject',
        '--camera-set',
        'focus=subject',
        '--look',
        'golden_hour',
        '--quality',
        'high',
      ],
      { timeout: 55000 },
    );
    assert.equal(flagged.subarray(1, 4).toString(), 'PNG');
    assert.equal(createHash('sha256').update(flagged).digest('hex'), declaredHash);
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
