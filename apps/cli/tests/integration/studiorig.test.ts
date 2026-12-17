import { after, test } from 'node:test';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import { validateSinglePreview } from '../../../../packages/engine-core/src/project/directory/previewDecl';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import { loadModelGlbScene } from '../../../../packages/render-core/src/glbModel';
import { isThreeMesh } from '../../../../packages/render-core/src/threeGuards';
import {
  glbLook,
  type StudioOptions,
} from '../../../../packages/render-core/src/viewportEnvironment';
import {
  closeSharedChrome,
  runBrowserModule,
} from '../../../../packages/engine-core/tests/support/chromeHarness';
import { atmosphereFromLook } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import { DEFAULT_VIEW, readRenderControls } from '@ashfox/render-core/observation/contract';
import { runMediaCommand } from '../../src/observe/cli';
import { resolveValidatedPreviewView } from '../../src/observe/viewValidation';
import { captureStudio, presetLook } from '../../src/observe/studioLook';

import { studioSources, studioFixture, studioPresets } from './support/studiocapture';
import { prepare, sealObservation } from '../../src/observe/prepare';

for (const [name, source] of studioSources) {
  for (const preset of studioPresets) {
    const { product } = prepare(sealObservation(studioFixture(name, source, preset)));
    assert.ok(product?.kind === 'model' || product?.kind === 'structure');
    assert.equal(product.look.preset, preset);
  }
}
const noon = presetLook('sunlit_voxel');
const evening = presetLook('golden_hour');
const night = presetLook('moonlit_lantern');
const mist = { altitude: 22, density: 0.028 };
assert.deepEqual(noon.bounce.skyRgb, [0.4, 0.4, 0.4]);
assert.equal(noon.grade.contrast, 1);
assert.equal(noon.grade.saturation, 1);
const dry = atmosphereFromLook(noon);
assert.ok(!Object.hasOwn(dry, 'valleyMist'));
assert.deepEqual(atmosphereFromLook({ ...noon, valleyMist: mist }), {
  ...dry,
  valleyMist: mist,
});
assert.equal(dry.sunElevationDeg, noon.sun.elevationDeg);
assert.deepEqual(dry.skyBounceRgb, noon.bounce.skyRgb);
assert.equal(captureStudio(DEFAULT_VIEW, evening).look, evening);

assert.equal(captureStudio({ ...DEFAULT_VIEW, sheet: 'exterior' }, night).look, night);
assert.equal(captureStudio(DEFAULT_VIEW, noon).quality, 'high');
for (const kind of ['model', 'structure', 'vfx', 'world'] as const) {
  for (const look of studioPresets) {
    const controls = readRenderControls({ look, quality: 'balanced' });
    const preview = { name: 'sample', look, quality: 'balanced' } as const;
    const declared = resolveValidatedPreviewView(
      kind,
      { previews: [preview], outputs: [] },
      'sample',
      false,
    );
    const flagged = resolveValidatedPreviewView(
      kind,
      {
        previews: [{ name: 'sample', look: 'overcast_moody', quality: 'mobile' }],
        outputs: [],
      },
      'sample',
      false,
      controls,
    );
    assert.deepEqual(flagged, declared);
    const studio = captureStudio(flagged.view, evening);
    assert.equal(studio.look.preset, look);
    assert.equal(studio.quality, 'balanced');
  }
}
assert.throws(
  () =>
    glbLook({
      userData: { ashfox: { look: { ...noon, backdrop: 'neutral' } } },
    }),
  /unknown field/,
);

