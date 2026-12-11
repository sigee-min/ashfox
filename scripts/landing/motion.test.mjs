import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildLeaseBundle, installDomGlobals, makeFakeElement, repoRoot } from './leaseDom.mjs';
import { createStage3dController } from '../../apps/site/src/studio/stage/stage3d.js';
import { createHudState } from '../../apps/site/src/studio/stage/hud.js';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
const MODEL_URL = '/media/goblin-wolf-rider.glb';
const VFX_URL = '/media/flame-cleave.glb';

const bundleMotion = async (tempDir) => {
  const outfile = path.join(tempDir, 'motion-unit.bundle.mjs');
  buildSync({
    stdin: {
      contents: `
        import * as THREE from 'three';
        export { THREE };
        export { createMotionController } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/motion.js'))};
      `,
      resolveDir: repoRoot,
      loader: 'js',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    loader: SDK_TEXT_LOADERS,
  });
  return import(pathToFileURL(outfile).href);
};

const makeAnimatedGlb = (clips) => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const times = new Float32Array([0, 0.4]);
  const values = new Float32Array([0, 0, 0, 0, 1, 0]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(times.buffer),
    Buffer.from(values.buffer),
  ]);
  const doc = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: times.byteLength },
      {
        buffer: 0,
        byteOffset: positions.byteLength + times.byteLength,
        byteLength: values.byteLength,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [0.4] },
      {
        bufferView: 2,
        componentType: 5126,
        count: 2,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [0, 1, 0],
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0, translation: [0, 0, 0] }],
    scenes: [{ nodes: [0] }],
    scene: 0,
    animations: clips.map(({ name, ashfoxLoop }) => ({
      name,
      extras: { ashfoxLoop },
      samplers: [{ input: 1, interpolation: 'LINEAR', output: 2 }],
      channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
    })),
  };
  const json = Buffer.from(JSON.stringify(doc));
  const jPad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const bPad = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
  const total = 12 + 8 + jPad.length + 8 + bPad.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jPad.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jPad.copy(out, 20);
  const bOff = 20 + jPad.length;
  out.writeUInt32LE(bPad.length, bOff);
  out.writeUInt32LE(0x004e4942, bOff + 4);
  bPad.copy(out, bOff + 8);
  return out;
};

const makeReducedQuery = (initialMatches) => {
  const listeners = new Set();
  return {
    matches: initialMatches,
    addEventListener(type, fn) {
      if (type === 'change') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'change') listeners.delete(fn);
    },
    setMatches(next) {
      this.matches = Boolean(next);
      for (const fn of [...listeners]) fn({ matches: this.matches });
    },
  };
};

const makeClip = (THREE, name, duration, ashfoxLoop) => {
  const track = new THREE.VectorKeyframeTrack('rig.position', [0, duration], [0, 0, 0, 0, 1, 0]);
  const clip = new THREE.AnimationClip(name, duration, [track]);
  clip.userData = { ashfoxLoop };
  return clip;
};

const makeRigRoot = (THREE) => {
  const root = new THREE.Group();
  const rig = new THREE.Group();
  rig.name = 'rig';
  root.add(rig);
  return root;
};

const testUnitReducedStart = (THREE, createMotionController, modelClips, vfxClips) => {
  const query = makeReducedQuery(true);
  const model = createMotionController(query);
  model.attach(makeRigRoot(THREE), modelClips, 'mounted_gallop');
  assert.equal(model.getState().activeClip, 'mounted_gallop');
  assert.equal(model.getState().playing, false);
  model.update(0.3);
  assert.equal(model.getState().time, 0);

  const vfx = createMotionController(query);
  vfx.attach(makeRigRoot(THREE), vfxClips, 'flame_cleave');
  assert.equal(vfx.getState().activeClip, 'flame_cleave');
  assert.equal(vfx.getState().playing, false);
  vfx.replay({ auto: true });
  assert.equal(vfx.getState().playing, false);

  query.setMatches(false);
  model.syncReducedMotion();
  vfx.syncReducedMotion();
  assert.equal(model.getState().playing, true);
  assert.equal(vfx.getState().playing, true);
  model.update(0.25);
  assert.ok(model.getState().time > 0.2);

  model.dispose();
  vfx.dispose();
};

