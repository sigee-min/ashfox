import { createStubViewerContext, makeStubEl } from './support/devstudio';
import { presetLook } from '../../src/observe/studioLook';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import {
  createDevViewerRefresher,
  disposeDevViewer,
  pickAtPointer,
} from '../../../../packages/render-core/src/devViewer/state';
import type {
  DevInspectRef,
  DevViewerState,
  SceneMountLoaders,
  ViewerContext,
} from '../../../../packages/render-core/src/devViewer/contract';
import type { GlbModelHandle } from '../../../../packages/render-core/src/glbModel';
import type {
  StructureObservationPayload,
  StructureSceneHandle,
} from '../../../../packages/render-core/src/glbStruct';
import type {
  VfxGlbHandle,
  VfxObservationPayload,
} from '../../../../packages/render-core/src/glbVfx';
import { getActiveWebGlContextCount } from '../../../../packages/render-core/src/viewer/viewportHost';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const defer = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => void (resolve = r));
  return { promise, resolve };
};

const withStubDocument = async (run: () => Promise<void>): Promise<void> => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { hidden: false, createElement: () => makeStubEl() },
  });
  try {
    await run();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  }
};

const baseState = (overrides: Partial<DevViewerState> = {}): DevViewerState => ({
  revision: 1,
  ok: true,
  kind: 'sprite',
  entry: 'demo/asset',
  selected: 'demo/asset',
  products: [],
  auditScore: 95,
  auditDelta: null,
  diagnostics: [],
  inspectRefs: [],
  ...overrides,
});

const attachTrackedShadows = (scene: THREE.Scene): { map: number; mapPass: number } => {
  const key = scene.children.find((x) => x instanceof THREE.DirectionalLight);
  assert.ok(key instanceof THREE.DirectionalLight, 'scene has casting key light');
  const counts = { map: 0, mapPass: 0 };
  const map = new THREE.WebGLRenderTarget(2, 2);
  const mapPass = new THREE.WebGLRenderTarget(2, 2);
  map.addEventListener('dispose', () => void (counts.map += 1));
  mapPass.addEventListener('dispose', () => void (counts.mapPass += 1));
  key.shadow.map = map;
  key.shadow.mapPass = mapPass;
  return counts;
};

const STUB_DOC = { animations: {} } as unknown as ProjectDocument;
const STUB_VFX = {
  look: presetLook('moonlit_lantern'),
  glb: '',
  durationSeconds: 1,
  loop: 'loop',
} as unknown as VfxObservationPayload;
const STUB_STRUCT = {} as unknown as StructureObservationPayload;

const namedGroup = (name: string): THREE.Group => {
  const group = new THREE.Group();
  group.name = name;
  return group;
};

const makeModelHandle = (root: THREE.Group, dispose: () => void): GlbModelHandle => ({
  root,
  look: presetLook('sunlit_voxel'),
  gltfRoot: root,
  selectable: [],
  objectsByAshfoxId: new Map(),
  clips: [],
  poseAt: () => {},
  dispose,
});
const makeVfxHandle = (
  root: THREE.Group,
  poseAt: () => void,
  dispose: () => void,
): VfxGlbHandle => ({ root, clips: [], poseAt, dispose });
const makeStructHandle = (root: THREE.Group, dispose: () => void): StructureSceneHandle => ({
  root,
  look: presetLook('sunlit_voxel'),
  bounds: new THREE.Box3(),
  dispose,
});
const makeRef = (id: string, symbol: string, kind: string): DevInspectRef => ({
  id,
  symbol,
  kind,
  file: `demo/${id}.ashfox`,
  line: 1,
  column: 1,
  sourceRef: `demo/${id}.ashfox:1:1`,
});
const assertInspect = (ctx: ViewerContext, ref: DevInspectRef, note: string): void => {
  assert.deepEqual(ctx.activeRefs, [ref], note);
  assert.match(ctx.dom.inspectEl.textContent, new RegExp(ref.symbol), note);
};