const BROWSER_STUDIO_RIG = `
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { atmosphereFromLook } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import { getActiveWorldPostLook } from '../../../../packages/library/sdk/three/core/worldAtmo';
import {
  createStudioEnvironment,
  type StudioOptions,
} from '../../../../packages/render-core/src/viewportEnvironment';

function meanRgb(renderer: THREE.WebGLRenderer, w: number, h: number): [number, number, number] {
  const gl = renderer.getContext();
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < px.length; i += 4) { r += px[i]!; g += px[i + 1]!; b += px[i + 2]!; }
  const n = w * h;
  return [r / n, g / n, b / n];
}

export async function run(cases: Record<string, StudioOptions>) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(80, 60);
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
  const gl = renderer.getContext();
  const out: Record<string, {
    pcssMatch: boolean;
    hasEnv: boolean;
    skyMatch: boolean;
    cascadeCountMatch: boolean;
    lightingBefore: number[][];
    lightingAfterNeutral: number[][];
    envPreserved: boolean;
    bounceMatch: boolean;
    atmoMatch: boolean;
    skyRgb: [number, number, number];
    neutralRgb: [number, number, number];
    disposedClean: boolean;
    leakedTextures: number;
    glErr: number;
  }> = {};

  // Warm up Three.js one-time internal renderer texture before per-case leak accounting.
  {
    const ws = new THREE.Scene();
    const wc = new THREE.PerspectiveCamera(40, 4 / 3, 0.1, 100);
    const first = Object.values(cases)[0]!;
    const warm = createStudioEnvironment(renderer, ws, wc, first);
    const warmBox = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    ws.add(warmBox);
    warm.prepare(warmBox);
    warm.render(wc);
    warm.dispose();
    warmBox.geometry.dispose();
    warmBox.material.dispose();
  }

  for (const [key, options] of Object.entries(cases)) {
    const baseTextures = renderer.info.memory.textures;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 4 / 3, 0.1, 100);
    camera.position.set(0, 1.5, 4);
    camera.lookAt(0, 0, 0);
    const studio = createStudioEnvironment(renderer, scene, camera, options);
    const subject = new THREE.Mesh(
      new THREE.BoxGeometry(),
      new THREE.MeshStandardMaterial({ color: 0xc0c0c0 }),
    );
    scene.add(subject);
    studio.prepare(subject);
    studio.prepare(subject);
    const pcssMatch =
      (subject.material.defines?.ASHFOX_CSM_PCSS !== undefined) ===
      (LOOK_QUALITY_TIERS[options.quality].shadowFilter === 'pcss');
    let hasEnv = false;
    let skyMatch = false;
    let cascadeCountMatch = false;
    let lightingBefore: number[][] = [];
    let lightingAfterNeutral: number[][] = [];
    let envPreserved = false;
    let bounceMatch = false;
    let atmoMatch = false;
    let skyRgb: [number, number, number] = [0, 0, 0];
    let neutralRgb: [number, number, number] = [0, 0, 0];
    try {
      const environment = scene.environment;
      hasEnv = Boolean(environment);
      const sky = scene.getObjectByName('ashfoxWorldSky');
      skyMatch = Boolean(sky) && sky!.visible === (options.backdrop === 'sky');
      const sun = scene.getObjectsByProperty('isDirectionalLight', true) as THREE.DirectionalLight[];
      cascadeCountMatch = sun.length === LOOK_QUALITY_TIERS[options.quality].csmCascades;
      const readLights = () => sun.map((l) => [l.intensity, ...l.color.toArray()]);
      lightingBefore = readLights();
      studio.render(camera);
      skyRgb = meanRgb(renderer, 80, 60);
      studio.setBackdrop('neutral');
      envPreserved = sky!.visible === false && scene.environment === environment;
      lightingAfterNeutral = readLights();
      studio.render(camera);
      neutralRgb = meanRgb(renderer, 80, 60);
      const fill = scene.getObjectByProperty('isHemisphereLight', true);
      if (fill instanceof THREE.HemisphereLight) {
        const skyBounce = options.look.bounce.skyRgb;
        const peak = Math.max(...skyBounce);
        const col = fill.color.toArray();
        bounceMatch =
          Math.abs(fill.intensity - Math.PI * peak) < 1e-6 &&
          skyBounce.every((c, i) => Math.abs(col[i]! - c / peak) < 1e-6);
      }
      atmoMatch =
        JSON.stringify(getActiveWorldPostLook(scene)?.atmosphere) ===
        JSON.stringify(atmosphereFromLook(options.look));
    } finally {
      studio.dispose();
      subject.removeFromParent();
      subject.geometry.dispose();
      subject.material.dispose();
    }
    const disposedClean = scene.environment === null && scene.children.length === 0;
    out[key] = {
      pcssMatch,
      hasEnv,
      skyMatch,
      cascadeCountMatch,
      lightingBefore,
      lightingAfterNeutral,
      envPreserved,
      bounceMatch,
      atmoMatch,
      skyRgb,
      neutralRgb,
      disposedClean,
      leakedTextures: renderer.info.memory.textures - baseTextures,
      glErr: gl.getError(),
    };
  }
  renderer.dispose();
  return out;
}
`;