const testUnitToggleAndUserOverride = (THREE, createMotionController, modelClips, vfxClips) => {
  const query = makeReducedQuery(false);
  const model = createMotionController(query);
  model.attach(makeRigRoot(THREE), modelClips, 'mounted_gallop');
  assert.equal(model.getState().playing, true);

  const vfx = createMotionController(query);
  vfx.attach(makeRigRoot(THREE), vfxClips, 'flame_cleave');
  vfx.update(0.5);
  assert.equal(vfx.getState().playing, false, 'one-shot VFX stops at end');
  vfx.replay({ auto: true });
  assert.equal(vfx.getState().playing, true, 'auto replay restarts finished VFX');

  query.setMatches(true);
  model.syncReducedMotion();
  vfx.syncReducedMotion();
  assert.equal(model.getState().playing, false);
  assert.equal(vfx.getState().playing, false);
  vfx.replay({ auto: true });
  assert.equal(vfx.getState().playing, false, 'auto replay stays blocked under reduce');

  model.setPlaying(true);
  assert.equal(model.getState().playing, true);
  query.setMatches(false);
  model.syncReducedMotion();
  query.setMatches(true);
  model.syncReducedMotion();
  assert.equal(model.getState().playing, true);

  vfx.replay();
  assert.equal(vfx.getState().playing, true);
  model.setPlaying(false);
  query.setMatches(false);
  model.syncReducedMotion();
  assert.equal(model.getState().playing, false);

  model.dispose();
  vfx.dispose();
};

const testAutomaticReplayAfterExplicit = (THREE, createMotionController, vfxClips) => {
  const query = makeReducedQuery(false);
  const vfx = createMotionController(query);
  vfx.attach(makeRigRoot(THREE), vfxClips);
  vfx.replay();
  vfx.update(0.5);
  assert.equal(vfx.getState().playing, false, 'explicit one-shot replay completes');

  vfx.replay({ auto: true });
  vfx.update(0.1);
  const interruptedTime = vfx.getState().time;
  assert.ok(interruptedTime > 0);
  assert.equal(vfx.getState().playing, true);

  query.setMatches(true);
  vfx.syncReducedMotion();
  assert.equal(vfx.getState().playing, false, 'automatic replay must not inherit explicit play');
  vfx.update(0.1);
  assert.equal(vfx.getState().time, interruptedTime);

  query.setMatches(false);
  vfx.syncReducedMotion();
  assert.equal(vfx.getState().playing, true);
  assert.equal(vfx.getState().time, interruptedTime, 'interrupted replay resumes in place');
  vfx.update(0.1);
  assert.ok(vfx.getState().time > interruptedTime);
  vfx.dispose();
};

const testCompletedOneShotPreferenceToggle = (THREE, createMotionController, vfxClips) => {
  const query = makeReducedQuery(false);
  const root = makeRigRoot(THREE);
  const vfx = createMotionController(query);
  vfx.attach(root, vfxClips);
  vfx.update(0.5);
  const completed = vfx.getState();
  const finalPosition = root.children[0].position.y;
  assert.equal(completed.playing, false);
  assert.equal(completed.progress, 1);
  assert.ok(Math.abs(finalPosition - 1) < 1e-6);

  for (const reduced of [true, false]) {
    query.setMatches(reduced);
    vfx.syncReducedMotion();
    vfx.update(0.1);
    assert.deepEqual(vfx.getState(), completed, 'preference changes preserve natural completion');
    assert.equal(root.children[0].position.y, finalPosition, 'the final pose stays visible');
  }

  vfx.replay();
  assert.equal(vfx.getState().playing, true, 'explicit Studio replay still restarts the clip');
  assert.equal(vfx.getState().time, 0);
  assert.equal(root.children[0].position.y, 0);
  vfx.dispose();
};

const makeSceneHost = (metrics, domain, src, motion) => {
  const scene = makeFakeElement('article', metrics);
  const host = makeFakeElement('div', metrics);
  host.dataset = { stageModel: src, stageDomain: domain, stageMotion: motion };
  host.closest = (sel) => (sel === '[data-scene]' ? scene : null);
  scene.querySelector = (sel) => (sel === '[data-stage-model]' ? host : null);
  return { scene, host };
};

