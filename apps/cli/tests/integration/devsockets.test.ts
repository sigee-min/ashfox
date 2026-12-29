import { presetLook } from '../../../../packages/engine-core/tests/support/look';
import assert from 'node:assert/strict';
import {
  compileModelGlbBytes,
  validateModelBuildPreview,
  type DeclaredPreviewSpec,
} from '@ashfox/engine-core';
import { BEDROCK_ACTOR_SOURCE } from '../../../../packages/asset-build/tests/integration/support/actor';
import {
  closeSharedChrome,
  runBrowserModule,
} from '../../../../packages/engine-core/tests/support/chromeHarness';
import type { DevViewerState } from '../../../../packages/render-core/src/devViewer/contract';
import { buildDevView } from '../../src/dev/viewerState';
import { extractModelGlbMeta, renderMedia } from '../../src/observe/operations';
import { prepare, sealObservation } from '../../src/observe/prepare';

const readGlbJson = (bytes: Uint8Array): { nodes?: readonly { name?: string }[] } =>
  JSON.parse(
    new TextDecoder().decode(
      bytes.subarray(
        20,
        20 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true),
      ),
    ),
  );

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

// Real Chrome DOM + WebGL2: model glbMeta forwarding and <audio> cleanup.
const BROWSER_MODULE = `
  import * as THREE from 'three';
  import { createAssetViewer } from './packages/render-core/src/viewer/assetViewer';
  import { createDevViewerRefresher, disposeDevViewer } from './packages/render-core/src/devViewer/state';
  import type { DevViewerState, SceneMountLoaders, ViewerContext, ViewerDom } from './packages/render-core/src/devViewer/contract';
  import type { GlbModelHandle, ModelGlbMetaOptions } from './packages/render-core/src/glbModel';
  const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': got ' + String(a) + ' expected ' + String(b)); };
  const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
  const mkModel = (root: THREE.Group, look: any): GlbModelHandle => ({ root, look, gltfRoot: root, selectable: [], objectsByAshfoxId: new Map(), clips: [], poseAt: () => {}, dispose: () => {} });
  export async function run(payload: { devView: DevViewerState; soundState: DevViewerState; doc: any; look: any }) {
    const container = document.createElement('div'), viewport = document.createElement('div');
    viewport.style.cssText = 'position:fixed;left:0;top:0;width:128px;height:128px;';
    const dom: ViewerDom = { viewport, preview2d: document.createElement('div'), titleEl: document.createElement('div'), auditEl: document.createElement('div'), inspectEl: document.createElement('div'), copyBtn: document.createElement('button'), diagEl: document.createElement('div'), entrySelect: document.createElement('select'), playback: document.createElement('div') };
    container.append(...Object.values(dom)); document.body.append(container);
    const ctx: ViewerContext = { dom, viewer: createAssetViewer(viewport, { enableDblClickReset: false }), activeRefs: [], selectable: [], highlight: null };
    try {
      let capturedMeta: ModelGlbMetaOptions | undefined;
      const loaders: SceneMountLoaders = {
        loadModel: async (_d, opts) => { capturedMeta = opts?.glbMeta; return mkModel(new THREE.Group(), payload.look); },
        buildStructure: async () => { throw new Error('unexpected'); },
        loadVfx: async () => { throw new Error('unexpected'); },
      };
      const apply = (s: DevViewerState) => createDevViewerRefresher(ctx, { fetchState: async () => s, resolveEntryIntent: () => null, selectEntry: async () => false, syncEntryParam: () => {}, loaders })();
      await apply(payload.devView);
      eq(JSON.stringify(capturedMeta), JSON.stringify(payload.devView.glbMeta), 'glbMeta forwarded');
      await apply(payload.soundState);
      const audios = [...ctx.dom.preview2d.querySelectorAll('audio')];
      eq(audios.length, 2, 'two audio elements');
      await apply({ ...payload.soundState, revision: 2, kind: 'model', sounds: undefined, document: payload.doc });
      ok(audios.every((a) => !a.hasAttribute('src') && a.paused) && ctx.dom.preview2d.children.length === 0, 'audio cleared');
      disposeDevViewer(ctx);
    } finally { container.remove(); }
    return { ok: true };
  }
`;

(async () => {
  const modelFile = 'bedrock_actor.ashfox';
  const source = BEDROCK_ACTOR_SOURCE.replace(
    'resource ActorRig : rig_contract {',
    'resource Grip : socket_contract {} resource ActorRig : rig_contract {',
  ).replace(
    'joint root {',
    'socket hand: Grip { joint = arm_r; capacity = one; frame { at = (0u, -6u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }\njoint root {',
  );
  const snapshot = sealObservation({ name: modelFile, source, libraries: [{ name: 'std' }] });
  const prepared = prepare(snapshot);
  const devView = await buildDevView(modelFile, snapshot, new AbortController().signal);
  assert.ok(
    devView.kind === 'model' &&
      devView.document &&
      devView.glbMeta &&
      (devView.glbMeta.rigSockets?.length ?? 0) > 0,
  );
  assert.deepEqual(devView.glbMeta, extractModelGlbMeta(prepared));
  const devGlb = await compileModelGlbBytes(devView.document, devView.glbMeta);
  const prodGlb = await compileModelGlbBytes(prepared.document!, extractModelGlbMeta(prepared));
  assert.equal(Buffer.compare(Buffer.from(devGlb), Buffer.from(prodGlb)), 0);
  assert.ok((readGlbJson(devGlb).nodes ?? []).some((n) => n.name?.startsWith('anchor_')));

  const neverChrome = {
    render: async () => {
      throw new Error('Chrome must not run');
    },
  } as unknown as Parameters<typeof renderMedia>[2];
  for (const spec of [
    { name: 'bad_still', mode: 'build' },
    { name: 'bad_width', kind: 'gif', mode: 'build', width: 800 },
  ] as readonly DeclaredPreviewSpec[]) {
    const expected = validateModelBuildPreview(spec);
    assert.ok(expected);
    await assert.rejects(
      () =>
        renderMedia(
          { ...prepared, declarations: { ...prepared.declarations, previews: [spec] } },
          spec.name,
          neverChrome,
          new AbortController().signal,
        ),
      (e: unknown) => e instanceof Error && e.message === expected,
    );
  }
  try {
    const res = await runBrowserModule<{ readonly ok: boolean }, unknown>(BROWSER_MODULE, {
      devView: {
        ...devView,
        revision: 1,
        auditDelta: null,
        selected: 'models/bedrock_actor',
        products: [],
      },
      soundState: soundPreviewState,
      doc: prepared.document!,
      look: presetLook('sunlit_voxel'),
    });
    assert.equal(res.ok, true);
  } finally {
    await closeSharedChrome();
  }
  console.log('devsockets: glbMeta & real Chrome <audio> lifecycle verified');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
