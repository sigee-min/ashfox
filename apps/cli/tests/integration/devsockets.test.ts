import { stubStudio, observeDevEvents } from './support/devstudio';
import { presetLook } from '../../src/observe/studioLook';
import assert from 'node:assert/strict';
import { BEDROCK_ACTOR_SOURCE } from '../../../../packages/asset-build/tests/integration/support/actor';
import * as THREE from 'three';
import { startDevServer, type DevServerPayload } from '../../src/dev/server';
import {
  compileModelGlbBytes,
  validateModelBuildPreview,
  type DeclaredPreviewSpec,
  type ProjectDocument,
} from '@ashfox/engine-core';
import {
  createDevViewerRefresher,
  disposeDevViewer,
} from '../../../../packages/render-core/src/devViewer/state';
import type {
  DevViewerState,
  ViewerContext,
  ViewerDom,
} from '../../../../packages/render-core/src/devViewer/contract';
import type { SceneMountLoaders } from '../../../../packages/render-core/src/devViewer/scene';
import type {
  GlbModelHandle,
  ModelGlbMetaOptions,
} from '../../../../packages/render-core/src/glbModel';
import { buildDevView } from '../../src/dev/viewerState';
import { extractModelGlbMeta, renderMedia } from '../../src/observe/operations';
import { prepare, sealObservation } from '../../src/observe/prepare';

const makeStubEl = () => {
  const el = {
    textContent: '',
    value: '',
    style: { display: '' },
    clientWidth: 400,
    clientHeight: 400,
    children: [] as unknown[],
    replaceChildren: (...items: unknown[]) => void (el.children = [...items]),
    appendChild: (item: unknown) => (el.children.push(item), item),
    append: (...items: unknown[]) => void el.children.push(...items),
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
    createStudioEnvironment: stubStudio,
    camera,
    orbit: { theta: 0, phi: Math.PI / 2, radius: 10, target: new THREE.Vector3() },
    activeRefs: [],
    selectable: [],
    highlight: null,
    activeScene: new THREE.Scene(),
    disposeActive: () => {},
    environment: null,
    loadToken: 0,
    disposed: false,
    tick: null,
  };
};

const makeStubModel = (): GlbModelHandle => {
  const root = new THREE.Group();
  return {
    root,
    look: presetLook('sunlit_voxel'),
    gltfRoot: root,
    selectable: [],
    objectsByAshfoxId: new Map(),
    clips: [],
    poseAt: () => {},
    dispose: () => {},
  };
};

const unexpectedSceneLoad = async (): Promise<never> => {
  throw new Error('unexpected scene load');
};

const makeStubAudio = () => {
  const events: string[] = [];
  const element = {
    ...makeStubEl(),
    src: '',
    pause: () => void events.push('pause'),
    removeAttribute: (name: string) => {
      assert.equal(name, 'src');
      events.push('remove src');
      element.src = '';
    },
    load: () => {
      assert.equal(element.src, '');
      events.push('load');
    },
  };
  return { element, events };
};

const withStubDocument = async (
  createElement: (tag: string) => object,
  run: () => Promise<void>,
): Promise<void> => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } });
  try {
    await run();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  }
};

const readGlbJson = (bytes: Uint8Array): { nodes?: readonly { name?: string }[] } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLen = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen))) as {
    nodes?: readonly { name?: string }[];
  };
};

const mountDevModelMeta = async (
  devView: ReturnType<typeof buildDevView>,
): Promise<{
  readonly doc: ProjectDocument | undefined;
  readonly meta: ModelGlbMetaOptions | undefined;
}> => {
  const ctx = createStubContext();
  let capturedMeta: ModelGlbMetaOptions | undefined;
  let capturedDoc: ProjectDocument | undefined;
  const state: DevViewerState = {
    ...devView,
    revision: 1,
    auditDelta: null,
    selected: 'models/bedrock_actor',
    products: [],
  };
  const refresh = createDevViewerRefresher(ctx, {
    fetchState: async () => state,
    resolveEntryIntent: () => null,
    selectEntry: async () => false,
    syncEntryParam: () => {},
    loaders: {
      loadModel: async (doc, opts) => {
        capturedDoc = doc;
        capturedMeta = opts?.glbMeta;
        return makeStubModel();
      },
      buildStructure: unexpectedSceneLoad,
      loadVfx: unexpectedSceneLoad,
    },
  });
  await withStubDocument(makeStubEl, refresh);
  return { doc: capturedDoc, meta: capturedMeta };
};