const applyState = (
  ctx: ViewerContext,
  state: DevViewerState,
  loaders?: SceneMountLoaders,
): Promise<void> =>
  createDevViewerRefresher(ctx, {
    fetchState: async () => state,
    resolveEntryIntent: () => null,
    selectEntry: async () => false,
    syncEntryParam: () => {},
    loaders,
  })();

const testShadowMapDisposal = async (): Promise<void> => {
  // Repeated revision transitions and viewer teardown leak zero shadow maps.
  const ctx = createStubViewerContext();
  const tracked: { map: number; mapPass: number }[] = [];
  for (let rev = 1; rev <= 3; rev += 1) {
    await applyState(ctx, baseState({ revision: rev, kind: 'vfx', vfx: STUB_VFX }), {
      loadVfx: async () =>
        makeVfxHandle(
          namedGroup('fixture'),
          () => {},
          () => {},
        ),
      loadModel: async () => assert.fail(),
      buildStructure: async () => assert.fail(),
    });
    tracked.push(attachTrackedShadows(ctx.viewer.scene));
  }
  assert.deepEqual(tracked[0], { map: 1, mapPass: 1 }, 'rev 1 shadow maps disposed on rev 2');
  assert.deepEqual(tracked[1], { map: 1, mapPass: 1 }, 'rev 2 shadow maps disposed on rev 3');
  assert.deepEqual(tracked[2], { map: 0, mapPass: 0 }, 'rev 3 shadow maps still active');
  assert.equal(getActiveWebGlContextCount(), 1, 'shared viewport reuses a single WebGL context');

  disposeDevViewer(ctx);
  assert.deepEqual(tracked[2], { map: 1, mapPass: 1 }, 'rev 3 shadow maps disposed on teardown');
  disposeDevViewer(ctx);
  assert.deepEqual(tracked[2], { map: 1, mapPass: 1 }, 'teardown disposal is idempotent');
};

const testBoxHelperDisposal = async (): Promise<void> => {
  const ctx = createStubViewerContext();
  const meshA = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  meshA.position.set(-1.5, 0, 0);
  meshA.updateMatrixWorld();
  const meshB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  meshB.position.set(1.5, 0, 0);
  meshB.updateMatrixWorld();
  ctx.viewer.scene.add(meshA, meshB);
  ctx.selectable = [meshA, meshB];

  const trackHighlight = (): { geom: number; mat: number } => {
    assert.ok(ctx.highlight instanceof THREE.BoxHelper, 'selection creates BoxHelper');
    const counts = { geom: 0, mat: 0 };
    ctx.highlight.geometry.addEventListener('dispose', () => void (counts.geom += 1));
    const mat = ctx.highlight.material;
    assert.ok(!Array.isArray(mat));
    mat.addEventListener('dispose', () => void (counts.mat += 1));
    return counts;
  };

  // Pick A -> Pick B (disposes A) -> Click empty (deselects & disposes B).
  pickAtPointer(ctx, 120, 200);
  const first = trackHighlight();
  pickAtPointer(ctx, 280, 200);
  assert.deepEqual(first, { geom: 1, mat: 1 }, 'previous BoxHelper disposed on new pick');
  const second = trackHighlight();
  pickAtPointer(ctx, 200, 10);
  assert.deepEqual(second, { geom: 1, mat: 1 }, 'active BoxHelper disposed on deselection');
  assert.equal(ctx.highlight, null, 'highlight cleared on deselection');

  // Pick A -> revision reset disposes BoxHelper.
  pickAtPointer(ctx, 120, 200);
  const third = trackHighlight();
  await applyState(ctx, baseState({ revision: 2 }));
  assert.deepEqual(third, { geom: 1, mat: 1 }, 'BoxHelper disposed on revision reset');
  assert.equal(ctx.highlight, null, 'highlight cleared on revision reset');

  // Pick A -> viewer teardown disposes BoxHelper.
  ctx.viewer.scene.add(meshA);
  ctx.selectable = [meshA];
  ctx.viewer.camera.position.set(0, 0, 10);
  ctx.viewer.camera.lookAt(0, 0, 0);
  ctx.viewer.camera.updateMatrixWorld();
  pickAtPointer(ctx, 120, 200);
  const fourth = trackHighlight();
  disposeDevViewer(ctx);
  assert.deepEqual(fourth, { geom: 1, mat: 1 }, 'BoxHelper disposed on viewer teardown');
  assert.equal(ctx.highlight, null, 'highlight cleared on teardown');

  meshA.geometry.dispose();
  (meshA.material as THREE.Material).dispose();
  meshB.geometry.dispose();
  (meshB.material as THREE.Material).dispose();
};

