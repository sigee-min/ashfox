import assert from 'node:assert/strict';
import * as path from 'node:path';
import { buildSync } from 'esbuild';
import {
  compileModelGlbBytes,
  validateModelBuildPreview,
  type DeclaredPreviewSpec,
} from '@ashfox/engine-core';
import { BEDROCK_ACTOR_SOURCE } from '../../../../packages/asset-build/tests/integration/support/actor';
import {
  closeSharedChrome,
  getSharedChrome,
  runBrowserModule,
} from '../../../../packages/engine-core/tests/support/chromeHarness';
import type { DevViewerState } from '../../../../packages/render-core/src/devViewer/contract';
import { startDevServer, type DevServerPayload } from '../../src/dev/server';
import { buildDevView } from '../../src/dev/viewerState';
import { extractModelGlbMeta, renderMedia } from '../../src/observe/operations';
import { prepare, sealObservation } from '../../src/observe/prepare';
import { presetLook } from '../../src/observe/studioLook';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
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

// 1. Real Chrome DOM + WebGL2: model glbMeta, <audio> lifecycle, disposal & async stale-load guards.
const BROWSER_MODULE = `
  import * as THREE from 'three';
  import type { ProjectDocument } from '@ashfox/engine-core';
  import { createAssetViewer } from './packages/render-core/src/viewer/assetViewer';
  import { createDevViewerRefresher, disposeDevViewer } from './packages/render-core/src/devViewer/state';
  import type { DevViewerState, SceneMountLoaders, ViewerContext, ViewerDom } from './packages/render-core/src/devViewer/contract';
  import type { GlbModelHandle, ModelGlbMetaOptions } from './packages/render-core/src/glbModel';
  import type { VfxGlbHandle, VfxObservationPayload } from './packages/render-core/src/glbVfx';
  const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
  const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
  const defer = <T>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };
  const makeCtx = (): { ctx: ViewerContext; container: HTMLDivElement } => {
    const container = document.createElement('div'), viewport = document.createElement('div');
    viewport.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:400px;';
    const dom: ViewerDom = { viewport, preview2d: document.createElement('div'), titleEl: document.createElement('div'), auditEl: document.createElement('div'), inspectEl: document.createElement('div'), copyBtn: document.createElement('button'), diagEl: document.createElement('div'), entrySelect: document.createElement('select'), playback: document.createElement('div') };
    container.append(...Object.values(dom)); document.body.append(container);
    const viewer = createAssetViewer(viewport, { enableDblClickReset: false });
    return { ctx: { dom, viewer, activeRefs: [], selectable: [], highlight: null }, container };
  };
  const baseState = (o: Partial<DevViewerState> = {}): DevViewerState => ({ revision: 1, ok: true, kind: 'sprite', entry: 'demo/asset', selected: 'demo/asset', products: [], auditScore: 95, auditDelta: null, diagnostics: [], inspectRefs: [], ...o });
  const STUB_DOC = { animations: {} } as unknown as ProjectDocument;
  const grp = (name: string) => Object.assign(new THREE.Group(), { name });
  const mkModel = (root: THREE.Group, look: any, dispose: () => void = () => {}): GlbModelHandle => ({ root, look, gltfRoot: root, selectable: [], objectsByAshfoxId: new Map(), clips: [], poseAt: () => {}, dispose });
  const mkVfx = (root: THREE.Group, poseAt: () => void, dispose: () => void): VfxGlbHandle => ({ root, clips: [], poseAt, dispose });
  const applyState = (ctx: ViewerContext, state: DevViewerState, loaders?: SceneMountLoaders) =>
    createDevViewerRefresher(ctx, { fetchState: async () => state, resolveEntryIntent: () => null, selectEntry: async () => false, syncEntryParam: () => {}, loaders })();
  export async function run(payload: { devView: DevViewerState; soundState: DevViewerState; doc: any; look: any; moonlit: any }) {
    const STUB_VFX = { look: payload.moonlit, glb: '', durationSeconds: 1, loop: 'loop' } as unknown as VfxObservationPayload;
    const { ctx, container } = makeCtx();
    try {
      let capturedMeta: ModelGlbMetaOptions | undefined;
      let rejectModel = false;
      const loaders: SceneMountLoaders = {
        loadModel: async (_d, opts) => { if (rejectModel) throw new Error('model load failed'); capturedMeta = opts?.glbMeta; return mkModel(new THREE.Group(), payload.look); },
        buildStructure: async () => { throw new Error('unexpected'); },
        loadVfx: async () => mkVfx(grp('vfx'), () => {}, () => {}),
      };
      await applyState(ctx, payload.devView, loaders);
      eq(JSON.stringify(capturedMeta), JSON.stringify(payload.devView.glbMeta), 'glbMeta forwarded');
      await applyState(ctx, payload.soundState, loaders);
      const a1 = [...ctx.dom.preview2d.querySelectorAll('audio')];
      eq(a1.length, 2, 'two audio elements');
      rejectModel = true;
      let rejected = false;
      try { await applyState(ctx, { ...payload.soundState, revision: 2, kind: 'model', sounds: undefined, document: payload.doc }, loaders); } catch (e) { rejected = /model load failed/.test(String(e)); }
      ok(rejected && a1.every((a) => a.hasAttribute('src')), 'audio survives failed load');
      rejectModel = false;
      await applyState(ctx, { ...payload.soundState, revision: 3, kind: 'model', sounds: undefined, document: payload.doc }, loaders);
      ok(a1.every((a) => !a.hasAttribute('src') && a.paused) && ctx.dom.preview2d.children.length === 0, 'audio cleared on commit');

      // Stale async model load cannot overwrite newer committed VFX.
      const mDef = defer<GlbModelHandle>(), vDef = defer<VfxGlbHandle>();
      let staleM = 0, activeV = 0;
      const asyncLoaders: SceneMountLoaders = { loadModel: () => mDef.promise, loadVfx: () => vDef.promise, buildStructure: async () => { throw new Error('unexpected'); } };
      const mP = applyState(ctx, baseState({ revision: 4, kind: 'model', document: STUB_DOC }), asyncLoaders);
      await Promise.resolve();
      const vP = applyState(ctx, baseState({ revision: 5, kind: 'vfx', vfx: STUB_VFX }), asyncLoaders);
      vDef.resolve(mkVfx(grp('activeVfx'), () => {}, () => { activeV += 1; })); await vP;
      mDef.resolve(mkModel(grp('staleModel'), payload.look, () => { staleM += 1; })); await mP;
      ok(staleM === 1 && activeV === 0 && !ctx.viewer.scene.getObjectByName('staleModel'), 'stale model disposed');
      disposeDevViewer(ctx);
      eq(activeV, 1, 'active VFX disposed on teardown');
    } finally { container.remove(); }
    return { ok: true };
  }
`;

