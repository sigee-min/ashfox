import assert from 'node:assert/strict';
import {
  bindHudEvents,
  bindMotionEvents,
  handleStageShortcut,
} from '../src/studio/stage/events.js';
import { createHudState, syncHudControls } from '../src/studio/stage/hud.js';
import { createStage3dController } from '../src/studio/stage/stage3d.js';

const createFakeEl = (dataset = {}) => {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    hidden: false,
    disabled: false,
    textContent: '',
    value: '0',
    style: {},
    dataset: { ...dataset },
    children: [],
    blurred: false,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn({ target: el });
    },
    dispatchInput(val) {
      el.value = String(val);
      for (const fn of listeners.get('input') || []) fn({ target: el });
    },
    setAttribute(name, val) {
      attrs.set(name, String(val));
    },
    getAttribute: (name) => attrs.get(name),
    blur() {
      el.blurred = true;
    },
    append(...nodes) {
      el.children.push(...nodes);
    },
    querySelectorAll(selector) {
      if (selector === '[data-clip-btn]') return el.children;
      return [];
    },
    set innerHTML(v) {
      if (v === '') el.children = [];
    },
  };
  return el;
};

const createStageHarness = () => {
  const els = {
    stage3d: createFakeEl(),
    host3d: createFakeEl(),
    loadingEl: createFakeEl(),
    progressBarEl: createFakeEl(),
    wireframeBtn: createFakeEl(),
    gridBtn: createFakeEl(),
    rotateBtn: createFakeEl(),
    backdropBtns: [
      createFakeEl({ hudBackdrop: 'obsidian' }),
      createFakeEl({ hudBackdrop: 'studio' }),
    ],
    camModeBtns: [createFakeEl({ hudCamMode: 'orbit' }), createFakeEl({ hudCamMode: 'fly' })],
    camBtns: [createFakeEl({ hudCam: 'front' }), createFakeEl({ hudCam: 'side' })],
    spectatorHud: createFakeEl(),
    spectatorLockHint: createFakeEl(),
    spectatorSpeedEl: createFakeEl(),
    lodWrap: createFakeEl(),
    lodBtns: [
      createFakeEl({ hudLod: 'auto' }),
      createFakeEl({ hudLod: 'LOD0' }),
      createFakeEl({ hudLod: 'LOD1' }),
      createFakeEl({ hudLod: 'LOD2' }),
    ],
    trisBadge: createFakeEl(),
    fullscreenBtn: createFakeEl(),
    motionBar: createFakeEl(),
    motionClipsEl: createFakeEl(),
    motionPlayBtn: createFakeEl(),
    speedBtns: [createFakeEl({ motionSpeed: '0.5' }), createFakeEl({ motionSpeed: '2' })],
    scrubInput: createFakeEl(),
    vfxReplayBtn: createFakeEl(),
  };

  let activeEntry = null;
  const hud = createHudState();
  let renders = 0;
  const syncHud = (state) => {
    renders += 1;
    syncHudControls(els, hud, { copy: {}, getActiveEntry: () => activeEntry }, state);
  };
  const stage3d = createStage3dController(els, hud, syncHud, () => activeEntry);
  bindHudEvents(els, stage3d, hud);
  bindMotionEvents(els, stage3d, hud);

  return {
    els,
    hud,
    stage3d,
    getRenders: () => renders,
    setActiveEntry: (entry) => {
      activeEntry = entry;
    },
  };
};