const testAsyncLoadGenerationGuards = async (): Promise<void> => {
  // 1. Out-of-order refresh / SSE ready / SSE update fetches keep only the latest token.
  const ctx = createStubViewerContext();
  const fetch1 = defer<DevViewerState | null>();
  const fetch2 = defer<DevViewerState | null>();
  const fetch3 = defer<DevViewerState | null>();
  const queue = [fetch1, fetch2, fetch3];
  let fetchIndex = 0;
  const synced: (string | null)[] = [];
  const refresh = createDevViewerRefresher(ctx, {
    fetchState: () => queue[fetchIndex++]!.promise,
    resolveEntryIntent: () => null,
    selectEntry: async () => false,
    syncEntryParam: (id) => synced.push(id),
  });

  const p1 = refresh();
  const p2 = refresh();
  const p3 = refresh();
  fetch3.resolve(baseState({ revision: 3, entry: 'demo/rev3', selected: 'demo/rev3' }));
  await p3;
  fetch1.resolve(baseState({ revision: 1, entry: 'demo/rev1', selected: 'demo/rev1' }));
  fetch2.resolve(baseState({ revision: 2, entry: 'demo/rev2', selected: 'demo/rev2' }));
  await Promise.all([p1, p2]);
  assert.equal(ctx.dom.titleEl.textContent, 'demo/rev3 (sprite)', 'latest refresh wins');
  assert.deepEqual(synced, ['demo/rev3'], 'stale refreshes do not mutate URL state');

  // 2. Stale async model load resolves after newer VFX load -> immediate GPU disposal, no clobber.
  const modelDef = defer<GlbModelHandle>();
  const vfxDef = defer<VfxGlbHandle>();
  const structDef = defer<StructureSceneHandle>();
  const loaders: SceneMountLoaders = {
    loadModel: () => modelDef.promise,
    loadVfx: () => vfxDef.promise,
    buildStructure: () => structDef.promise,
  };

  let staleModelDisposed = 0;
  let activeVfxDisposed = 0;
  let activeVfxTickCalls = 0;
  const staleModelRoot = namedGroup('staleModel');
  const activeVfxRoot = namedGroup('activeVfx');

  const modelPromise = applyState(
    ctx,
    baseState({ revision: 4, kind: 'model', document: STUB_DOC }),
    loaders,
  );
  await Promise.resolve();
  const vfxPromise = applyState(
    ctx,
    baseState({ revision: 5, kind: 'vfx', vfx: STUB_VFX }),
    loaders,
  );

  vfxDef.resolve(
    makeVfxHandle(
      activeVfxRoot,
      () => void (activeVfxTickCalls += 1),
      () => void (activeVfxDisposed += 1),
    ),
  );
  await vfxPromise;
  assert.equal(ctx.viewer.playback.getState().playing, true, 'active VFX starts playing');

  modelDef.resolve(makeModelHandle(staleModelRoot, () => void (staleModelDisposed += 1)));
  await modelPromise;

  assert.equal(staleModelDisposed, 1, 'stale model immediately disposed');
  assert.equal(activeVfxDisposed, 0, 'active VFX not disposed by stale model');
  assert.equal(
    ctx.viewer.scene.getObjectByName('staleModel'),
    undefined,
    'stale model not mounted',
  );
  assert.equal(ctx.viewer.scene.getObjectByName('activeVfx'), activeVfxRoot, 'active VFX remains');
  const beforeTick = activeVfxTickCalls;
  ctx.viewer.playback.update(0.5);
  assert.equal(
    activeVfxTickCalls,
    beforeTick + 1,
    'active VFX playback clock drives active handle',
  );

  // 3. Stale async structure load resolves after viewer teardown -> immediately disposed.
  let staleStructDisposed = 0;
  const staleStructRoot = namedGroup('staleStruct');
  const structPromise = applyState(
    ctx,
    baseState({ revision: 6, kind: 'structure', structure: STUB_STRUCT }),
    loaders,
  );
  await Promise.resolve();
  disposeDevViewer(ctx);
  assert.equal(activeVfxDisposed, 1, 'previous active VFX disposed on teardown');

  structDef.resolve(makeStructHandle(staleStructRoot, () => void (staleStructDisposed += 1)));
  await structPromise;
  assert.equal(staleStructDisposed, 1, 'in-flight structure load disposed on teardown resolve');
  assert.equal(ctx.viewer.scene.getObjectByName('staleStruct'), undefined, 'no post-dispose mount');
};

