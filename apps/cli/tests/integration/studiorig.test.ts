import { presetLook } from '../../../../packages/engine-core/tests/support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';
import * as THREE from 'three';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import {
  captureStudio,
  DEFAULT_VIEW,
  type StudioOptions,
} from '@ashfox/render-core/observation/contract';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import {
  closeSharedChrome,
  runBrowserModule,
  THREE_TEST_PRELUDE,
} from '../../../../packages/engine-core/tests/support/chromeHarness';
import { loadModelGlbScene } from '../../../../packages/render-core/src/glbModel';
import { isThreeMesh } from '../../../../packages/render-core/src/threeGuards';
import { glbLook } from '../../../../packages/render-core/src/viewportEnvironment';
import { runMediaCommand } from '../../src/observe/cli';
import { studioPresets } from './support/studiocapture';

const noon = presetLook('sunlit_voxel');
const night = presetLook('moonlit_lantern');
assert.throws(
  () =>
    glbLook({
      userData: { ashfox: { look: { ...noon, backdrop: 'neutral' } } },
    }),
  /unknown field/,
);

// 1. Real Chrome WebGL2 studio lighting parity across capture, dev, landing and night.
const BROWSER_STUDIO_RIG = `
import * as THREE from 'three';
import { STOCK_QUALITY } from '../../../../packages/library/sdk/spec/look';
import type { StudioOptions } from '../../../../packages/render-core/src/observation/contract';
import { createStudioEnvironment } from '../../../../packages/render-core/src/viewportEnvironment';
function meanRgb(r: THREE.WebGLRenderer, w: number, h: number): [number, number, number] {
  const gl = r.getContext(), px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let R = 0, G = 0, B = 0;
  for (let i = 0; i < px.length; i += 4) { R += px[i]!; G += px[i + 1]!; B += px[i + 2]!; }
  return [R / (w * h), G / (w * h), B / (w * h)];
}
${THREE_TEST_PRELUDE}
export async function run(cases: Record<string, StudioOptions>) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(80, 60);
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  const out: Record<string, any> = {}, seen = new Map<string, any>();
  const mount = (options: StudioOptions) => {
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, 4 / 3, 0.1, 100);
    camera.position.set(0, 1.5, 4); camera.lookAt(0, 0, 0);
    const studio = createStudioEnvironment(renderer, scene, camera, options);
    const subject = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xc0c0c0 }));
    scene.add(subject); studio.prepare(subject);
    const dispose = () => { studio.dispose(); subject.removeFromParent(); subject.geometry.dispose(); subject.material.dispose(); };
    return { scene, camera, studio, subject, dispose };
  };
  { const ws = new THREE.Scene(), wb = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()); ws.add(wb); renderer.render(ws, new THREE.PerspectiveCamera()); wb.geometry.dispose(); wb.material.dispose(); }
  const idleTextures = renderer.info.memory.textures;
  // Disposing the last studio of a renderer releases its programs, and software GL takes seconds to
  // compile each again: one studio of each tier and sky stays mounted while the cases come and go.
  const held = [cases.high_capture!, cases.high_night!, cases.balanced_capture!].map((options) => {
    const kept = mount(options);
    kept.studio.render(kept.camera);
    return kept;
  });
  for (const [key, options] of Object.entries(cases)) {
    const wantSky = key.endsWith('_capture') || key.endsWith('_night'), wantNeutral = key.endsWith('_capture');
    const sig = JSON.stringify([options.quality, options.backdrop, options.look, options.resolvedCamera]);
    const hit = seen.get(sig); if (hit && (!wantSky || hit.skyRgb) && (!wantNeutral || hit.neutralRgb)) { out[key] = hit; continue; }
    const baseTextures = renderer.info.memory.textures;
    const { scene, camera, studio, subject, dispose } = mount(options);
    const pcssMatch = (subject.material.defines?.ASHFOX_CSM_PCSS !== undefined) === (STOCK_QUALITY[options.quality].shadowFilter === 'pcss');
    let hasEnv = false, skyMatch = false, cascadeCountMatch = false, envPreserved = false, lightingBefore: number[][] = [], lightingAfterNeutral: number[][] = [];
    let skyRgb: [number, number, number] | undefined, neutralRgb: [number, number, number] | undefined;
    try {
      const env = scene.environment; hasEnv = Boolean(env);
      const sky = scene.getObjectByName('ashfoxWorldSky'); skyMatch = Boolean(sky) && sky!.visible === (options.backdrop === 'sky');
      const sun = scene.getObjectsByProperty('isDirectionalLight', true) as THREE.DirectionalLight[];
      cascadeCountMatch = sun.length === STOCK_QUALITY[options.quality].csmCascades;
      const readLights = () => sun.map((l) => [l.intensity, ...l.color.toArray()]);
      lightingBefore = readLights(); if (wantSky) { studio.render(camera); skyRgb = meanRgb(renderer, 80, 60); }
      studio.setBackdrop('neutral'); envPreserved = sky!.visible === false && scene.environment === env;
      lightingAfterNeutral = readLights(); if (wantNeutral) { studio.render(camera); neutralRgb = meanRgb(renderer, 80, 60); }
    } finally { dispose(); }
    seen.set(sig, out[key] = { pcssMatch, hasEnv, skyMatch, cascadeCountMatch, lightingBefore, lightingAfterNeutral, envPreserved, disposedClean: scene.environment === null && scene.children.length === 0, leakedTextures: renderer.info.memory.textures - baseTextures, skyRgb, neutralRgb, glErr: gl.getError() });
  }
  for (const kept of held.reverse()) kept.dispose();
  const leakedTextures = renderer.info.memory.textures - idleTextures;
  renderer.dispose();
  return { out, leakedTextures };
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
  const custom = {
    ...noon,
    preset: 'local.Day',
    grade: { ...noon.grade, saturation: 0 },
  };
  cases.custom_capture = { ...cases.balanced_capture!, look: custom };
  cases.inspection_capture = {
    ...cases.balanced_capture!,
    look: { ...noon, preset: 'inspection' },
  };
  const { out: results, leakedTextures } = await runBrowserModule<{
    out: Record<string, any>;
    leakedTextures: number;
  }>(
    BROWSER_STUDIO_RIG,
    cases,
    path.resolve(__dirname, '../../../../packages/engine-core/tests/support'),
  );
  assert.equal(leakedTextures, 0, 'the last studio releases the shared textures');
  const day = results.balanced_capture.neutralRgb;
  assert.notDeepEqual(results.custom_capture.neutralRgb, day, 'custom grade affects the subject');
  assert.notDeepEqual(results.inspection_capture.neutralRgb, day, 'inspection retains Neutral');
  for (const [key, r] of Object.entries(results)) {
    assert.deepEqual(
      [
        r.glErr,
        r.pcssMatch,
        r.hasEnv,
        r.skyMatch,
        r.cascadeCountMatch,
        r.envPreserved,
        r.disposedClean,
        r.leakedTextures,
      ],
      [0, true, true, true, true, true, true, 0],
      key,
    );
    assert.deepEqual(r.lightingAfterNeutral, r.lightingBefore, key);
  }
  for (const quality of ['high', 'balanced'] as const) {
    const cap = results[`${quality}_capture`]!;
    const dev = results[`${quality}_dev`]!;
    const landing = results[`${quality}_landing`]!;
    const nightRes = results[`${quality}_night`]!;
    assert.deepEqual(dev.lightingBefore, cap.lightingBefore);
    assert.deepEqual(landing.lightingBefore, cap.lightingBefore);
    assert.notDeepEqual(nightRes.lightingBefore, cap.lightingBefore);
    assert.ok(
      Math.hypot(
        cap.skyRgb[0] - cap.neutralRgb[0],
        cap.skyRgb[1] - cap.neutralRgb[1],
        cap.skyRgb[2] - cap.neutralRgb[2],
      ) > 5,
    );
    assert.ok(
      Math.hypot(
        cap.skyRgb[0] - nightRes.skyRgb[0],
        cap.skyRgb[1] - nightRes.skyRgb[1],
        cap.skyRgb[2] - nightRes.skyRgb[2],
      ) > 15,
    );
  }
});

// 2. Render CLI arguments & preservePartNodes contract.
test('render CLI arguments and preservePartNodes contract', async () => {
  const render = (...args: string[]) =>
    runMediaCommand(
      [
        'render',
        path.resolve(__dirname, '../../../../docs/showcase/assets/models/tideline_heron.ashfox'),
        ...args,
      ],
      process.execPath,
      new AbortController().signal,
    );
  for (const flag of ['--look', '--quality']) {
    await assert.rejects(render(flag, 'unknown'), /Invalid/);
    await assert.rejects(render(flag), /Missing/);
    await assert.rejects(render(flag, 'x', flag, 'y'), /Duplicate/);
  }
  await assert.rejects(render('--camera-set', 'unknown=1'), /Unknown camera field/);
  await assert.rejects(
    render('--camera-set', 'fov=51', '--camera-set', 'fov=45'),
    /Duplicate camera field/,
  );
  for (const look of studioPresets) {
    await assert.rejects(
      render('--look', look, '--quality', 'balanced', '--view', 'a', '--view', 'b'),
      /Multiple --view values require --output/,
    );
  }
  const doc = exportProject().document;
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
  assert.ok(partIds.length > 0);
  for (const id of partIds) assert.ok(doc.scene.nodes[id]);
  partModel.dispose();
});

// 3. Real Chrome WebGL2+Canvas2D model sheets: determinism, failure & remount.
const BROWSER_MODEL_SHEETS = `
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { capture, load } from '../../../../packages/render-core/src/observation/browser';
import { DEFAULT_VIEW, type StudioOptions } from '../../../../packages/render-core/src/observation/contract';
export async function run(p: { document: any; studio: any }) {
  await waitForMeshoptEncoder();
  load({ document: p.document, studio: p.studio });
  const sheets: Record<string, { mime: string; data: string }> = {};
  try {
    for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) sheets[sheet] = await capture({ ...DEFAULT_VIEW, sheet, textures: false, width: 128, height: 96 }, false);
    const repeat = await capture({ ...DEFAULT_VIEW, sheet: 'turnaround', textures: false, width: 128, height: 96 }, false);
    load({});
    let emptyFailed = false;
    try { await capture({ ...DEFAULT_VIEW, sheet: 'turnaround', width: 128, height: 96 }, false); } catch (e) { emptyFailed = /No renderable asset loaded/.test(String(e)); }
    load({ document: p.document, studio: p.studio });
    const remount = await capture({ ...DEFAULT_VIEW, sheet: 'turnaround', textures: false, width: 128, height: 96 }, false);
    return { sheets, repeatData: repeat.data, emptyFailed, remountData: remount.data };
  } finally { load({}); }
}
`;

test('model sheets render real WebGL2+Canvas2D tiles, deterministic PNGs, failure & remount', async () => {
  const studio = {
    look: presetLook('sunlit_voxel'),
    quality: 'high',
    backdrop: 'sky',
  } as const;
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
  assert.equal(res.emptyFailed, true);
  assert.equal(res.repeatData, res.sheets.turnaround!.data);
  assert.equal(res.remountData, res.sheets.turnaround!.data);
  for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
    const entry = res.sheets[sheet]!;
    assert.equal(entry.mime, 'image/png');
    const image = decodePngBytesRgba(Buffer.from(entry.data, 'base64'));
    assert.ok(image && image.width === 128 && image.height === 96);
    if (sheet !== 'flipbook') {
      const div = (47 * 128 + 63) * 4;
      assert.deepEqual([image.rgba[div], image.rgba[div + 1], image.rgba[div + 2]], [22, 25, 31]);
    }
  }
});

after(async () => {
  await closeSharedChrome();
});
