import assert from 'node:assert/strict';
import { initStage } from '../src/studio/stage.js';
import { createViewerMounts } from '../../../scripts/landing/viewer/mounts.js';
import {
  createFakeEl,
  createStageHarness,
  createMockController,
  makeEntry,
  installDomStubs,
} from './stage3dHarness.mjs';

const ready = (viewer) => ({ status: 'ready', viewer });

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
  globalThis.window.ashfoxWhenViewer = async () =>
    ready({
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

  globalThis.window.ashfoxWhenViewer = async () =>
    ready({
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

  // Exercise every enabled HUD control and the camera reset command during pending mount.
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
  stage3d.setCameraPreset('reset');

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

// Simulate an outstanding decode that can finish after stop; only the live load may
// commit to the host. The real mount owner, not the mock controller, owns cancellation.
const createMountHarness = () => {
  const loads = [];
  const controllers = [];
  const promises = [];
  const mounts = createViewerMounts((host) => {
    let generation = 0;
    const ctrl = createMockController();
    const stop = ctrl.stop;
    Object.assign(ctrl, {
      host,
      load: async (src, opts) => {
        const seq = ++generation;
        const decode = Promise.withResolvers();
        loads.push({ src, opts, finish: decode.resolve });
        ctrl.bindOnState(opts.onState);
        await decode.promise;
        if (seq === generation) host.dataset.ready = src;
        // Even a loader returning a late success must not be published by the owner.
        return { src };
      },
      stop: () => {
        ++generation;
        stop();
      },
      dispose: () => {
        ++generation;
      },
    });
    controllers.push(ctrl);
    return ctrl;
  });
  const viewer = {
    mount: (...args) => {
      const result = mounts.mount(...args);
      promises.push(result);
      return result;
    },
  };
  window.ashfoxWhenViewer = async () => ready(viewer);
  return { viewer, loads, promises, controllers };
};

const createDetailHarness = () => {
  const elements = new Map(
    [
      'studio-stage',
      'stage-3d',
      'inspector-3d',
      'stage-loading',
      'stage-progress',
      'stage-2d',
      'stage-audio',
      'studio-audio',
    ].map((key) => [key, createFakeEl()]),
  );
  elements.get('studio-audio').pause = () => {};
  window.requestAnimationFrame = () => 1;
  const root = {
    querySelector: (selector) => elements.get(selector.slice(6, -1)) ?? null,
    querySelectorAll: () => [],
  };
  const stage = initStage(root, { copy: {}, lang: 'en' });
  stage.setActive(true);
  return {
    stage,
    host: elements.get('inspector-3d'),
    loading: elements.get('stage-loading'),
    elements,
  };
};

const testInitialMountNavigation = async (domain) => {
  const { loads, promises, controllers } = createMountHarness();
  const { stage, host, loading, elements } = createDetailHarness();
  stage.showAsset(makeEntry('model', 'initial.glb', []));
  await Promise.resolve();
  assert.equal(loads.length, 1);
  assert.equal(loading.hidden, false);
  const ctrl = controllers[0];

  if (domain === 'close') {
    stage.setActive(false);
    assert.equal(elements.get('studio-stage').hidden, true);
  } else {
    stage.showAsset(makeEntry(domain, 'non-3d', []));
    assert.equal(elements.get('stage-3d').hidden, true);
    assert.equal(elements.get(domain === 'sound' ? 'stage-audio' : 'stage-2d').hidden, false);
  }
  assert.deepEqual(
    ctrl.calls,
    [['stop']],
    'navigation stops the pending initial controller immediately',
  );
  assert.equal(loading.hidden, true);
  loads[0].opts.onProgress(0.8);
  loads[0].finish();
  assert.equal(await promises[0], null);
  assert.equal(host.dataset.ready, undefined, 'late decode cannot commit to the hidden host');
  assert.equal(loading.hidden, true);
  assert.deepEqual(ctrl.calls, [['stop']], 'late mount cannot attach or stop another generation');
};

const testOverlappingReadiness = async (withStaleViewer) => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const { viewer, loads, controllers } = createMountHarness();
  const { els, hud, stage3d, setActiveEntry } = createStageHarness();
  const entryA = makeEntry('model', 'a.glb', ['idle', 'jump'], ['LOD0', 'LOD1']);
  const entryB = makeEntry('model', 'b.glb', ['attack'], ['LOD0']);
  const entryC = makeEntry('vfx', 'c.glb', ['burst']);

  window.ashfoxWhenViewer = () => first.promise;
  setActiveEntry(entryA);
  const p1 = stage3d.load(entryA);
  els.motionClipsEl.children[1].click();
  window.ashfoxWhenViewer = () => second.promise;
  setActiveEntry(entryB);
  const p2 = stage3d.load(entryB);
  second.resolve(ready(viewer));
  await Promise.resolve();
  loads[0].opts.onProgress(0.4);
  first.resolve(withStaleViewer ? ready(viewer) : { status: 'unavailable' });
  await p1;
  assert.equal(loads.length, 1, 'stale readiness must never start a mount');
  assert.equal(els.loadingEl.hidden, false);
  assert.equal(els.progressBarEl.style.width, '40%');
  assert.equal(hud.activeClip, 'attack');

  const third = Promise.withResolvers();
  window.ashfoxWhenViewer = () => third.promise;
  setActiveEntry(entryC);
  const p3 = stage3d.load(entryC);
  assert.deepEqual(
    controllers[0].calls,
    [['stop']],
    'supersession cancels before the next readiness',
  );
  loads[0].opts.onProgress(0.9);
  loads[0].finish();
  await p2;
  assert.equal(stage3d.state.controller, null);
  assert.equal(els.host3d.dataset.ready, undefined);
  assert.equal(els.loadingEl.hidden, false);
  assert.equal(els.progressBarEl.style.width, '15%');

  third.resolve(ready(viewer));
  await Promise.resolve();
  loads[1].finish();
  await p3;
  assert.equal(controllers.length, 1, 'reopening the same host reuses the controller');
  assert.equal(stage3d.state.controller, controllers[0]);
  assert.equal(stage3d.state.ready, true);
  assert.equal(els.host3d.dataset.ready, 'c.glb');
  assert.equal(els.loadingEl.hidden, true);
  assert.deepEqual(controllers[0].calls, [['stop'], ['setSpeed', 1]]);
  stage3d.stop();
  assert.equal(stage3d.state.controller, null);
  assert.deepEqual(controllers[0].calls, [['stop'], ['setSpeed', 1], ['stop']]);
};

const testCloseBeforeReadiness = async () => {
  const { viewer, loads } = createMountHarness();
  const { els, stage3d } = createStageHarness();
  const handshake = Promise.withResolvers();
  window.ashfoxWhenViewer = () => handshake.promise;
  const pending = stage3d.load(makeEntry('model', 'initial.glb', []));
  stage3d.stop();
  handshake.resolve(ready(viewer));
  await pending;
  assert.equal(loads.length, 0);
  assert.equal(stage3d.state.controller, null);
  assert.equal(els.loadingEl.hidden, true);
};

const testStaleMountAfterReopen = async () => {
  const { loads, controllers } = createMountHarness();
  const { els, stage3d, setActiveEntry } = createStageHarness();
  const first = makeEntry('model', 'initial.glb', []);
  const second = makeEntry('model', 'reopened.glb', []);
  setActiveEntry(first);
  const p1 = stage3d.load(first);
  await Promise.resolve();
  stage3d.stop();

  setActiveEntry(second);
  const p2 = stage3d.load(second);
  await Promise.resolve();
  loads[1].finish();
  await p2;
  const ctrl = controllers[0];
  assert.equal(controllers.length, 1);
  assert.equal(stage3d.state.controller, ctrl);

  loads[0].opts.onProgress(0.9);
  loads[0].finish();
  await p1;
  assert.equal(stage3d.state.controller, ctrl);
  assert.equal(stage3d.state.ready, true);
  assert.equal(els.host3d.dataset.ready, 'reopened.glb');
  assert.equal(els.loadingEl.hidden, true);
  assert.deepEqual(ctrl.calls, [['stop'], ['setSpeed', 1]]);
};

const testMountSignalOwnership = async () => {
  const { viewer, loads, controllers } = createMountHarness();
  const first = new AbortController();
  const second = new AbortController();
  const host = createFakeEl();
  const p1 = viewer.mount(host, 'first.glb', { signal: first.signal });
  const p2 = viewer.mount(host, 'second.glb', { signal: second.signal });
  first.abort();
  assert.equal(controllers.length, 1);
  assert.deepEqual(controllers[0].calls, [], 'older signal cannot stop a reused controller');
  loads[0].finish();
  assert.equal(await p1, null);
  assert.equal(host.dataset.ready, undefined);
  loads[1].finish();
  assert.equal(await p2, controllers[0]);
  assert.equal(host.dataset.ready, 'second.glb');
  assert.equal(await viewer.mount(createFakeEl(), 'aborted.glb', { signal: first.signal }), null);
  assert.equal(controllers.length, 1, 'pre-aborted mount must not replace the current host');
  const otherHost = createFakeEl();
  const p3 = viewer.mount(otherHost, 'third.glb');
  second.abort();
  loads[2].finish();
  assert.equal(await p3, controllers[1]);
  assert.deepEqual(controllers[1].calls, [], 'older signal cannot stop another host');
};

const restoreDom = installDomStubs();
try {
  await testFirstMountPendingCommands();
  await testAssetSwitchBlocksPreviousController();
  for (const domain of ['close', 'sprite', 'sound']) await testInitialMountNavigation(domain);
  await testCloseBeforeReadiness();
  for (const withStaleViewer of [true, false]) await testOverlappingReadiness(withStaleViewer);
  await testStaleMountAfterReopen();
  await testMountSignalOwnership();
  console.log('stage3d tests passed');
} finally {
  restoreDom();
}