const testCommittedScenePreservedOnSupersedingEmptyRefresh = async (): Promise<void> => {
  const ctx = createStubViewerContext();
  const counts = { vfxDisposed: 0, vfxTicks: 0, staleDisposed: 0, nextDisposed: 0 };
  const committedVfxRoot = namedGroup('committedVfx');
  const staleModelRoot = namedGroup('staleReplacementModel');
  const nextStructRoot = namedGroup('nextStruct');
  const deferredReplacement = defer<GlbModelHandle>();
  const loaders: SceneMountLoaders = {
    loadVfx: async () =>
      makeVfxHandle(
        committedVfxRoot,
        () => void (counts.vfxTicks += 1),
        () => void (counts.vfxDisposed += 1),
      ),
    loadModel: () => deferredReplacement.promise,
    buildStructure: async () =>
      makeStructHandle(nextStructRoot, () => void (counts.nextDisposed += 1)),
  };

  const committedRef = makeRef('vfx', 'sparkEmitter', 'vfx');
  const replacementRef = makeRef('model', 'stalePart', 'part');
  const nextStructRef = makeRef('struct', 'greatHall', 'room');
  const states: (DevViewerState | null)[] = [
    baseState({ revision: 1, kind: 'vfx', vfx: STUB_VFX, inspectRefs: [committedRef] }),
    baseState({ revision: 2, kind: 'model', document: STUB_DOC, inspectRefs: [replacementRef] }),
    null,
    baseState({
      revision: 3,
      ok: false,
      kind: 'error',
      diagnostics: [{ code: 'E_SYNTAX', message: 'unexpected token' }],
    }),
    baseState({
      revision: 4,
      kind: 'structure',
      structure: STUB_STRUCT,
      inspectRefs: [nextStructRef],
    }),
  ];
  let fetchIndex = 0;
  const refresh = createDevViewerRefresher(ctx, {
    fetchState: async () => states[fetchIndex++] ?? null,
    resolveEntryIntent: () => null,
    selectEntry: async () => false,
    syncEntryParam: () => {},
    loaders,
  });

  // 1. Commit an initial active 3D scene.
  await refresh();
  const committedScene = ctx.viewer.scene;
  const committedShadows = attachTrackedShadows(committedScene);
  assert.equal(ctx.viewer.scene.getObjectByName('committedVfx'), committedVfxRoot);
  assert.equal(ctx.viewer.playback.getState().playing, true);
  assert.equal(ctx.viewer.getState().ready, true, 'initial committed scene is ready');
  assert.equal(ctx.viewer.viewport.canDrawNow(), true, 'initial committed viewport can draw');
  assertInspect(ctx, committedRef, 'committed inspect refs installed');

  // 2. Start a deferred replacement load; committed scene and inspect refs stay active while loading.
  const replacementPromise = refresh();
  await Promise.resolve();
  assert.equal(counts.vfxDisposed, 0, 'committed scene not disposed while replacement loads');
  assert.deepEqual(committedShadows, { map: 0, mapPass: 0 }, 'committed lighting stays active');
  assert.equal(ctx.viewer.scene, committedScene, 'committed scene remains mounted while loading');
  assert.equal(ctx.viewer.getState().ready, true, 'committed scene stays ready while loading');
  assert.equal(ctx.viewer.viewport.canDrawNow(), true, 'viewport stays drawable while loading');
  assertInspect(ctx, committedRef, 'committed inspect refs preserved while loading');

  // 3. Superseding refresh returns no state (non-OK `/api/state`), invalidating the replacement.
  await refresh();
  deferredReplacement.resolve(
    makeModelHandle(staleModelRoot, () => void (counts.staleDisposed += 1)),
  );
  await replacementPromise;

  assert.equal(counts.staleDisposed, 1, 'stale replacement discarded and disposed on resolve');
  assert.equal(counts.vfxDisposed, 0, 'last committed scene remains undisposed');
  assert.deepEqual(committedShadows, { map: 0, mapPass: 0 }, 'last committed shadows undisposed');
  assert.equal(ctx.viewer.scene, committedScene, 'last committed scene remains active');
  assert.equal(ctx.viewer.scene.getObjectByName('committedVfx'), committedVfxRoot);
  assert.equal(ctx.viewer.scene.getObjectByName('staleReplacementModel'), undefined);
  assert.equal(
    ctx.viewer.getState().ready,
    true,
    'ready stays true after superseding null refresh',
  );
  assert.equal(
    ctx.viewer.viewport.canDrawNow(),
    true,
    'viewport.canDrawNow() stays true after superseding null refresh',
  );
  const framesBeforeNullRender = ctx.viewer.getState().renderedFrames;
  ctx.viewer.renderIfLive();
  assert.equal(
    ctx.viewer.getState().renderedFrames,
    framesBeforeNullRender + 1,
    'preserved scene renders live after superseding null refresh',
  );
  assertInspect(ctx, committedRef, 'committed inspect refs survive failed refresh');
  assert.doesNotMatch(ctx.dom.inspectEl.textContent, /stalePart/, 'replacement ref never leaked');
  const ticksBefore = counts.vfxTicks;
  ctx.viewer.playback.update(0.5);
  assert.equal(counts.vfxTicks, ticksBefore + 1, 'committed scene still ticks');

  // 3b. Superseding diagnostic (`ok: false`) refresh preserves the live scene without freezing.
  await refresh();
  assert.equal(counts.vfxDisposed, 0, 'committed scene stays undisposed on ok:false refresh');
  assert.deepEqual(committedShadows, { map: 0, mapPass: 0 }, 'shadows undisposed on ok:false');
  assert.equal(ctx.viewer.scene, committedScene, 'committed scene stays active on ok:false');
  assert.equal(ctx.viewer.scene.getObjectByName('committedVfx'), committedVfxRoot);
  assert.equal(ctx.viewer.getState().ready, true, 'ready stays true after ok:false refresh');
  assert.equal(
    ctx.viewer.viewport.canDrawNow(),
    true,
    'viewport.canDrawNow() stays true after ok:false refresh',
  );
  const framesBeforeDiagRender = ctx.viewer.getState().renderedFrames;
  ctx.viewer.renderIfLive();
  assert.equal(
    ctx.viewer.getState().renderedFrames,
    framesBeforeDiagRender + 1,
    'preserved scene renders live after ok:false refresh',
  );
  assertInspect(ctx, committedRef, 'committed inspect refs survive ok:false refresh');
  const ticksBeforeDiag = counts.vfxTicks;
  ctx.viewer.playback.update(0.5);
  assert.equal(counts.vfxTicks, ticksBeforeDiag + 1, 'committed scene still ticks after ok:false');

  // 4. Subsequent valid update swaps cleanly and disposes the previous committed scene.
  await refresh();
  assert.equal(counts.vfxDisposed, 1, 'previous committed scene disposed on valid swap');
  assert.deepEqual(committedShadows, { map: 1, mapPass: 1 }, 'previous shadows disposed on swap');
  assert.equal(counts.nextDisposed, 0, 'new committed scene active');
  assert.notEqual(ctx.viewer.scene, committedScene, 'active scene swapped to new generation');
  assert.equal(ctx.viewer.scene.getObjectByName('nextStruct'), nextStructRoot);
  assert.equal(ctx.viewer.scene.getObjectByName('committedVfx'), undefined);
  assert.equal(ctx.viewer.getState().ready, true, 'swapped scene is ready');
  assert.equal(ctx.viewer.viewport.canDrawNow(), true, 'swapped viewport can draw');
  assert.equal(
    ctx.viewer.getState().renderedFrames,
    1,
    'clearContent reset renderedFrames on swap',
  );
  assertInspect(ctx, nextStructRef, 'inspect refs updated on successful swap');

  disposeDevViewer(ctx);
  assert.equal(counts.nextDisposed, 1, 'new committed scene disposed on viewer teardown');
  assert.equal(ctx.viewer.getState().ready, false, 'ready cleared on teardown');
  assert.equal(ctx.viewer.getState().renderedFrames, 0, 'renderedFrames cleared on teardown');
  assert.equal(ctx.viewer.viewport.canDrawNow(), false, 'viewport stops drawing on teardown');
  assert.deepEqual(ctx.activeRefs, [], 'inspect refs cleared on viewer teardown');
  assert.equal(ctx.dom.inspectEl.textContent, 'Click a part, room, or anchor to inspect.');
};