const verifyDevViewerSockets = async (
  modelFile: string,
  snapshot: ReturnType<typeof sealObservation>,
  prepared: ReturnType<typeof prepare>,
): Promise<void> => {
  const devView = buildDevView(modelFile, snapshot);
  assert.equal(devView.kind, 'model');
  assert.ok(devView.document, 'devView must include compiled model document');
  assert.ok(devView.glbMeta, 'devView must forward compiled glbMeta');
  assert.deepEqual(devView.glbMeta, extractModelGlbMeta(prepared));
  assert.ok((devView.glbMeta.rigSockets?.length ?? 0) > 0, 'model must carry compiled rigSockets');

  const mounted = await mountDevModelMeta(devView);
  assert.equal(mounted.doc, devView.document);
  assert.deepEqual(mounted.meta, devView.glbMeta);

  const devGlb = await compileModelGlbBytes(devView.document, devView.glbMeta);
  const prodGlb = await compileModelGlbBytes(prepared.document!, extractModelGlbMeta(prepared));
  assert.equal(Buffer.compare(Buffer.from(devGlb), Buffer.from(prodGlb)), 0);
  const anchorNames = (readGlbJson(devGlb).nodes ?? [])
    .map((n) => n.name)
    .filter((n): n is string => Boolean(n?.startsWith('anchor_')));
  assert.ok(anchorNames.length > 0, 'compiled dev GLB must emit anchor_* nodes from rigSockets');
};

const soundPreviewState: DevViewerState = {
  revision: 1,
  ok: true,
  kind: 'sound',
  entry: 'demo/sound',
  selected: 'demo/sound',
  products: [],
  auditScore: null,
  auditDelta: null,
  diagnostics: [],
  inspectRefs: [],
  sounds: [
    { label: 'first', wav: 'AA==', wave: [0.5] },
    { label: 'second', wav: 'AQ==', wave: [1] },
  ],
};

const assertActiveAudio = (
  overlay: HTMLElement,
  variants: readonly ReturnType<typeof makeStubAudio>[],
): void => {
  assert.deepEqual(
    variants.map(({ events }) => events),
    [[], []],
  );
  assert.deepEqual(
    variants.map(({ element }) => element.src),
    ['data:audio/wav;base64,AA==', 'data:audio/wav;base64,AQ=='],
  );
  assert.equal(overlay.children[0]?.children.length, 6);
  assert.equal(overlay.style.display, 'flex');
};

const assertReleasedAudio = (
  overlay: HTMLElement,
  variants: readonly ReturnType<typeof makeStubAudio>[],
): void => {
  assert.equal(variants.length, 2);
  for (const { element, events } of variants) {
    assert.equal(element.src, '');
    assert.deepEqual(events, ['pause', 'remove src', 'load']);
  }
  assert.equal(overlay.children.length, 0);
  assert.equal(overlay.style.display, 'none');
};

const verifyDevSoundPlaybackLifecycle = async (document: ProjectDocument): Promise<void> => {
  const ctx = createStubContext();
  const overlay = ctx.dom.preview2d;
  const audio: ReturnType<typeof makeStubAudio>[] = [];
  const createElement = (tag: string): object => {
    if (tag !== 'audio') return { ...makeStubEl(), getContext: () => null };
    const variant = makeStubAudio();
    audio.push(variant);
    return variant.element;
  };
  let rejectModel = true;
  const loaders: SceneMountLoaders = {
    loadModel: async () => {
      if (rejectModel) throw new Error('model load failed');
      return makeStubModel();
    },
    buildStructure: unexpectedSceneLoad,
    loadVfx: unexpectedSceneLoad,
  };
  const apply = (state: DevViewerState): Promise<void> =>
    createDevViewerRefresher(ctx, {
      fetchState: async () => state,
      resolveEntryIntent: () => null,
      selectEntry: async () => false,
      syncEntryParam: () => {},
      loaders,
    })();
  await withStubDocument(createElement, async () => {
    await apply(soundPreviewState);
    const model: DevViewerState = {
      ...soundPreviewState,
      revision: 2,
      kind: 'model',
      entry: 'demo/model',
      selected: 'demo/model',
      sounds: undefined,
      document,
    };
    await assert.rejects(apply(model), /model load failed/);
    assertActiveAudio(overlay, audio);

    rejectModel = false;
    await apply(model);
    assertReleasedAudio(overlay, audio);

    await apply({ ...soundPreviewState, revision: 3 });
    disposeDevViewer(ctx);
    disposeDevViewer(ctx);
    assertReleasedAudio(overlay, audio.slice(2));
    assertReleasedAudio(overlay, audio.slice(0, 2));
  });
};