const setupLandingHarness = (metrics, initialReduced, glbByUrl) => {
  const reducedQuery = makeReducedQuery(initialReduced);
  const intervals = [];
  const main = makeFakeElement('main', metrics);
  main.classList = {
    set: new Set(),
    add(c) {
      this.set.add(c);
    },
    contains(c) {
      return this.set.has(c);
    },
  };
  const stage = makeFakeElement('section', metrics);
  const model = makeSceneHost(metrics, 'model', MODEL_URL, 'mounted_gallop');
  const vfx = makeSceneHost(metrics, 'vfx', VFX_URL, 'flame_cleave');
  const hosts = [model.host, vfx.host];

  const matchMediaFn = (query) =>
    query === '(prefers-reduced-motion: reduce)'
      ? reducedQuery
      : { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.window.matchMedia = matchMediaFn;
  globalThis.matchMedia = matchMediaFn;
  globalThis.window.IntersectionObserver = globalThis.IntersectionObserver;
  globalThis.window.location = { href: 'https://example.test/', search: '' };
  globalThis.window.setTimeout = (fn) => setTimeout(fn, 0);
  globalThis.window.setInterval = (fn) => {
    intervals.push(fn);
    return intervals.length;
  };
  globalThis.window.requestIdleCallback = (fn) => setTimeout(fn, 0);
  globalThis.document.querySelector = (sel) =>
    sel === 'main.landing' ? main : sel === '[data-stage]' ? stage : null;
  globalThis.document.querySelectorAll = (sel) =>
    sel === '[data-scene] [data-stage-model]' ? hosts : [];
  globalThis.fetch = async (url) => {
    const buf = glbByUrl.get(url);
    assert.ok(buf, `Unexpected fetch URL: ${url}`);
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(buf.byteLength) },
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  };

  return { reducedQuery, intervals, stage, modelHost: model.host, vfxHost: vfx.host };
};

