import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import {
  createDevViewerRefresher,
  disposeDevViewer,
} from '../../../../packages/render-core/src/devViewer/state';
import type {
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

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

const defer = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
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
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
}

const makeStubEl = (): StubElement => {
  const el: StubElement = {
    textContent: '',
    value: '',
    style: { display: '' },
    clientWidth: 400,
    clientHeight: 400,
    children: [],
    replaceChildren(...items) {
      el.children = [...items];
    },
    appendChild(item) {
      el.children.push(item);
      return item;
    },
    append(...items) {
      el.children.push(...items);
    },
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
    orbit: { theta: 0, phi: Math.PI / 2, radius: 10, target: new THREE.Vector3() },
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
  map.addEventListener('dispose', () => {
    counts.map += 1;
  });
  mapPass.addEventListener('dispose', () => {
    counts.mapPass += 1;
  });
  key.shadow.map = map;
  key.shadow.mapPass = mapPass;
  return counts;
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
    ctx.highlight.geometry.addEventListener('dispose', () => {
      counts.geom += 1;
    });
    const mat = ctx.highlight.material;
    assert.ok(!Array.isArray(mat));
    mat.addEventListener('dispose', () => {
      counts.mat += 1;
    });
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
  const staleModelRoot = new THREE.Group();
  staleModelRoot.name = 'staleModel';
  const activeVfxRoot = new THREE.Group();
  activeVfxRoot.name = 'activeVfx';

  const stubDoc = { animations: {} } as unknown as ProjectDocument;
  const stubVfx = { glb: '', durationSeconds: 1, loop: 'loop' } as unknown as VfxObservationPayload;
  const stubStruct = {} as unknown as StructureObservationPayload;

  const modelPromise = applyState(
    ctx,
    baseState({ revision: 4, kind: 'model', entry: 'demo/model', document: stubDoc }),
    loaders,
  );
  // Let rev 4 enter `loaders.loadModel` before rev 5 supersedes it.
  await Promise.resolve();
  const vfxPromise = applyState(
    ctx,
    baseState({ revision: 5, kind: 'vfx', entry: 'demo/vfx', vfx: stubVfx }),
    loaders,
  );

  vfxDef.resolve({
    root: activeVfxRoot,
    clips: [],
    poseAt: () => {
      activeVfxTickCalls += 1;
    },
    dispose: () => {
      activeVfxDisposed += 1;
    },
  });
  await vfxPromise;
  const activeDisposer = ctx.disposeActive;
  const activeTick = ctx.tick;
  assert.ok(activeTick, 'active VFX installed tick callback');

  modelDef.resolve({
    root: staleModelRoot,
    gltfRoot: staleModelRoot,
    selectable: [],
    objectsByAshfoxId: new Map(),
    clips: [],
    poseAt: () => {},
    dispose: () => {
      staleModelDisposed += 1;
    },
  });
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
  const staleStructRoot = new THREE.Group();
  staleStructRoot.name = 'staleStruct';
  const structPromise = applyState(
    ctx,
    baseState({ revision: 6, kind: 'structure', entry: 'demo/struct', structure: stubStruct }),
    loaders,
  );
  // Let rev 6 enter `loaders.buildStructure` before viewer teardown.
  await Promise.resolve();
  disposeDevViewer(ctx);
  assert.equal(activeVfxDisposed, 1, 'previous active VFX disposed on teardown');

  structDef.resolve({
    root: staleStructRoot,
    bounds: new THREE.Box3(),
    dispose: () => {
      staleStructDisposed += 1;
    },
  });
  await structPromise;
  assert.equal(
    staleStructDisposed,
    1,
    'in-flight structure load disposed on post-teardown resolve',
  );
  assert.equal(ctx.activeScene.getObjectByName('staleStruct'), undefined, 'no post-dispose mount');
  ctx.environmentTarget.dispose();
};

const run = async (): Promise<void> => {
  await testShadowMapDisposal();
  await testBoxHelperDisposal();
  await testAsyncLoadGenerationGuards();
  console.log('devViewer GPU disposal & async load guard tests passed');
};

void run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
