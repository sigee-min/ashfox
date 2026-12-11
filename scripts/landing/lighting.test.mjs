import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bindStudioEvents } from '../../apps/site/src/studio/app/shortcuts.js';
import { handleStageShortcut } from '../../apps/site/src/studio/stage/events.js';
import { buildCatalogIndex } from '../../apps/site/src/studio/state.js';
import {
  installDomGlobals,
  makeFakeElement,
  prepareSceneFixture,
  recordListeners,
  targetIn,
  dispatchKeyboard,
} from './leaseDom.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');

// Landing parity (sweep #13, #14) + viewer zero-legacy contracts (#48, #53, #82, #84).
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
const read = (rel) => readFile(path.join(repoRoot, rel), 'utf8');

for (const rel of ['scripts/landing/viewer/ibl.js']) {
  const text = await read(rel);
  assert.match(text, /applyStudioEnvironment/, `${rel} uses the shared studio IBL`);
  assert.doesNotMatch(
    text,
    /PMREMGenerator|RoomEnvironment|EquirectangularReflectionMapping/,
    `${rel} must not bake a private environment`,
  );
}

for (const rel of ['scripts/landing/viewer/scene.js']) {
  const text = await read(rel);
  assert.match(text, /addViewportLighting\(scene\)/, `${rel} uses the shared studio rig`);
  assert.doesNotMatch(
    text,
    /new THREE\.(HemisphereLight|DirectionalLight)\(/,
    `${rel} must not build its own studio lights`,
  );
  // #48: no dead 'day' stage lookup or unreachable non-atmosphere world branch
  assert.doesNotMatch(
    text,
    /stage\s*===\s*['"]day['"]/,
    `${rel} must not look up nonexistent 'day' stage`,
  );
  assert.doesNotMatch(
    text,
    /else if \(cfg\.background === null && activeDomain === 'world'\)/,
    `${rel} must not keep unreachable world backdrop branch`,
  );
}

// #53: deterministic viewer ready handshake without 60x50ms polling or dual stop fallback
{
  const stage3d = await read('apps/site/src/studio/stage/stage3d.js');
  const landingJs = await read('apps/site/src/landing.js');
  const viewerEntry = await read('scripts/landing/viewer.js');
  assert.match(viewerEntry, /ashfox:viewer-ready/, 'viewer dispatches deterministic ready event');
  assert.doesNotMatch(
    stage3d,
    /setTimeout\(resolve,\s*50\)/,
    'stage3d must not poll with 50ms timer',
  );
  assert.doesNotMatch(
    landingJs,
    /setTimeout\(resolve,\s*50\)/,
    'landing must not poll with 50ms timer',
  );
  assert.doesNotMatch(
    stage3d,
    /setPlaying\?\.\(false\)/,
    'stage3d stop must use canonical controller.stop()',
  );
  // #301: one shared waiter; no ashfoxViewerReady promise or per-page copies remain.
  const handshake = await read('apps/site/src/viewerReady.js');
  assert.match(handshake, /window\.ashfoxWhenViewer = /, 'viewerReady.js owns the waiter');
  for (const [rel, text] of [
    ['stage3d.js', stage3d],
    ['landing.js', landingJs],
    ['viewer.js', viewerEntry],
  ]) {
    assert.doesNotMatch(
      text,
      /ashfoxViewerReady|addEventListener\(\s*'ashfox:viewer-ready'/,
      `${rel} must not re-own the handshake`,
    );
  }
  assert.match(stage3d, /window\.ashfoxWhenViewer\(signal\)/, 'stage3d awaits the shared waiter');
  assert.match(landingJs, /window\.ashfoxWhenViewer\(\)/, 'landing awaits the shared waiter');
}

// #84: backdrop requires canonical cameraSpawn.target (no heightMin/heightMax * 0.35 fallback)
{
  const backdrop = await read('scripts/landing/viewer/backdrop.js');
  assert.doesNotMatch(
    backdrop,
    /heightMin|heightMax|0\.35/,
    'backdrop must not guess target from heightMin/heightMax',
  );
  assert.match(
    backdrop,
    /missing required cameraSpawn\.target/,
    'backdrop must fail closed without cameraSpawn.target',
  );
}

// #82: motion controller selects clips[0] by default (never hardcoded wing_display) and honors ashfoxPreviewClip
{
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-motion-contract-'));
  try {
    const outfile = path.join(tempDir, 'motion.bundle.mjs');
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
    const { THREE, createMotionController } = await import(pathToFileURL(outfile).href);
    const root = new THREE.Group();
    const idle = new THREE.AnimationClip('idle', 1.0, []);
    const wing = new THREE.AnimationClip('wing_display', 1.0, []);
    const ctrl = createMotionController({ matches: false });
    ctrl.attach(root, [idle, wing]);
    assert.equal(
      ctrl.getState().activeClip,
      'idle',
      'default clip must be clips[0], not wing_display',
    );
    root.userData.ashfoxPreviewClip = 'wing_display';
    ctrl.attach(root, [idle, wing]);
    assert.equal(
      ctrl.getState().activeClip,
      'wing_display',
      'explicit ashfoxPreviewClip is honored',
    );
    ctrl.dispose();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// #701: Exercise actual document -> window dispatch and viewer.stop(), not isolated policy mocks.
const studioShortcutContext = (controller, onShow, onClose, onPlay) => {
  const catalog = ['a', 'b', 'c'].map((id) => ({ id, domain: 'world' }));
  const ctx = {
    catalog,
    catalogIndex: buildCatalogIndex(catalog),
    visibleEntries: catalog,
    state: { mode: 'stage', id: 'a', domain: 'all', genre: 'all', query: '', page: 1 },
    els: { root: { dataset: {} }, domainBtns: [] },
    copy: {},
    galleryApi: { update() {} },
    stageApi: {
      isFlyMode: () => controller.getState().cameraMode === 'fly',
      setActive: (active) => {
        if (!active) onClose();
      },
      setPosition() {},
      showAsset: onShow,
      handleShortcut: (e) =>
        handleStageShortcut(e, {
          activeEntry: catalog[0],
          els: { motionPlayBtn: { click: onPlay } },
        }),
    },
  };
  bindStudioEvents(ctx);
  return ctx;
};

const assertNativeKeys = (press) => {
  for (const [key, code] of [
    ['ArrowLeft', 'ArrowLeft'],
    ['ArrowRight', 'ArrowRight'],
    ['ArrowUp', 'ArrowUp'],
    ['ArrowDown', 'ArrowDown'],
    [' ', 'Space'],
    ['PageDown', 'PageDown'],
    ['Home', 'Home'],
  ]) {
    assert.equal(press(key, code, targetIn('pre')), 0, `code pane: ${code}`);
  }
  for (const tag of ['button', 'a']) {
    assert.equal(press(' ', 'Space', targetIn(tag)), 0, `native Space: ${tag}`);
  }
  assert.equal(press('r', 'KeyR', targetIn('input')), 0);
  assert.equal(press('r', 'KeyR', targetIn('div'), { ctrlKey: true }), 0);
};

const assertModeShortcuts = (press, mode, counts) => {
  const before = counts();
  assertNativeKeys(press);
  assert.deepEqual(counts(), before, 'native gestures cause no viewer or Studio action');
  assert.equal(press('r', 'KeyR'), 1);
  assert.equal(
    counts().resetSnapshots - before.resetSnapshots,
    1,
    `${mode} has one reset dispatch`,
  );
  assert.equal(press(' ', 'Space'), 1);
  for (const arrow of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
    assert.equal(press(arrow, arrow), 1, `${mode}: ${arrow} has one owner`);
  }
  const after = counts();
  assert.equal(after.plays - before.plays, mode === 'orbit' ? 1 : 0);
  assert.equal(after.selections - before.selections, mode === 'orbit' ? 4 : 0);
};

const setupShortcutScene = async (tempDir, metrics) => {
  const docEvents = recordListeners(document);
  const winEvents = recordListeners(window);
  const cameraPosition = await prepareSceneFixture(tempDir);
  const stage = { hidden: false, querySelector: () => null };
  const host = makeFakeElement('div', metrics);
  host.closest = (sel) => {
    if (sel === '[data-studio-stage]') return stage;
    if (sel === '[hidden]' && stage.hidden) return stage;
    return null;
  };
  const hostEvents = recordListeners(host);
  const counters = { resetSnapshots: 0, selections: 0, plays: 0, exits: 0 };
  document.exitPointerLock = () => {
    counters.exits += 1;
    document.pointerLockElement = null;
    docEvents.emit('pointerlockchange', {});
  };
  const url = 'https://example.test/input/test.world.json';
  const ctrl = await window.ashfoxViewer.mount(host, url, {
    domain: 'world',
    cameraMode: 'orbit',
    onState: () => {
      counters.resetSnapshots += 1;
    },
  });
  assert.ok(ctrl, 'world scene mounted');
  const ctx = studioShortcutContext(
    ctrl,
    () => {
      counters.selections += 1;
    },
    () => {
      stage.hidden = true;
      ctrl.stop();
    },
    () => {
      counters.plays += 1;
    },
  );
  const press = (key, code, target = targetIn('div'), extra, whileHeld) =>
    dispatchKeyboard(docEvents, winEvents, key, code, target, extra, whileHeld);
  const position = () => {
    ctrl.setGrid(false);
    return cameraPosition();
  };
  return {
    ctrl,
    ctx,
    press,
    position,
    stage,
    host,
    hostEvents,
    docEvents,
    winEvents,
    url,
    counts: () => ({ ...counters }),
  };
};

const assertStopped = (
  { ctrl, ctx, press, counts, docEvents, winEvents, hostEvents },
  pendingLock = false,
) => {
  press('Escape', 'Escape');
  assert.equal(ctx.state.mode, 'gallery');
  assert.equal(ctrl.getState().pointerLocked, false);
  assert.equal(winEvents.count('keydown'), 0);
  assert.equal(winEvents.count('keyup'), 0);
  assert.equal(docEvents.count('keydown'), 1, 'only Studio listener remains');
  assert.equal(docEvents.count('pointerlockchange'), Number(pendingLock));
  assert.equal(docEvents.count('pointerlockerror'), Number(pendingLock));
  assert.equal(hostEvents.count('click'), 0);
  const closed = counts();
  assertNativeKeys(press);
  assert.equal(press(' ', 'Space'), 0);
  assert.equal(press('ArrowDown', 'ArrowDown'), 0);
  assert.equal(press('r', 'KeyR'), 0);
  assert.deepEqual(counts(), closed);
};

const assertFlyMovement = ({ press, position, ctrl }) => {
  const frame = () => position();
  for (const [key, code] of [
    [' ', 'Space'],
    ['ArrowUp', 'ArrowUp'],
    ['ArrowLeft', 'ArrowLeft'],
  ]) {
    ctrl.setCameraPreset('reset');
    const before = position();
    assert.equal(press(key, code, targetIn('pre'), {}, frame), 0);
    assert.deepEqual(position().toArray(), before.toArray(), 'native key cannot move the camera');
    assert.equal(press(key, code, targetIn('div'), {}, frame), 1);
    const moved = position();
    assert.ok(moved.distanceTo(before) > 0, `${code} moves the fly camera`);
    assert.deepEqual(position().toArray(), moved.toArray(), 'keyup releases movement');
  }
};

const reopen = async ({ stage, ctx, ctrl, url, winEvents }, mode) => {
  stage.hidden = false;
  ctx.state.mode = 'stage';
  ctx.state.id = 'a';
  assert.ok(await ctrl.load(url, { domain: 'world', cameraMode: mode }));
  assert.equal(winEvents.count('keydown'), 1, 'reload restores exactly one input owner');
};

const beginOrbitDrag = ({ host, hostEvents, docEvents, position }, pointerId) => {
  const before = position();
  const event = { pointerId, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 };
  hostEvents.emit('pointerdown', event);
  assert.equal(host.hasPointerCapture(pointerId), true);
  assert.equal(docEvents.count('pointermove'), 1);
  docEvents.emit('pointermove', { ...event, clientX: 160 });
  assert.ok(position().distanceTo(before) > 0, 'orbit drag moves the actual camera');
  return event;
};

const releaseOrbitDrag = ({ docEvents, winEvents }, event) => {
  docEvents.emit('pointerup', event);
  winEvents.emit('pointerup', event);
  assert.equal(docEvents.count('pointermove'), 0);
};

const assertOrbitReconnect = async (harness) => {
  const first = beginOrbitDrag(harness, 1);
  assertStopped(harness);
  assert.equal(harness.host.hasPointerCapture(first.pointerId), false);
  releaseOrbitDrag(harness, first);
  await reopen(harness, 'orbit');
  const second = beginOrbitDrag(harness, 2);
  harness.ctrl.setCameraMode('fly');
  assert.equal(harness.host.hasPointerCapture(second.pointerId), false);
  releaseOrbitDrag(harness, second);
  harness.ctrl.setCameraMode('orbit');
  releaseOrbitDrag(harness, beginOrbitDrag(harness, 3));
};

const assertStandaloneFocus = ({ host, ctx, press }) => {
  const studioScope = host.closest;
  host.closest = () => null;
  const focused = targetIn('div');
  host.contains = (target) => target === focused;
  ctx.state.mode = 'gallery';
  assert.equal(press('r', 'KeyR'), 0, 'unfocused standalone viewer ignores shortcuts');
  assert.equal(press('r', 'KeyR', focused), 1, 'focused standalone viewer owns reset');
  host.closest = studioScope;
  ctx.state.mode = 'stage';
};

const assertLatePointerLock = async (harness, promiseBased, reopenBeforeGrant = false) => {
  const { ctrl, host, hostEvents, counts, docEvents } = harness;
  const pending = promiseBased ? Promise.withResolvers() : null;
  let requests = 0;
  host.requestPointerLock = () => {
    requests += 1;
    return pending?.promise;
  };
  hostEvents.emit('click', { target: host });
  hostEvents.emit('click', { target: host });
  assert.equal(requests, 1, 'only one lock request may be outstanding');
  assertStopped(harness, true);
  if (reopenBeforeGrant) {
    await reopen(harness, 'fly');
    hostEvents.emit('click', { target: host });
    assert.equal(requests, 1, 'retired request must settle before requesting again');
  }
  const exits = counts().exits;
  document.pointerLockElement = host;
  docEvents.emit('pointerlockchange', {});
  pending?.resolve();
  await pending?.promise;
  assert.equal(counts().exits, exits + 1, 'late lock grant is released after stop');
  assert.equal(document.pointerLockElement, null);
  assert.equal(ctrl.getState().pointerLocked, false);
  if (reopenBeforeGrant) assertStopped(harness);
  assert.equal(docEvents.count('pointerlockchange'), 0);
  assert.equal(docEvents.count('pointerlockerror'), 0);
};
const assertLatePointerLockError = (harness) => {
  const { host, hostEvents, docEvents } = harness;
  host.requestPointerLock = () => undefined;
  hostEvents.emit('click', { target: host });
  assertStopped(harness, true);
  docEvents.emit('pointerlockerror', {});
  assert.equal(docEvents.count('pointerlockchange'), 0);
  assert.equal(docEvents.count('pointerlockerror'), 0);
};

const assertLockAcrossMount = async ({ host, hostEvents, docEvents, counts, url }, metrics) => {
  host.requestPointerLock = () => undefined;
  hostEvents.emit('click', { target: host });
  const replacementHost = makeFakeElement('div', metrics);
  const replacementEvents = recordListeners(replacementHost);
  let requests = 0;
  replacementHost.requestPointerLock = () => {
    requests += 1;
  };
  const replacement = await window.ashfoxViewer.mount(replacementHost, url, {
    domain: 'world',
    cameraMode: 'fly',
  });
  replacementEvents.emit('click', { target: replacementHost });
  assert.equal(requests, 0, 'replacement cannot overtake a retired request');
  const exits = counts().exits;
  document.pointerLockElement = host;
  docEvents.emit('pointerlockchange', {});
  assert.equal(counts().exits, exits + 1);
  assert.equal(document.pointerLockElement, null);
  replacementEvents.emit('click', { target: replacementHost });
  assert.equal(requests, 1);
  docEvents.emit('pointerlockerror', {});
  replacement.dispose();
  assert.equal(docEvents.count('pointerlockchange'), 0);
};

const testKeyboardLifecycle = async () => {
  const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
  const dom = installDomGlobals(metrics);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-input-test-'));
  try {
    const harness = await setupShortcutScene(tempDir, metrics);
    const { ctrl, ctx, stage, host, docEvents, winEvents, press, counts } = harness;
    assert.equal(winEvents.count('keydown'), 1, 'one viewer keyboard listener');
    assertModeShortcuts(press, 'orbit', counts);
    await assertOrbitReconnect(harness);
    assertStopped(harness);
    assert.equal(counts().exits, 0);

    await reopen(harness, 'fly');
    assertModeShortcuts(press, 'fly', counts);
    assertFlyMovement(harness);
    document.pointerLockElement = host;
    docEvents.emit('pointerlockchange', {});
    assert.equal(ctrl.getState().pointerLocked, true);
    assertNativeKeys(press);
    assertStopped(harness);
    assert.equal(counts().exits, 1);

    await reopen(harness, 'fly');
    assertModeShortcuts(press, 'fly', counts);
    assertStandaloneFocus(harness);
    document.hidden = true;
    assert.equal(press(' ', 'Space'), 0);
    assert.equal(press('r', 'KeyR'), 0);
    document.hidden = false;
    // Hidden stage while a pending mount is being retired still cannot consume a key.
    stage.hidden = true;
    ctx.state.mode = 'gallery';
    assert.equal(press(' ', 'Space'), 0);
    assert.equal(press('r', 'KeyR'), 0);
    stage.hidden = false;
    ctx.state.mode = 'stage';
    await assertLatePointerLock(harness, true);
    await reopen(harness, 'fly');
    assertLatePointerLockError(harness);
    await reopen(harness, 'fly');
    await assertLatePointerLock(harness, false);
    await reopen(harness, 'fly');
    await assertLatePointerLock(harness, false, true);
    await reopen(harness, 'fly');
    await assertLockAcrossMount(harness, metrics);
    assert.equal(winEvents.count('keydown'), 0);
  } finally {
    delete globalThis.__ashfoxLeaseTestMetrics;
    dom.restore();
    await rm(tempDir, { recursive: true, force: true });
  }
};

await testKeyboardLifecycle();

console.log('landing studio lighting and viewer zero-legacy parity tests passed');
