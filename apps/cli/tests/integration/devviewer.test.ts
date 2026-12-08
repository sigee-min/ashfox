import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import {
  createDevViewerRefresher,
  disposeDevViewer,
} from '../../../../packages/render-core/src/devViewer/state';
import type {
  DevInspectRef,
  DevViewerState,
  ViewerContext,
  ViewerDom,
} from '../../../../packages/render-core/src/devViewer/contract';
import { pickAtPointer } from '../../../../packages/render-core/src/devViewer/orbit';
import type { SceneMountLoaders } from '../../../../packages/render-core/src/devViewer/scene';
import type { GlbModelHandle } from '../../../../packages/render-core/src/glbModel';
import type {
  StructureObservationPayload,
  StructureSceneHandle,
} from '../../../../packages/render-core/src/glbStruct';
import type {
  VfxGlbHandle,
  VfxObservationPayload,
} from '../../../../packages/render-core/src/glbVfx';
import { addViewportLighting } from '../../../../packages/render-core/src/viewportEnvironment';

const defer = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => void (resolve = r));
  return { promise, resolve };
};

interface StubElement {
  textContent: string;
  value: string;
  style: { display: string };
  clientWidth: number;
  clientHeight: number;
  children: StubElement[];
  replaceChildren: (...items: StubElement[]) => void;
  appendChild: (item: StubElement) => StubElement;
  append: (...items: StubElement[]) => void;
  getBoundingClientRect: () => {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

const makeStubEl = (): StubElement => {
  const el: StubElement = {
    textContent: '',
    value: '',
    style: { display: '' },
    clientWidth: 400,
    clientHeight: 400,
    children: [],
    replaceChildren: (...items) => void (el.children = [...items]),
    appendChild: (item) => (el.children.push(item), item),
    append: (...items) => void el.children.push(...items),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
  };
  return el;
};

const createStubContext = (): ViewerContext => {
  const canvas = makeStubEl();
  const dom = {
    viewport: makeStubEl(),
    preview2d: makeStubEl(),
    titleEl: makeStubEl(),
    auditEl: makeStubEl(),
    inspectEl: makeStubEl(),
    copyBtn: makeStubEl(),
    diagEl: makeStubEl(),
    entrySelect: makeStubEl(),
    playback: makeStubEl(),
  } as unknown as ViewerDom;
  const renderer = {
    domElement: canvas,
    setSize: () => {},
    render: () => {},
  } as unknown as THREE.WebGLRenderer;
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 1000);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  return {
    dom,
    renderer,
    environmentTarget: new THREE.WebGLRenderTarget(2, 2),
    camera,
    orbit: {
      theta: 0,
      phi: Math.PI / 2,
      radius: 10,
      target: new THREE.Vector3(),
    },
    activeRefs: [],
    selectable: [],
    highlight: null,
    activeScene: new THREE.Scene(),
    disposeActive: () => {},
    disposeSceneLighting: () => {},
    loadToken: 0,
    disposed: false,
    tick: null,
  };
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
  const key = scene.getObjectByName('ashfoxStudioKey');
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
  // 1. Replacing studio lights on the same scene disposes previous shadow maps.
  const scene = new THREE.Scene();
  const rig1 = addViewportLighting(scene);
  const direct = attachTrackedShadows(scene);
  const rig2 = addViewportLighting(scene);
  assert.notEqual(rig2.key, rig1.key, 'new studio rig replaces old rig');
  assert.equal(direct.map, 1, 'replaced light shadow.map disposed once');
  assert.equal(direct.mapPass, 1, 'replaced light shadow.mapPass disposed once');
  assert.equal(rig1.key.shadow.map, null, 'replaced light shadow.map cleared');
  assert.equal(rig1.key.shadow.mapPass, null, 'replaced light shadow.mapPass cleared');

  // 2. Repeated revision transitions and viewer teardown leak zero shadow maps.
  const ctx = createStubContext();
  const tracked: { map: number; mapPass: number }[] = [];
  for (let rev = 1; rev <= 3; rev += 1) {
    await applyState(ctx, baseState({ revision: rev, entry: `demo/rev${rev}` }));
    tracked.push(attachTrackedShadows(ctx.activeScene));
  }
  assert.deepEqual(tracked[0], { map: 1, mapPass: 1 }, 'rev 1 shadow maps disposed on rev 2');
  assert.deepEqual(tracked[1], { map: 1, mapPass: 1 }, 'rev 2 shadow maps disposed on rev 3');
  assert.deepEqual(tracked[2], { map: 0, mapPass: 0 }, 'rev 3 shadow maps still active');

  disposeDevViewer(ctx);
  assert.deepEqual(tracked[2], { map: 1, mapPass: 1 }, 'rev 3 shadow maps disposed on teardown');
  disposeDevViewer(ctx);
  assert.deepEqual(tracked[2], { map: 1, mapPass: 1 }, 'teardown disposal is idempotent');
  ctx.environmentTarget.dispose();
};

const testBoxHelperDisposal = async (): Promise<void> => {
  const ctx = createStubContext();
  const meshA = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  meshA.position.set(-1.5, 0, 0);
  meshA.updateMatrixWorld();
  const meshB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  meshB.position.set(1.5, 0, 0);
  meshB.updateMatrixWorld();
  ctx.activeScene.add(meshA, meshB);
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
  ctx.activeScene.add(meshA);
  ctx.selectable = [meshA];
  ctx.camera.position.set(0, 0, 10);
  ctx.camera.lookAt(0, 0, 0);
  ctx.camera.updateMatrixWorld();
  pickAtPointer(ctx, 120, 200);
  const fourth = trackHighlight();
  disposeDevViewer(ctx);
  assert.deepEqual(fourth, { geom: 1, mat: 1 }, 'BoxHelper disposed on viewer teardown');
  assert.equal(ctx.highlight, null, 'highlight cleared on teardown');

  meshA.geometry.dispose();
  (meshA.material as THREE.Material).dispose();
  meshB.geometry.dispose();
  (meshB.material as THREE.Material).dispose();
  ctx.environmentTarget.dispose();
};

const testAsyncLoadGenerationGuards = async (): Promise<void> => {
  // 1. Out-of-order refresh / SSE ready / SSE update fetches keep only the latest token.
  const ctx = createStubContext();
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

  const p1 = refresh(); // initial refresh
  const p2 = refresh(); // SSE ready
  const p3 = refresh(); // SSE update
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
  // Let rev 4 enter `loaders.loadModel` before rev 5 supersedes it.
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
  const activeDisposer = ctx.disposeActive;
  const activeTick = ctx.tick;
  assert.ok(activeTick, 'active VFX installed tick callback');

  modelDef.resolve(makeModelHandle(staleModelRoot, () => void (staleModelDisposed += 1)));
  await modelPromise;

  assert.equal(staleModelDisposed, 1, 'stale model immediately disposed');
  assert.equal(activeVfxDisposed, 0, 'active VFX not disposed by stale model');
  assert.equal(ctx.disposeActive, activeDisposer, 'active disposer not clobbered');
  assert.equal(ctx.tick, activeTick, 'active playback tick not clobbered');
  assert.equal(ctx.activeScene.getObjectByName('staleModel'), undefined, 'stale model not mounted');
  assert.equal(ctx.activeScene.getObjectByName('activeVfx'), activeVfxRoot, 'active VFX remains');
  ctx.tick?.(0.5);
  assert.ok(activeVfxTickCalls >= 2, 'active VFX tick still drives active handle');

  // 3. Stale async structure load resolves after viewer teardown -> immediately disposed.
  let staleStructDisposed = 0;
  const staleStructRoot = namedGroup('staleStruct');
  const structPromise = applyState(
    ctx,
    baseState({ revision: 6, kind: 'structure', structure: STUB_STRUCT }),
    loaders,
  );
  // Let rev 6 enter `loaders.buildStructure` before viewer teardown.
  await Promise.resolve();
  disposeDevViewer(ctx);
  assert.equal(activeVfxDisposed, 1, 'previous active VFX disposed on teardown');

  structDef.resolve(makeStructHandle(staleStructRoot, () => void (staleStructDisposed += 1)));
  await structPromise;
  assert.equal(staleStructDisposed, 1, 'in-flight structure load disposed on teardown resolve');
  assert.equal(ctx.activeScene.getObjectByName('staleStruct'), undefined, 'no post-dispose mount');
  ctx.environmentTarget.dispose();
};

const testCommittedScenePreservedOnSupersedingEmptyRefresh = async (): Promise<void> => {
  const ctx = createStubContext();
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
    null, // Superseding SSE refresh whose `/api/state` returns non-OK.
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
  const committedScene = ctx.activeScene;
  const committedDisposer = ctx.disposeActive;
  const committedTick = ctx.tick;
  const committedShadows = attachTrackedShadows(committedScene);
  assert.equal(ctx.activeScene.getObjectByName('committedVfx'), committedVfxRoot);
  assert.ok(committedTick, 'committed VFX installed tick callback');
  assertInspect(ctx, committedRef, 'committed inspect refs installed');

  // 2. Start a deferred replacement load; committed scene and inspect refs stay active while loading.
  const replacementPromise = refresh();
  await Promise.resolve();
  assert.equal(counts.vfxDisposed, 0, 'committed scene not disposed while replacement loads');
  assert.deepEqual(committedShadows, { map: 0, mapPass: 0 }, 'committed lighting stays active');
  assert.equal(ctx.activeScene, committedScene, 'committed scene remains mounted while loading');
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
  assert.equal(ctx.activeScene, committedScene, 'last committed scene remains active');
  assert.equal(ctx.activeScene.getObjectByName('committedVfx'), committedVfxRoot);
  assert.equal(ctx.activeScene.getObjectByName('staleReplacementModel'), undefined);
  assert.equal(ctx.disposeActive, committedDisposer, 'last committed disposer preserved');
  assert.equal(ctx.tick, committedTick, 'last committed tick preserved');
  assertInspect(ctx, committedRef, 'committed inspect refs survive failed refresh');
  assert.doesNotMatch(ctx.dom.inspectEl.textContent, /stalePart/, 'replacement ref never leaked');
  const ticksBefore = counts.vfxTicks;
  ctx.tick?.(0.5);
  assert.equal(counts.vfxTicks, ticksBefore + 1, 'committed scene still ticks');

  // 4. Subsequent valid update swaps cleanly and disposes the previous committed scene.
  await refresh();
  assert.equal(counts.vfxDisposed, 1, 'previous committed scene disposed on valid swap');
  assert.deepEqual(committedShadows, { map: 1, mapPass: 1 }, 'previous shadows disposed on swap');
  assert.equal(counts.nextDisposed, 0, 'new committed scene active');
  assert.notEqual(ctx.activeScene, committedScene, 'active scene swapped to new generation');
  assert.equal(ctx.activeScene.getObjectByName('nextStruct'), nextStructRoot);
  assert.equal(ctx.activeScene.getObjectByName('committedVfx'), undefined);
  assertInspect(ctx, nextStructRef, 'inspect refs updated on successful swap');

  disposeDevViewer(ctx);
  assert.equal(counts.nextDisposed, 1, 'new committed scene disposed on viewer teardown');
  assert.deepEqual(ctx.activeRefs, [], 'inspect refs cleared on viewer teardown');
  assert.equal(ctx.dom.inspectEl.textContent, 'Click a part, room, or anchor to inspect.');
  ctx.environmentTarget.dispose();
};

const run = async (): Promise<void> => {
  await testShadowMapDisposal();
  await testBoxHelperDisposal();
  await testAsyncLoadGenerationGuards();
  await testCommittedScenePreservedOnSupersedingEmptyRefresh();
  console.log('devViewer GPU disposal & async load guard tests passed');
};

void run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