// 2. Real Chrome EventSource + real startDevServer SSE updates + server restart reconnect.
const startDevEventsServer = (port: number, initial: DevServerPayload) => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE');
  Object.defineProperty(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE', {
    configurable: true,
    value: '',
  });
  return startDevServer(port, initial).finally(() => {
    if (prev) Object.defineProperty(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE', prev);
    else Reflect.deleteProperty(globalThis, 'ASHFOX_DEV_VIEWER_BUNDLE');
  });
};

const verifyRealSseAndReconnect = async (): Promise<void> => {
  const encodedRevisions: number[] = [];
  const makeState = (revision: number, ok = true): DevViewerState => {
    const state = { ...soundPreviewState, revision, ok };
    return Object.assign({ ...state }, { toJSON: () => (encodedRevisions.push(revision), state) });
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
  const sseClientBundle = buildSync({
    stdin: {
      contents: `
        import { createHotReloadHandle } from './packages/library/sdk/three/core/hotReload';
        import { subscribeDevViewerState } from './packages/render-core/src/devViewer/events';
        globalThis.__startSseTest = (url: string) => {
          const states: { revision: number; ok: boolean }[] = [], assetUpdates: unknown[] = [];
          let source!: EventSource; const RealES = window.EventSource;
          const sdk = createHotReloadHandle(
            { isDisposed: () => false, manifestUrl: undefined, fetchFn: fetch, onInvalidate: () => {}, handles: new Set() },
            { devServerUrl: url, EventSourceCtor: class extends RealES { constructor(u: string | URL) { super(u); source = this; } }, onAssetUpdated: (ev) => { assetUpdates.push(ev); } },
          );
          let chain = Promise.resolve();
          subscribeDevViewerState(source, async () => {
            chain = chain.then(async () => { const d = await (await fetch(url + '/api/state')).json(); states.push({ revision: d.revision, ok: d.ok }); });
            await chain;
          });
          globalThis.__waitSse = async (n: number, ms = 8000) => {
            for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
              await chain; if (states.length >= n) return { states: [...states], assetUpdates: [...assetUpdates] };
            }
            throw new Error('Timed out waiting for ' + n + ' SSE fetches');
          };
          globalThis.__stopSse = () => sdk.close();
        };
      `,
      loader: 'ts',
      resolveDir: REPO_ROOT,
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
  }).outputFiles[0]!.text;

  let server = await startDevEventsServer(0, {
    state: makeState(1),
    distFiles,
  });
  const port = server.port;
  type SseSnap = {
    states: { revision: number; ok: boolean }[];
    assetUpdates: unknown[];
  };
  try {
    await getSharedChrome().withPage(async (page) => {
      await page.navigate(server.url);
      await page.evaluate(sseClientBundle);
      await page.evaluate(`globalThis.__startSseTest(${JSON.stringify(server.url)})`);
      try {
        assert.deepEqual((await page.evaluate<SseSnap>('globalThis.__waitSse(1)')).states, [
          { revision: 1, ok: true },
        ]);
        server.setState({ state: makeState(2), distFiles, assetUpdate: asset });
        const s2 = await page.evaluate<SseSnap>('globalThis.__waitSse(2)');
        assert.equal(s2.states[1]!.revision, 2);
        assert.deepEqual(s2.assetUpdates, [asset]);
        await server.close();
        server = await startDevEventsServer(port, {
          state: makeState(3),
          distFiles,
        });
        const s3 = await page.evaluate<SseSnap>('globalThis.__waitSse(3, 10000)');
        assert.deepEqual(s3.states[2], { revision: 3, ok: true });
        assert.deepEqual(encodedRevisions, [1, 2, 3]);
      } finally {
        await page.evaluate('globalThis.__stopSse()').catch(() => {});
      }
    });
  } finally {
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
    'socket hand: Grip { joint = arm_r; capacity = one; frame { at = (0u, -6u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }\njoint root {',
  );
  const snapshot = sealObservation({ name: modelFile, source });
  const prepared = prepare(snapshot);
  const devView = buildDevView(modelFile, snapshot);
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
          {
            ...prepared,
            declarations: { ...prepared.declarations, previews: [spec] },
          },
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
      moonlit: presetLook('moonlit_lantern'),
    });
    assert.equal(res.ok, true);
    await verifyRealSseAndReconnect();
  } finally {
    await closeSharedChrome();
  }
  console.log(
    'devsockets: glbMeta, real Chrome <audio> lifecycle & real EventSource reconnect verified',
  );
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
