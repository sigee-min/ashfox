import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildLeaseBundle, installDomGlobals, makeFakeElement } from './leaseDom.mjs';
import { testViewerStartupFailures } from './failureCases.mjs';
import { bindMotionEvents } from '../../apps/site/src/studio/stage/events.js';
import { createHudState, syncHudControls } from '../../apps/site/src/studio/stage/hud.js';
import { createStage3dController } from '../../apps/site/src/studio/stage/stage3d.js';

const ONE_SHOT_URL = '/media/timeline-oneshot.glb';
const LOOP_URL = '/media/timeline-loop.glb';

const makeTimedGlb = (name, duration, ashfoxLoop) => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const times = new Float32Array([0, duration]);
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
      { bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [duration] },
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
    animations: [
      {
        name,
        extras: { ashfoxLoop },
        samplers: [{ input: 1, interpolation: 'LINEAR', output: 2 }],
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
      },
    ],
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

const installFakeClock = (startMs = 1000) => {
  const origPerfNow = performance.now.bind(performance);
  let nowMs = startMs;
  let nextId = 1;
  const pending = new Map();
  performance.now = () => nowMs;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    pending.delete(id);
  };
  const stepFrame = (dtMs) => {
    nowMs += dtMs;
    const batch = [...pending.entries()];
    pending.clear();
    for (const [, cb] of batch) cb(nowMs);
  };
  const restore = () => {
    pending.clear();
    performance.now = origPerfNow;
  };
  return { getNow: () => nowMs, stepFrame, restore };
};

const makeHudButton = (dataset = {}) => {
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
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    click() {
      for (const fn of listeners.get('click') ?? []) fn({ target: el });
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute: (k) => attrs.get(k) ?? null,
    append(...nodes) {
      el.children.push(...nodes);
    },
    querySelectorAll: (sel) => (sel === '[data-clip-btn]' ? el.children : []),
    set innerHTML(v) {
      if (v === '') el.children = [];
    },
  };
  return el;
};

const testOneShotTerminalSnapshot = async (clock, metrics) => {
  const host = makeFakeElement('div', metrics);
  const snapshots = [];
  const ctrl = await window.ashfoxViewer.mountScene(host, ONE_SHOT_URL, {
    domain: 'vfx',
    onState: (state) => snapshots.push({ at: clock.getNow(), ...state }),
  });
  assert.ok(ctrl, 'one-shot viewer controller must mount');
  assert.equal(ctrl.getState().playing, true);
  assert.equal(ctrl.getState().progress, 0);
  snapshots.length = 0;

  // Clip duration is 0.125s (exact float32): t+50ms throttled, t+100ms emits playing,
  // t+125ms completes 25ms after the previous emit (inside the 80ms throttle window).
  clock.stepFrame(50);
  assert.equal(snapshots.length, 0, 'playing frame inside 80ms throttle must not emit');
  clock.stepFrame(50);
  assert.equal(snapshots.length, 1, 'playing frame past 80ms throttle must emit');
  assert.equal(snapshots[0].playing, true);
  assert.ok(snapshots[0].progress > 0 && snapshots[0].progress < 1);

  clock.stepFrame(25);
  assert.equal(
    snapshots.length,
    2,
    'one-shot completion must emit terminal snapshot even inside 80ms throttle window',
  );
  assert.equal(snapshots[1].playing, false);
  assert.equal(snapshots[1].progress, 1);

  for (let i = 0; i < 4; i += 1) clock.stepFrame(50);
  const stoppedSnapshots = snapshots.filter((s) => s.playing === false);
  assert.equal(
    stoppedSnapshots.length,
    1,
    'completed one-shot must emit exactly one stopped state',
  );
  ctrl.dispose();
};