test('studio environment renders matching lighting across capture, dev, landing and night in WebGL2', async () => {
  const cases: Record<string, StudioOptions> = {};
  for (const quality of ['high', 'balanced'] as const) {
    const cap = { ...captureStudio(DEFAULT_VIEW, noon), quality };
    cases[`${quality}_capture`] = cap;
    cases[`${quality}_dev`] = { look: noon, quality, backdrop: 'sky' };
    cases[`${quality}_landing`] = {
      look: glbLook({ userData: { ashfox: { look: noon } } })!,
      quality,
      backdrop: 'neutral',
    };
    cases[`${quality}_night`] = { ...cap, look: night };
  }
  const results = await runBrowserModule<
    Record<
      string,
      {
        pcssMatch: boolean;
        hasEnv: boolean;
        skyMatch: boolean;
        cascadeCountMatch: boolean;
        lightingBefore: number[][];
        lightingAfterNeutral: number[][];
        envPreserved: boolean;
        bounceMatch: boolean;
        atmoMatch: boolean;
        skyRgb: [number, number, number];
        neutralRgb: [number, number, number];
        disposedClean: boolean;
        leakedTextures: number;
        glErr: number;
      }
    >
  >(
    BROWSER_STUDIO_RIG,
    cases,
    path.resolve(__dirname, '../../../../packages/engine-core/tests/support'),
  );
  for (const [key, r] of Object.entries(results)) {
    assert.equal(r.glErr, 0, `${key}: zero WebGL2 errors`);
    assert.equal(r.pcssMatch, true, `${key}: PCSS define matches tier`);
    assert.equal(r.hasEnv, true, `${key}: real PMREM scene.environment populated`);
    assert.equal(r.skyMatch, true, `${key}: sky visibility matches backdrop`);
    assert.equal(r.cascadeCountMatch, true, `${key}: CSM cascade count matches tier`);
    assert.deepEqual(
      r.lightingAfterNeutral,
      r.lightingBefore,
      `${key}: neutral backdrop preserves sun`,
    );
    assert.equal(r.envPreserved, true, `${key}: neutral backdrop preserves PMREM`);
    assert.equal(r.bounceMatch, true, `${key}: hemisphere bounce matches look`);
    assert.equal(r.atmoMatch, true, `${key}: atmosphere matches look`);
    assert.equal(r.disposedClean, true, `${key}: dispose clears scene & environment`);
    assert.equal(r.leakedTextures, 0, `${key}: zero leaked textures`);
  }
  for (const quality of ['high', 'balanced'] as const) {
    const cap = results[`${quality}_capture`]!;
    const dev = results[`${quality}_dev`]!;
    const landing = results[`${quality}_landing`]!;
    const nightRes = results[`${quality}_night`]!;
    assert.deepEqual(dev.lightingBefore, cap.lightingBefore);
    assert.deepEqual(landing.lightingBefore, cap.lightingBefore);
    assert.notDeepEqual(nightRes.lightingBefore, cap.lightingBefore);
    // Real rendered sky vs neutral backdrop and noon vs night produce distinct pixels.
    const skyVsNeutral = Math.hypot(
      cap.skyRgb[0] - cap.neutralRgb[0],
      cap.skyRgb[1] - cap.neutralRgb[1],
      cap.skyRgb[2] - cap.neutralRgb[2],
    );
    const noonVsNight = Math.hypot(
      cap.skyRgb[0] - nightRes.skyRgb[0],
      cap.skyRgb[1] - nightRes.skyRgb[1],
      cap.skyRgb[2] - nightRes.skyRgb[2],
    );
    assert.ok(skyVsNeutral > 5, `${quality}: sky backdrop differs from neutral (${skyVsNeutral})`);
    assert.ok(noonVsNight > 15, `${quality}: noon differs from night (${noonVsNight})`);
  }
});