const createMockController = (initial = {}) => {
  const calls = [];
  const state = {
    wireframe: false,
    grid: true,
    autoRotate: false,
    backdrop: 'obsidian',
    cameraMode: initial.cameraMode || 'orbit',
    cameraPreset: 'iso',
    lodMode: 'auto',
    activeLod: initial.lods?.[0] ?? null,
    availableLods: initial.lods || [],
    triangles: initial.triangles ?? 20,
    flySpeed: 1,
    clips: initial.clips || [],
    activeClip: initial.clips?.[0] ?? null,
    playing: true,
    speed: 1,
    progress: 0,
    pointerLocked: false,
  };
  let onStateCb = null;
  const emit = (patch = state) => onStateCb?.({ ...patch });
  const record = (name, arg) => calls.push(arg === undefined ? [name] : [name, arg]);
  const setter = (name, field) => (v) => {
    record(name, v);
    state[field] = v;
    emit();
  };

  return {
    calls,
    state,
    bindOnState: (cb) => {
      onStateCb = cb;
    },
    resetCalls: () => {
      calls.length = 0;
    },
    getState: () => assert.fail('HUD must consume the emitted snapshot, not pull another one'),
    publish: (patch, full = true) => {
      Object.assign(state, patch);
      emit(full ? state : patch);
    },
    setWireframe: setter('setWireframe', 'wireframe'),
    setGrid: setter('setGrid', 'grid'),
    setAutoRotate: setter('setAutoRotate', 'autoRotate'),
    setBackdrop: setter('setBackdrop', 'backdrop'),
    setCameraMode: setter('setCameraMode', 'cameraMode'),
    setCameraPreset: (v) => {
      record('setCameraPreset', v);
      if (v !== 'reset' && state.cameraMode === 'fly') state.cameraMode = 'orbit';
      state.cameraPreset = v;
      emit();
    },
    setLod: setter('setLod', 'lodMode'),
    setClip: (v) => {
      record('setClip', v);
      state.activeClip = v;
      state.playing = true;
      emit();
    },
    setPlaying: setter('setPlaying', 'playing'),
    setSpeed: setter('setSpeed', 'speed'),
    seek: setter('seek', 'progress'),
    replay: () => {
      record('replay');
      state.playing = true;
      emit();
    },
    stop: () => {
      record('stop');
    },
  };
};

const makeEntry = (domain, outputHref, clips, lods = [], triangles = 0) => ({
  domain,
  outputHref,
  meta: { clips, lods, triangles },
});

const installDomStubs = () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHtmlElement = globalThis.HTMLElement;
  globalThis.HTMLElement = class {};
  globalThis.document = {
    activeElement: null,
    fullscreenElement: null,
    pointerLockElement: null,
    createElement: () => createFakeEl(),
  };
  globalThis.window = {
    matchMedia: () => ({ matches: false }),
    ashfoxWhenViewer: async () => null,
  };
  return () => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHtmlElement;
  };
};

const assertLiveHudUpdates = ({ els, hud, getRenders }, ctrl, tier) => {
  const assertTelemetry = () => {
    assert.equal(els.scrubInput.value, '500');
    assert.equal(els.trisBadge.textContent, '37 tris');
    assert.equal(els.trisBadge.hidden, false);
    assert.equal(els.lodWrap.hidden, false);
    for (const btn of els.lodBtns) {
      assert.equal(btn.hidden, !['auto', tier].includes(btn.dataset.hudLod));
    }
  };
  ctrl.publish({ progress: 0.5, triangles: 37, availableLods: [tier], lodMode: 'auto' });
  assertTelemetry();
  assert.equal(els.lodBtns[0].getAttribute('aria-pressed'), 'true');
  const buttons = [
    els.motionPlayBtn,
    els.speedBtns[1],
    els.wireframeBtn,
    els.gridBtn,
    els.rotateBtn,
    els.backdropBtns[1],
    els.motionClipsEl.children[0],
  ];
  for (const btn of buttons) {
    const before = getRenders();
    btn.click();
    assert.equal(getRenders(), before + 1, 'setter emission is the only live HUD render');
    assertTelemetry();
  }
  ctrl.publish({ playing: false }, false);
  assert.equal(hud.playing, false);
  assertTelemetry();
  ctrl.publish({}, false);
  assertTelemetry();
  ctrl.publish({ progress: 1, triangles: 0, availableLods: [], activeClip: null });
  assert.equal(els.scrubInput.value, '1000');
  assert.equal(els.trisBadge.hidden, true);
  assert.equal(els.lodWrap.hidden, true);
  assert.equal(els.motionClipsEl.children[0].getAttribute('aria-pressed'), 'false');
  ctrl.publish({ progress: 0 });
  assert.equal(els.scrubInput.value, '0');
};

