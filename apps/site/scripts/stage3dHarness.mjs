import assert from 'node:assert/strict';
import { bindHudEvents, bindMotionEvents } from '../src/studio/stage/events.js';
import { createHudState, syncHudControls } from '../src/studio/stage/hud.js';
import { createStage3dController } from '../src/studio/stage/stage3d.js';

export const createFakeEl = (dataset = {}) => {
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

export const createStageHarness = () => {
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
  const stage3d = createStage3dController(els, hud, syncHud, () => activeEntry, {});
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

const createMockState = (initial) => ({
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
});

export const createMockController = (initial = {}) => {
  const calls = [];
  const state = createMockState(initial);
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

export const makeEntry = (domain, outputHref, clips, lods = [], triangles = 0) => ({
  domain,
  outputHref,
  meta: { clips, lods, triangles },
});

export const installDomStubs = () => {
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
    ashfoxWhenViewer: async () => ({ status: 'unavailable' }),
  };
  return () => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHtmlElement;
  };
};
