import assert from 'node:assert/strict';
import path from 'node:path';
import * as THREE from 'three';
import {
  compileModelGlbBytes,
  validateModelBuildPreview,
  type DeclaredPreviewSpec,
  type ProjectDocument,
} from '@ashfox/engine-core';
import { createDevViewerRefresher } from '../../../../packages/render-core/src/devViewer/state';
import type {
  DevViewerState,
  ViewerContext,
  ViewerDom,
} from '../../../../packages/render-core/src/devViewer/contract';
import type {
  GlbModelHandle,
  ModelGlbMetaOptions,
} from '../../../../packages/render-core/src/glbModel';
import { buildDevView } from '../../src/dev/viewerState';
import { extractModelGlbMeta, renderMedia } from '../../src/observe/operations';
import { prepare, readObservationFileSnapshot } from '../../src/observe/prepare';

const root = path.resolve(__dirname, '../../../..');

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
    selected: 'showcase/sellsword_footman',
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
        return {
          root: new THREE.Group(),
          selectable: [],
          objectsByAshfoxId: new Map(),
          applyAnimationPose: () => {},
          dispose: () => {},
        } as unknown as GlbModelHandle;
      },
      buildStructure: async () => {
        throw new Error('unexpected structure load');
      },
      loadVfx: async () => {
        throw new Error('unexpected vfx load');
      },
    },
  });
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { createElement: () => makeStubEl() };
  try {
    await refresh();
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
  return { doc: capturedDoc, meta: capturedMeta };
};

const verifyDevViewerSockets = async (
  modelFile: string,
  snapshot: ReturnType<typeof readObservationFileSnapshot>,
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

const main = async (): Promise<void> => {
  const modelFile = path.join(root, 'showcase/assets/models/sellsword_footman.ashfox');
  const snapshot = readObservationFileSnapshot(modelFile);
  const prepared = prepare(snapshot);
  await verifyDevViewerSockets(modelFile, snapshot, prepared);
  await verifyCliBuildPreviewRejection(prepared);
  console.log('dev viewer glbMeta forwarding and CLI build preview SSOT tests ok');
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