const testFirstMountPendingCommands = async () => {
  const deferred = Promise.withResolvers();
  let mountOpts = null;
  const ctrl = createMockController({ clips: ['idle', 'run'], lods: ['LOD0', 'LOD1'] });
  globalThis.window.ashfoxWhenViewer = async () => ({
    mount: (_host, _href, opts) => {
      mountOpts = opts;
      ctrl.bindOnState(opts.onState);
      opts.onState({
        loading: true,
        ready: false,
        cameraMode: 'orbit',
        activeClip: '',
        playing: false,
      });
      return deferred.promise;
    },
  });

  const harness = createStageHarness();
  const { els, hud, stage3d, setActiveEntry } = harness;
  const entry = makeEntry('model', 'hero.glb', ['idle', 'run'], ['LOD0', 'LOD1'], 1200);
  setActiveEntry(entry);
  const loadPromise = stage3d.load(entry);
  await Promise.resolve();

  assert.equal(stage3d.state.ready, false);
  assert.equal(stage3d.state.controller, null);

  els.wireframeBtn.click();
  els.backdropBtns[1].click();
  els.speedBtns[0].click();
  els.camModeBtns[1].click();
  els.camBtns[0].click();
  els.lodBtns[2].click();
  els.motionClipsEl.children[1].click();
  els.motionPlayBtn.click();
  els.scrubInput.dispatchInput(400);

  // Intermediate ready emission before mount resolves must not clobber pending HUD intent.
  mountOpts.onState({
    loading: false,
    ready: true,
    clips: ['idle', 'run'],
    activeClip: 'idle',
    playing: true,
    lodMode: 'auto',
    cameraMode: 'orbit',
  });
  assert.equal(hud.activeClip, 'run');
  assert.equal(hud.playing, false);
  assert.equal(hud.lodMode, 'LOD1');
  assert.equal(ctrl.calls.length, 0);

  deferred.resolve(ctrl);
  await loadPromise;

  assert.equal(stage3d.state.ready, true);
  assert.equal(stage3d.state.controller, ctrl);
  assert.equal(hud.wireframe, true);
  assert.equal(hud.backdrop, 'studio');
  assert.equal(hud.speed, 0.5);
  assert.equal(hud.cameraMode, 'orbit');
  assert.equal(hud.lodMode, 'LOD1');
  assert.equal(hud.activeClip, 'run');
  assert.equal(hud.playing, false);
  assert.deepEqual(ctrl.state.cameraPreset, 'front');
  assert.equal(ctrl.state.progress, 0.4);
  assertLiveHudUpdates(harness, ctrl, 'LOD1');
};

const testAssetSwitchBlocksPreviousController = async () => {
  const firstMount = Promise.withResolvers();
  const secondMount = Promise.withResolvers();
  const reusedCtrl = createMockController({ clips: ['idle'], lods: ['LOD0'] });
  let mountCount = 0;
  let firstOnState = null;
  let secondOnState = null;

  globalThis.window.ashfoxWhenViewer = async () => ({
    mount: (_host, _href, opts) => {
      mountCount += 1;
      if (mountCount === 1) {
        firstOnState = opts.onState;
        reusedCtrl.bindOnState(opts.onState);
        return firstMount.promise;
      }
      secondOnState = opts.onState;
      // Simulate a reused controller emitting stale orbit state while loading a fly-mode world.
      opts.onState({
        loading: true,
        ready: false,
        cameraMode: 'orbit',
        clips: ['idle'],
        activeClip: 'idle',
        availableLods: ['LOD0'],
        lodMode: 'LOD0',
      });
      return secondMount.promise;
    },
  });

  const harness = createStageHarness();
  const { els, hud, stage3d, setActiveEntry } = harness;
  const modelEntry = makeEntry('model', 'a.glb', ['idle'], ['LOD0']);
  setActiveEntry(modelEntry);
  const p1 = stage3d.load(modelEntry);
  firstMount.resolve(reusedCtrl);
  await p1;
  reusedCtrl.publish({ progress: 0.5, triangles: 37 });

  reusedCtrl.resetCalls();

  const worldEntry = makeEntry('world', 'b.world.json', ['wind', 'storm'], ['LOD0', 'LOD2'], 2400);
  setActiveEntry(worldEntry);
  const p2 = stage3d.load(worldEntry);
  await Promise.resolve();

  // World HUD must stay in fly mode even if reused controller emitted orbit during loading.
  assert.equal(hud.cameraMode, 'fly');
  assert.equal(stage3d.state.ready, false);
  assert.equal(stage3d.state.controller, null);
  firstOnState({ ...reusedCtrl.state });
  assert.equal(els.scrubInput.value, '0');
  assert.equal(els.trisBadge.textContent, `${(2400).toLocaleString()} tris`);

  // Exercise every enabled HUD control and shortcut during pending mount.
  els.wireframeBtn.click();
  els.gridBtn.click();
  els.rotateBtn.click();
  els.backdropBtns[1].click();
  els.camModeBtns[0].click();
  els.camBtns[1].click();
  els.lodBtns[3].click();
  els.motionClipsEl.children[1].click();
  els.motionPlayBtn.click();
  els.speedBtns[1].click();
  els.scrubInput.dispatchInput(750);
  handleStageShortcut(
    { key: 'r', target: null, preventDefault() {} },
    { activeEntry: worldEntry, els, hud, stage3d, stageAudio: {} },
  );

  assert.deepEqual(
    reusedCtrl.calls,
    [],
    'no HUD command may reach the previous controller while mount is pending',
  );

  reusedCtrl.bindOnState(secondOnState);
  reusedCtrl.state.clips = ['wind', 'storm'];
  reusedCtrl.state.availableLods = ['LOD0', 'LOD2'];
  reusedCtrl.state.cameraMode = 'fly';
  reusedCtrl.state.activeClip = 'wind';
  reusedCtrl.state.playing = true;
  reusedCtrl.state.lodMode = 'auto';

  secondMount.resolve(reusedCtrl);
  await p2;

  assert.equal(stage3d.state.ready, true);
  assert.equal(reusedCtrl.state.cameraMode, 'orbit');
  assert.equal(reusedCtrl.state.cameraPreset, 'reset');
  assert.equal(reusedCtrl.state.lodMode, 'LOD2');
  assert.equal(reusedCtrl.state.activeClip, 'storm');
  assert.equal(reusedCtrl.state.playing, false);
  assert.equal(reusedCtrl.state.speed, 2);
  assert.equal(reusedCtrl.state.progress, 0.75);
  assert.equal(hud.activeClip, 'storm');
  assert.equal(hud.playing, false);
  assert.equal(hud.lodMode, 'LOD2');
  assertLiveHudUpdates(harness, reusedCtrl, 'LOD2');
};