const testStudioOneClickRestart = async (clock, metrics) => {
  const els = {
    stage3d: makeHudButton(),
    host3d: makeFakeElement('div', metrics),
    loadingEl: makeHudButton(),
    progressBarEl: makeHudButton(),
    backdropBtns: [],
    camModeBtns: [],
    lodBtns: [],
    speedBtns: [],
    motionBar: makeHudButton(),
    motionClipsEl: makeHudButton(),
    motionPlayBtn: makeHudButton(),
    scrubInput: makeHudButton(),
    vfxReplayBtn: makeHudButton(),
  };
  const entry = { domain: 'vfx', outputHref: ONE_SHOT_URL, meta: { clips: ['flame_cleave'] } };
  const hud = createHudState();
  const syncHud = (state) =>
    syncHudControls(els, hud, { copy: {}, getActiveEntry: () => entry }, state);
  const stage3d = createStage3dController(els, hud, syncHud, () => entry, {});
  bindMotionEvents(els, stage3d, hud);
  window.ashfoxWhenViewer = async () => ({ status: 'ready', viewer: window.ashfoxViewer });

  await stage3d.load(entry);
  assert.equal(hud.playing, true);
  assert.equal(els.motionPlayBtn.getAttribute('aria-pressed'), 'true');

  clock.stepFrame(50);
  clock.stepFrame(50);
  clock.stepFrame(25);
  assert.equal(hud.playing, false, 'HUD must reflect stopped state when one-shot finishes');
  assert.equal(els.motionPlayBtn.getAttribute('aria-pressed'), 'false');
  assert.match(els.motionPlayBtn.textContent, /Play/);
  assert.equal(els.scrubInput.value, '1000');

  els.motionPlayBtn.click();
  assert.equal(hud.playing, true, 'single play click must restart completed one-shot');
  assert.equal(els.motionPlayBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(stage3d.state.controller.getState().playing, true);
  assert.equal(stage3d.state.controller.getState().progress, 0);

  clock.stepFrame(50);
  const mid = stage3d.state.controller.getState();
  assert.equal(mid.playing, true);
  assert.ok(mid.progress > 0 && mid.progress < 1, 'restarted clip must advance on next frame');
  stage3d.state.controller.dispose();
};

const testLoopingClipRemainsThrottled = async (clock, metrics) => {
  const host = makeFakeElement('div', metrics);
  const snapshots = [];
  const ctrl = await window.ashfoxViewer.mountScene(host, LOOP_URL, {
    domain: 'model',
    onState: (state) => snapshots.push({ at: clock.getNow(), ...state }),
  });
  assert.ok(ctrl, 'looping viewer controller must mount');
  snapshots.length = 0;

  for (let i = 0; i < 20; i += 1) clock.stepFrame(20);
  assert.equal(snapshots.length, 5, '400ms of 20ms frames must throttle to 5 emits at 80ms');
  for (let i = 0; i < snapshots.length; i += 1) {
    assert.equal(snapshots[i].playing, true, 'looping clip must remain playing');
    if (i > 0) {
      assert.ok(
        snapshots[i].at - snapshots[i - 1].at >= 80,
        'looping timeline emits must stay >= 80ms apart',
      );
    }
  }
  ctrl.dispose();
};

const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-timeline-test-'));
const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
const dom = installDomGlobals(metrics);
const clock = installFakeClock(1000);
try {
  await testViewerStartupFailures(tempDir);
  const glbByUrl = new Map([
    [ONE_SHOT_URL, makeTimedGlb('flame_cleave', 0.125, 'hold_on_last_frame')],
    [LOOP_URL, makeTimedGlb('idle', 0.25, 'loop')],
  ]);
  globalThis.fetch = async (url) => {
    const bytes = glbByUrl.get(String(url));
    if (!bytes) return { ok: false, status: 404, headers: { get: () => null } };
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => ab };
  };
  await buildLeaseBundle(tempDir);
  await testOneShotTerminalSnapshot(clock, metrics);
  await testStudioOneClickRestart(clock, metrics);
  await testLoopingClipRemainsThrottled(clock, metrics);
  console.log('landing viewer timeline completion and throttle tests passed');
} finally {
  clock.restore();
  dom.restore();
  await rm(tempDir, { recursive: true, force: true });
}