const verifyCliBuildPreviewRejection = async (
  prepared: ReturnType<typeof prepare>,
): Promise<void> => {
  const neverChrome = {
    render: async () => {
      throw new Error('Chrome must not run for invalid build preview options');
    },
  } as unknown as Parameters<typeof renderMedia>[2];
  const controller = new AbortController();
  const badSpecs: readonly DeclaredPreviewSpec[] = [
    { name: 'bad_still', mode: 'build' },
    { name: 'bad_width', kind: 'gif', mode: 'build', width: 800 },
    { name: 'bad_fps', kind: 'gif', mode: 'build', fps: 20 },
    { name: 'bad_camera', kind: 'gif', mode: 'build', camera: 'back' },
  ];
  for (const spec of badSpecs) {
    const expected = validateModelBuildPreview(spec);
    assert.ok(expected, 'SSOT must produce an error for invalid build view');
    const patched = {
      ...prepared,
      declarations: { ...prepared.declarations, previews: [spec] },
    };
    await assert.rejects(
      () => renderMedia(patched, spec.name, neverChrome, controller.signal),
      (err: unknown) => err instanceof Error && err.message === expected,
    );
  }
};

const startDevEventsServer = (initial: DevServerPayload) => {
  const bundle = Object.getOwnPropertyDescriptor(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE');
  Object.defineProperty(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE', { configurable: true, value: '' });
  return startDevServer(0, initial).finally(() => {
    if (bundle) Object.defineProperty(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE', bundle);
    else Reflect.deleteProperty(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE');
  });
};

const verifyDevViewerEvents = async (): Promise<void> => {
  const encodedRevisions: number[] = [];
  const makeState = (revision: number, ok = true): DevViewerState => {
    const state = { ...soundPreviewState, revision, ok };
    return Object.assign(
      { ...state },
      {
        toJSON: () => {
          encodedRevisions.push(revision);
          return state;
        },
      },
    );
  };
  const distFiles = new Map<string, Uint8Array>();
  const asset = {
    type: 'asset_updated',
    assetId: 'sound',
    kind: 'sound',
    url: '/dist/sound.wav',
    hash: 'sound-v2',
    timestamp: 2,
  } as const;
  const server = await startDevEventsServer({ state: makeState(1), distFiles });
  const { sdk, assetUpdates, fetchState, stateRequests, dispatch, deliver, connect } =
    observeDevEvents(server.url);
  const stream = connect();
  const reconnect = connect();
  try {
    await deliver(stream, { kind: 'ready', revision: 1 });
    await sdk.refresh();
    assert.equal(stateRequests.length, 1);
    assert.equal((await stateRequests[0]!).revision, 1);
    server.setState({ state: makeState(2), distFiles, assetUpdate: asset });
    await deliver(stream, { kind: 'update', revision: 2 });
    await deliver(stream, asset);
    assert.equal(stateRequests.length, 2);
    assert.equal((await stateRequests[1]!).revision, 2);
    assert.deepEqual(assetUpdates, [asset]);
    server.setState({ state: makeState(3, false), distFiles });
    await deliver(stream, { kind: 'update', revision: 3 });
    dispatch('{');
    assert.equal(stateRequests.length, 3);
    assert.equal((await stateRequests[2]!).ok, false);
    await stream.return(undefined);
    server.setState({ state: makeState(4), distFiles });
    await deliver(reconnect, { kind: 'ready', revision: 4 });
    await sdk.refresh();
    assert.equal(stateRequests.length, 4);
    assert.equal((await stateRequests[3]!).revision, 4);
    assert.deepEqual(assetUpdates, [asset]);
    assert.equal((await fetchState()).revision, 4);
    assert.deepEqual(encodedRevisions, [1, 2, 3, 4]);
  } finally {
    sdk.close();
    await Promise.all([stream.return(undefined), reconnect.return(undefined)]);
    await server.close();
  }
};

const main = async (): Promise<void> => {
  const modelFile = 'bedrock_actor.ashfox';
  const source = BEDROCK_ACTOR_SOURCE.replace(
    'resource ActorRig : rig_contract {',
    'resource Grip : socket_contract {} resource ActorRig : rig_contract {',
  ).replace(
    'joint root {',
    `socket hand: Grip {
      joint = arm_r; capacity = one;
      frame { at = (0u, -6u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    }
    joint root {`,
  );
  const snapshot = sealObservation({ name: modelFile, source });
  const prepared = prepare(snapshot);
  await verifyDevViewerSockets(modelFile, snapshot, prepared);
  assert.ok(prepared.document);
  await verifyDevSoundPlaybackLifecycle(prepared.document);
  await verifyCliBuildPreviewRejection(prepared);
  await verifyDevViewerEvents();
  console.log('dev viewer glbMeta, sound lifecycle, CLI build preview, and SSE tests passed');
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