const devSceneSrc = fs.readFileSync(
  path.resolve(__dirname, '../../../../packages/render-core/src/devViewer/state.ts'),
  'utf8',
);
assert.match(
  devSceneSrc,
  /mountModelContent[\s\S]*loadModelGlbScene\(doc,[\s\S]*preservePartNodes:\s*true/,
  'devViewer mountModelContent preserves part nodes for per-part userData.nodeId inspection',
);

async function checkRenderArguments(): Promise<void> {
  const render = (...args: string[]) =>
    runMediaCommand(
      ['render', 'test.ashfox', ...args],
      process.execPath,
      new AbortController().signal,
    );
  for (const flag of ['--look', '--quality']) {
    for (const bad of ['constructor', 'unknown', '', 'day'])
      await assert.rejects(render(flag, bad), /Invalid/);
    await assert.rejects(render(flag), /Missing/);
    await assert.rejects(render(flag, 'x', flag, 'y'), /Duplicate/);
  }
  const { parseWorldSource } =
    require('@ashfox/engine-core') as typeof import('@ashfox/engine-core');
  for (const [flag, value, field] of [
    ['--camera', 'unknown', 'preset = unknown'],
    ['--camera-set', 'unknown=5', 'unknown = 5'],
  ] as const) {
    let diagnostic = '';
    try {
      const world = parseWorldSource(
        'ashfox 1 world invalid { terrain { size = 64u; chunk_size = 64u; seed = 1; } region core { landform = continent; at = (0,0); radius = 24; elevation = 12; climate = temperate; } preview { camera { ' +
          field +
          '; } } }',
        'invalid.ashfox',
      );
      // Open preset references are checked at binding, after the field syntax.
      testCameraResolver().resolve('world_preview', 0, world.previews[0]!.camera);
    } catch (error) {
      diagnostic = (error as { diagnostics: { message: string }[] }).diagnostics[0]!.message;
    }
    assert.match(diagnostic, /camera/i);
    await assert.rejects(render(flag, value), { message: diagnostic });
  }
  for (const key of ['distance', 'max_coc_px', 'preset', 'ev_compensation', 'constructor']) {
    await assert.rejects(render('--camera-set', key + '=1'), /Unknown camera field/);
  }
  await assert.rejects(
    render('--camera-set', 'fov=51', '--camera-set', 'fov=45'),
    /Duplicate camera field/,
  );
  await assert.rejects(
    render(
      '--camera',
      'portrait_subject',
      '--camera-set',
      'aperture=2',
      '--camera-set',
      'ev=-1',
      '--camera-set',
      'focus=subject',
      '--camera-set',
      'fov=60',
      '--view',
      'a',
      '--view',
      'b',
    ),
    /Multiple --view/,
  );
  // Valid controls reach output validation before any source or browser is opened.
  for (const look of studioPresets)
    await assert.rejects(
      render('--look', look, '--quality', 'balanced', '--view', 'a', '--view', 'b'),
      /Multiple --view values require --output/,
    );
}

test('render CLI arguments and preservePartNodes contract', async () => {
  await checkRenderArguments();
  const doc = exportProject().document;
  for (const look of [noon, evening, night]) {
    const model = await loadModelGlbScene(doc, { glbMeta: { look } });
    try {
      assert.deepEqual(model.look, look);
    } finally {
      model.dispose();
    }
  }
  const partModel = await loadModelGlbScene(doc, {
    showSkeleton: true,
    showTextures: false,
    showWireframe: false,
    preservePartNodes: true,
  });
  const partIds = partModel.selectable
    .filter((o): o is THREE.Mesh => isThreeMesh(o) && !o.userData.overlay)
    .map((m) => m.userData.nodeId)
    .filter((id): id is string => typeof id === 'string');
  assert.ok(partIds.length > 0, 'preservePartNodes assigns userData.nodeId to part meshes');
  for (const id of partIds) {
    const node = doc.scene.nodes[id];
    assert.ok(node && (node.kind === 'cube' || node.kind === 'plane'), `part id ${id} exists`);
  }
  partModel.dispose();
});

for (const kind of ['model', 'structure', 'world', 'sprite', 'vfx', 'sound'] as const) {
  for (const sheet of [
    'inspect',
    'turnaround',
    'exterior',
    'interior',
    'cutaway',
    'flipbook',
  ] as const) {
    const declaration = () =>
      validateSinglePreview(
        kind,
        { name: 'sample', properties: { sheet } },
        new Set(),
        'test.ashfox',
      );
    const cli = () =>
      resolveValidatedPreviewView(
        kind,
        { outputs: [], previews: [{ name: 'sample', sheet }] },
        'sample',
        false,
      );
    const allowed =
      kind === 'structure' ||
      (kind !== 'world' &&
        (sheet === 'inspect' ||
          sheet === 'flipbook' ||
          (kind === 'model' && sheet === 'turnaround')));
    for (const check of [declaration, cli]) {
      if (allowed) assert.doesNotThrow(check, kind + ' ' + sheet);
      else assert.throws(check, /sheet/, kind + ' ' + sheet);
    }
  }
}

const BROWSER_MODEL_SHEETS = `
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { capture, load } from '../../../../packages/render-core/src/observation/browser';
import { DEFAULT_VIEW } from '../../../../packages/render-core/src/observation/contract';

export async function run(p: { document: any; studio: any }) {
  await waitForMeshoptEncoder();
  load({ document: p.document, studio: p.studio });
  const sheets: Record<string, { mime: string; data: string }> = {};
  try {
    for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
      sheets[sheet] = await capture(
        { ...DEFAULT_VIEW, sheet, textures: false, width: 128, height: 96 },
        false,
      );
    }
    const repeat = await capture(
      { ...DEFAULT_VIEW, sheet: 'turnaround', textures: false, width: 128, height: 96 },
      false,
    );
    load({});
    let emptyFailed = false;
    try {
      await capture({ ...DEFAULT_VIEW, sheet: 'turnaround', width: 128, height: 96 }, false);
    } catch (e) {
      emptyFailed = /No renderable asset loaded/.test(String(e));
    }
    load({ document: p.document, studio: p.studio });
    const remount = await capture(
      { ...DEFAULT_VIEW, sheet: 'turnaround', textures: false, width: 128, height: 96 },
      false,
    );
    return { sheets, repeatData: repeat.data, emptyFailed, remountData: remount.data };
  } finally {
    load({});
  }
}
`;

test('model sheets render real WebGL2+Canvas2D tiles, deterministic PNGs, failure & remount', async () => {
  const studio = { look: presetLook('sunlit_voxel'), quality: 'high', backdrop: 'sky' } as const;
  const res = await runBrowserModule<{
    sheets: Record<string, { mime: string; data: string }>;
    repeatData: string;
    emptyFailed: boolean;
    remountData: string;
  }>(
    BROWSER_MODEL_SHEETS,
    { document: exportProject().document, studio },
    path.resolve(__dirname, '../../../../packages/engine-core/tests/support'),
  );
  assert.equal(res.emptyFailed, true, 'capture fails closed when no asset is loaded');
  assert.equal(res.repeatData, res.sheets.turnaround!.data, 'repeated sheet render deterministic');
  assert.equal(
    res.remountData,
    res.sheets.turnaround!.data,
    'remounted sheet render deterministic',
  );
  for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
    const entry = res.sheets[sheet]!;
    assert.equal(entry.mime, 'image/png');
    const image = decodePngBytesRgba(Buffer.from(entry.data, 'base64'));
    assert.ok(image);
    assert.deepEqual([image.width, image.height], [128, 96]);
    const cols = sheet === 'flipbook' ? 4 : 2;
    const tw = 128 / cols;
    const th = 96 / cols;
    for (let i = 0; i < cols * cols; i += 1) {
      const tx = (i % cols) * tw;
      const ty = Math.floor(i / cols) * th;
      const seen = new Set<number>();
      for (let y = ty + 2; y < ty + th - 2; y += 1) {
        for (let x = tx + 2; x < tx + tw - 2; x += 1) {
          const off = (y * 128 + x) * 4;
          seen.add((image.rgba[off]! << 16) | (image.rgba[off + 1]! << 8) | image.rgba[off + 2]!);
        }
      }
      assert.ok(seen.size > 2, `${sheet} tile ${i} must render non-uniform pixels`);
    }
    if (sheet !== 'flipbook') {
      // Dark divider pixel at (x=63, y=47) composed between the 2x2 tiles.
      const div = (47 * 128 + 63) * 4;
      assert.deepEqual([image.rgba[div], image.rgba[div + 1], image.rgba[div + 2]], [22, 25, 31]);
    }
  }
});

after(async () => {
  await closeSharedChrome();
});