const waitUntil = async (predicate, label) => {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out waiting for: ${label}`);
};

const assertReducedInitialCase = (harness, modelCtrl, vfxCtrl) => {
  assert.equal(modelCtrl.getState().playing, false);
  assert.equal(modelCtrl.getState().autoRotate, false);
  assert.equal(modelCtrl.getState().time, 0);
  assert.equal(vfxCtrl.getState().playing, false);
  assert.equal(vfxCtrl.getState().autoRotate, false);
  assert.equal(vfxCtrl.getState().time, 0);
  for (const tick of harness.intervals) tick();
  assert.equal(vfxCtrl.getState().playing, false, 'VFX must not replay under reduce');

  harness.reducedQuery.setMatches(false);
  assert.equal(modelCtrl.getState().playing, true);
  assert.equal(modelCtrl.getState().autoRotate, true);
  assert.equal(vfxCtrl.getState().playing, true);
  assert.equal(vfxCtrl.getState().autoRotate, true);
};

const assertNoPreferenceToggleCase = async (harness, modelCtrl, vfxCtrl) => {
  assert.equal(modelCtrl.getState().playing, true);
  assert.equal(modelCtrl.getState().autoRotate, true);
  assert.equal(vfxCtrl.getState().playing, true);
  assert.equal(vfxCtrl.getState().autoRotate, true);

  vfxCtrl.seek(1);
  await waitUntil(() => !vfxCtrl.getState().playing, 'VFX one-shot clip to finish');
  assert.equal(harness.intervals.length, 1, 'VFX one-shot interval must be registered');
  harness.intervals[0]();
  assert.equal(vfxCtrl.getState().playing, true, 'VFX auto-replays under no-preference');

  harness.reducedQuery.setMatches(true);
  assert.equal(modelCtrl.getState().playing, false);
  assert.equal(modelCtrl.getState().autoRotate, false);
  assert.equal(vfxCtrl.getState().playing, false);
  assert.equal(vfxCtrl.getState().autoRotate, false);
  harness.intervals[0]();
  assert.equal(vfxCtrl.getState().playing, false, 'VFX replay stops after switching to reduce');

  modelCtrl.setPlaying(true);
  harness.reducedQuery.setMatches(false);
  harness.reducedQuery.setMatches(true);
  assert.equal(modelCtrl.getState().playing, true);
};

const runLiveLandingCase = async (tempDir, landingSource, glbByUrl, initialReduced) => {
  const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
  const dom = installDomGlobals(metrics);
  const mounted = new Map();
  try {
    const harness = setupLandingHarness(metrics, initialReduced, glbByUrl);
    await buildLeaseBundle(await mkdtemp(path.join(tempDir, 'case-')));
    const baseMountScene = globalThis.window.ashfoxViewer.mountScene;
    globalThis.window.ashfoxViewer.mountScene = async (host, src, options) => {
      const ctrl = await baseMountScene(host, src, options);
      if (ctrl) mounted.set(host, ctrl);
      return ctrl;
    };
    window.ashfoxWhenViewer = async () => ({ status: 'ready', viewer: window.ashfoxViewer });

    new Function('siteCopy', landingSource)({});
    dom.setIntersecting(harness.modelHost, true);
    dom.setIntersecting(harness.vfxHost, true);
    dom.setIntersecting(harness.stage, true);

    await waitUntil(
      () => mounted.has(harness.modelHost) && mounted.has(harness.vfxHost),
      'model and VFX landing scenes to mount',
    );
    const modelCtrl = mounted.get(harness.modelHost);
    const vfxCtrl = mounted.get(harness.vfxHost);
    assert.equal(modelCtrl.getState().activeClip, 'mounted_gallop');
    assert.equal(vfxCtrl.getState().activeClip, 'flame_cleave');
    if (initialReduced) assertReducedInitialCase(harness, modelCtrl, vfxCtrl);
    else {
      await assertNoPreferenceToggleCase(harness, modelCtrl, vfxCtrl);
      harness.reducedQuery.setMatches(false);
      await baseMountScene(harness.modelHost, VFX_URL, { domain: 'vfx' });
      assert.equal(modelCtrl.getState().activeClip, 'flame_cleave');
      await testStudioPendingCommands(makeFakeElement('div', metrics));
    }
    modelCtrl.dispose();
    vfxCtrl.dispose();
  } finally {
    dom.restore();
  }
};

const testStudioPendingCommands = async (host) => {
  const viewer = window.ashfoxViewer;
  const stage = createStage3dController(
    { stage3d: {}, host3d: host },
    createHudState(),
    () => null,
    () => null,
    {},
  );
  const entry = (domain, outputHref, clips) => ({ domain, outputHref, meta: { clips } });
  const oneShot = entry('vfx', VFX_URL, ['flame_cleave', 'mounted_gallop']);
  const handshake = Promise.withResolvers();
  window.ashfoxWhenViewer = () => handshake.promise;
  const first = stage.load(entry('model', MODEL_URL, ['idle', 'mounted_gallop']));
  stage.selectClip('mounted_gallop');
  stage.setCameraPreset('front');
  stage.setCameraMode('orbit');
  handshake.resolve({ status: 'ready', viewer });
  await first;
  const ctrl = stage.state.controller;
  assert.equal(ctrl.getState().activeClip, 'mounted_gallop');
  assert.equal(ctrl.getState().cameraPreset, 'front');
  const second = stage.load(oneShot);
  await Promise.resolve();
  stage.setCameraMode('orbit');
  stage.setCameraPreset('side');
  stage.setPlaying(false);
  stage.seek(1);
  stage.setPlaying(true);
  await second;
  assert.equal(stage.state.controller, ctrl, 'same host must reuse the viewer');
  assert.equal(ctrl.getState().activeClip, 'flame_cleave', 'new asset chooses its own default');
  assert.equal(ctrl.getState().cameraPreset, 'side');
  assert.equal(ctrl.getState().playing, true);
  assert.equal(ctrl.getState().progress, 0, 'playing after an end seek restarts the one-shot');
  const third = stage.load(oneShot);
  stage.setCameraPreset('front');
  stage.setCameraMode('orbit');
  stage.setPlaying(false);
  stage.setPlaying(true);
  stage.seek(1);
  await third;
  assert.equal(ctrl.getState().cameraPreset, 'front');
  assert.equal(ctrl.getState().progress, 1, 'seeking after play stays at the end');
  assert.equal(ctrl.getState().playing, false);
  ctrl.dispose();
};

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-motion-reduced-'));
try {
  const { THREE, createMotionController } = await bundleMotion(tempDir);
  const modelClips = [
    makeClip(THREE, 'idle', 1.0, 'loop'),
    makeClip(THREE, 'mounted_gallop', 1.0, 'loop'),
  ];
  const vfxClips = [makeClip(THREE, 'flame_cleave', 0.4, 'hold_on_last_frame')];
  testUnitReducedStart(THREE, createMotionController, modelClips, vfxClips);
  testUnitToggleAndUserOverride(THREE, createMotionController, modelClips, vfxClips);
  testAutomaticReplayAfterExplicit(THREE, createMotionController, vfxClips);
  testCompletedOneShotPreferenceToggle(THREE, createMotionController, vfxClips);
  const landingSource = await readFile(path.join(repoRoot, 'apps/site/src/landing.js'), 'utf8');
  const glbByUrl = new Map([
    [
      MODEL_URL,
      makeAnimatedGlb([
        { name: 'idle', ashfoxLoop: 'loop' },
        { name: 'mounted_gallop', ashfoxLoop: 'loop' },
      ]),
    ],
    [
      VFX_URL,
      makeAnimatedGlb([
        { name: 'flame_cleave', ashfoxLoop: 'hold_on_last_frame' },
        { name: 'mounted_gallop', ashfoxLoop: 'loop' },
      ]),
    ],
  ]);
  await runLiveLandingCase(tempDir, landingSource, glbByUrl, true);
  await runLiveLandingCase(tempDir, landingSource, glbByUrl, false);
  console.log('landing reduced-motion clip selection and replay tests passed');
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