const testSupersededAndStoppedPendingMounts = async () => {
  const m1 = Promise.withResolvers();
  const m2 = Promise.withResolvers();
  const m3 = Promise.withResolvers();
  const ctrl2 = createMockController({ clips: ['attack'], lods: ['LOD0'] });
  const ctrl3 = createMockController({ clips: ['burst'], lods: [] });
  let idx = 0;

  globalThis.window.ashfoxWhenViewer = async () => ({
    mount: (_host, _href, opts) => {
      idx += 1;
      if (idx === 1) return m1.promise;
      if (idx === 2) {
        ctrl2.bindOnState(opts.onState);
        return m2.promise;
      }
      ctrl3.bindOnState(opts.onState);
      return m3.promise;
    },
  });

  const { els, hud, stage3d, setActiveEntry } = createStageHarness();
  const entryA = makeEntry('model', 'a.glb', ['idle', 'jump'], ['LOD0', 'LOD1']);
  const entryB = makeEntry('model', 'b.glb', ['attack'], ['LOD0']);
  const entryC = makeEntry('vfx', 'c.glb', ['burst']);

  setActiveEntry(entryA);
  const p1 = stage3d.load(entryA);
  await Promise.resolve();
  els.motionClipsEl.children[1].click();
  els.motionPlayBtn.click();
  els.lodBtns[2].click();

  // Switch to entryB before entryA finishes; entryA's pending intents must not leak.
  setActiveEntry(entryB);
  const p2 = stage3d.load(entryB);
  await Promise.resolve();
  m1.resolve(null);
  m2.resolve(ctrl2);
  await Promise.all([p1, p2]);

  assert.equal(ctrl2.state.activeClip, 'attack');
  assert.equal(ctrl2.state.playing, true);
  assert.equal(ctrl2.state.lodMode, 'auto');
  assert.equal(hud.activeClip, 'attack');

  // Stop while entryC mount is pending: resolved controller must be stopped and not attached.
  setActiveEntry(entryC);
  const p3 = stage3d.load(entryC);
  await Promise.resolve();
  els.vfxReplayBtn.click();
  stage3d.stop();
  m3.resolve(ctrl3);
  await p3;

  assert.equal(stage3d.state.ready, false);
  assert.equal(stage3d.state.controller, null);
  assert.deepEqual(ctrl3.calls, [['stop']]);
};

const restoreDom = installDomStubs();
try {
  await testFirstMountPendingCommands();
  await testAssetSwitchBlocksPreviousController();
  await testSupersededAndStoppedPendingMounts();
  console.log('stage3d tests passed');
} finally {
  restoreDom();
}