const testExplicitSpriteSamplingAndHardCut = async (): Promise<void> => {
  const ctx = createStubViewerContext();
  await applyState(
    ctx,
    baseState({ revision: 1, kind: 'sprite', png: 'AA==', spriteFilter: 'linear' }),
  );
  const linearImg = ctx.dom.preview2d.children[0] as unknown as { style: Record<string, string> };
  assert.equal(linearImg.style.imageRendering, 'auto', 'linear sprite must not force pixelated');

  await applyState(ctx, baseState({ revision: 2, kind: 'world', png: 'AA==' }));
  const worldImg = ctx.dom.preview2d.children[0] as unknown as { style: Record<string, string> };
  assert.equal(worldImg.style.imageRendering, 'auto', 'world PNG must not force pixelated');

  await applyState(
    ctx,
    baseState({ revision: 3, kind: 'sprite', png: 'AA==', spriteFilter: 'nearest' }),
  );
  const nearestImg = ctx.dom.preview2d.children[0] as unknown as { style: Record<string, string> };
  assert.equal(
    nearestImg.style.imageRendering,
    'pixelated',
    'explicit nearest sprite uses pixelated',
  );
  disposeDevViewer(ctx);

  for (const deleted of [
    'packages/render-core/src/devViewer/orbit.ts',
    'packages/render-core/src/devViewer/playback.ts',
    'packages/render-core/src/devViewer/scene.ts',
    'scripts/landing/viewer/controls.js',
    'scripts/landing/viewer/motion.js',
    'scripts/landing/viewer/viewportHost.js',
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, deleted)), false, `${deleted} must be deleted`);
  }
};

const run = async (): Promise<void> => {
  await withStubDocument(async () => {
    await testShadowMapDisposal();
    await testBoxHelperDisposal();
    await testAsyncLoadGenerationGuards();
    await testCommittedScenePreservedOnSupersedingEmptyRefresh();
    await testExplicitSpriteSamplingAndHardCut();
  });
  console.log('devViewer GPU disposal, async load guard & hard-cut tests passed');
};

void run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
