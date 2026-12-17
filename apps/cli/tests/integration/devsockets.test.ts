import assert from 'node:assert/strict';
import * as path from 'node:path';
import { buildSync } from 'esbuild';
import {
  compileModelGlbBytes,
  validateModelBuildPreview,
  type DeclaredPreviewSpec,
  type ProjectDocument,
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
const readGlbJson = (bytes: Uint8Array): { nodes?: readonly { name?: string }[] } => {
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + len))) as {
    nodes?: readonly { name?: string }[];
  };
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

// 1. Pure data: CLI build preview rejection rejects before launching Chrome.
const verifyCliBuildPreviewRejection = async (
  prepared: ReturnType<typeof prepare>,
): Promise<void> => {
  const neverChrome = {
    render: async () => {
      throw new Error('Chrome must not run for invalid build preview options');
    },
  } as unknown as Parameters<typeof renderMedia>[2];
  const controller = new AbortController();
  for (const spec of [
    { name: 'bad_still', mode: 'build' },
    { name: 'bad_width', kind: 'gif', mode: 'build', width: 800 },
    { name: 'bad_fps', kind: 'gif', mode: 'build', fps: 20 },
    { name: 'bad_camera', kind: 'gif', mode: 'build', camera: 'back' },
  ] as readonly DeclaredPreviewSpec[]) {
    const expected = validateModelBuildPreview(spec);
    assert.ok(expected);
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

// 2. Real Chrome DOM + WebGL2: model glbMeta forwarding & real <audio> preview lifecycle.
const verifySocketsAndSoundInBrowser = async (
  devView: ReturnType<typeof buildDevView>,
  document: ProjectDocument,
): Promise<void> => {
  const res = await runBrowserModule<{ readonly ok: boolean }, unknown>(
    `
    import * as THREE from 'three';
    import { createAssetViewer } from './packages/render-core/src/viewer/assetViewer';
    import { createDevViewerRefresher, disposeDevViewer } from './packages/render-core/src/devViewer/state';
    import type { DevViewerState, SceneMountLoaders, ViewerContext, ViewerDom } from './packages/render-core/src/devViewer/contract';
    import type { ModelGlbMetaOptions } from './packages/render-core/src/glbModel';
    const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
    const makeCtx = (): { ctx: ViewerContext; container: HTMLDivElement } => {
      const container = document.createElement('div');
      const viewport = document.createElement('div');
      viewport.style.cssText = 'width:320px;height:320px;';
      const dom: ViewerDom = {
        viewport, preview2d: document.createElement('div'), titleEl: document.createElement('div'),
        auditEl: document.createElement('div'), inspectEl: document.createElement('div'),
        copyBtn: document.createElement('button'), diagEl: document.createElement('div'),
        entrySelect: document.createElement('select'), playback: document.createElement('div'),
      };
      container.append(...Object.values(dom)); document.body.append(container);
      return { ctx: { dom, viewer: createAssetViewer(viewport, { enableDblClickReset: false }), activeRefs: [], selectable: [], highlight: null }, container };
    };
    const makeModel = (look: any) => {
      const root = new THREE.Group();
      return { root, look, gltfRoot: root, selectable: [], objectsByAshfoxId: new Map(), clips: [], poseAt: () => {}, dispose: () => {} };
    };
    export async function run(payload: { devView: DevViewerState; soundState: DevViewerState; doc: any; look: any }) {
      {
        const { ctx, container } = makeCtx();
        let capturedMeta: ModelGlbMetaOptions | undefined;
        try {
          await createDevViewerRefresher(ctx, {
            fetchState: async () => payload.devView, resolveEntryIntent: () => null, selectEntry: async () => false, syncEntryParam: () => {},
            loaders: {
              loadModel: async (_d, opts) => { capturedMeta = opts?.glbMeta; return makeModel(payload.look); },
              buildStructure: async () => { throw new Error('unexpected'); },
              loadVfx: async () => { throw new Error('unexpected'); },
            },
          })();
          eq(JSON.stringify(capturedMeta), JSON.stringify(payload.devView.glbMeta), 'glbMeta forwarded');
          disposeDevViewer(ctx);
        } finally { container.remove(); }
      }
      {
        const { ctx, container } = makeCtx();
        let rejectModel = true;
        const loaders: SceneMountLoaders = {
          loadModel: async () => { if (rejectModel) throw new Error('model load failed'); return makeModel(payload.look); },
          buildStructure: async () => { throw new Error('unexpected'); },
          loadVfx: async () => { throw new Error('unexpected'); },
        };
        const apply = (state: DevViewerState) =>
          createDevViewerRefresher(ctx, { fetchState: async () => state, resolveEntryIntent: () => null, selectEntry: async () => false, syncEntryParam: () => {}, loaders })();
        try {
          await apply(payload.soundState);
          const a1 = [...ctx.dom.preview2d.querySelectorAll('audio')];
          eq(a1.length, 2, 'two audio elements');
          eq(a1.map((a) => a.getAttribute('src')).join(','), 'data:audio/wav;base64,AA==,data:audio/wav;base64,AQ==', 'audio srcs');
          eq(ctx.dom.preview2d.style.display, 'flex', 'visible');
          const modelState: DevViewerState = { ...payload.soundState, revision: 2, kind: 'model', entry: 'demo/model', selected: 'demo/model', sounds: undefined, document: payload.doc };
          let rejected = false;
          try { await apply(modelState); } catch (e) { rejected = /model load failed/.test(String(e)); }
          eq(rejected, true, 'rejects');
          eq(a1.every((a) => a.hasAttribute('src')), true, 'audio survives failed load');
          eq(ctx.dom.preview2d.style.display, 'flex', 'stays visible');
          rejectModel = false;
          await apply(modelState);
          eq(a1.every((a) => !a.hasAttribute('src') && a.paused), true, 'paused & cleared on commit');
          eq(ctx.dom.preview2d.children.length, 0, 'emptied'); eq(ctx.dom.preview2d.style.display, 'none', 'hidden');
          await apply({ ...payload.soundState, revision: 3 });
          const a2 = [...ctx.dom.preview2d.querySelectorAll('audio')];
          eq(a2.length, 2, 'reloaded');
          disposeDevViewer(ctx); disposeDevViewer(ctx);
          eq(a2.every((a) => !a.hasAttribute('src') && a.paused), true, 'released on teardown');
        } finally { container.remove(); }
      }
      return { ok: true };
    }
    `,
    {
      devView: {
        ...devView,
        revision: 1,
        auditDelta: null,
        selected: 'models/bedrock_actor',
        products: [],
      },
      soundState: soundPreviewState,
      doc: document,
      look: presetLook('sunlit_voxel'),
    },
  );
  assert.equal(res.ok, true);
};

// 3. Real Chrome EventSource + real startDevServer SSE updates + real server restart reconnect.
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
          let source!: EventSource;
          const RealES = window.EventSource;
          const sdk = createHotReloadHandle(
            { isDisposed: () => false, manifestUrl: undefined, fetchFn: fetch, onInvalidate: () => {}, handles: new Set() },
            { devServerUrl: url, EventSourceCtor: class extends RealES { constructor(u: string | URL) { super(u); source = this; } }, onAssetUpdated: (ev) => { assetUpdates.push(ev); } },
          );
          let chain = Promise.resolve();
          subscribeDevViewerState(source, async () => {
            chain = chain.then(async () => {
              const d = await (await fetch(url + '/api/state')).json();
              states.push({ revision: d.revision, ok: d.ok });
            });
            await chain;
          });
          globalThis.__waitSse = async (n: number, ms = 8000) => {
            for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
              await chain;
              if (states.length >= n) return { states: [...states], assetUpdates: [...assetUpdates] };
            }
            throw new Error('Timed out waiting for ' + n + ' SSE state fetches (got ' + states.length + ')');
          };
          globalThis.__stopSse = () => { sdk.close(); };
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
        server.setState({ state: makeState(3, false), distFiles });
        assert.deepEqual((await page.evaluate<SseSnap>('globalThis.__waitSse(3)')).states[2], {
          revision: 3,
          ok: false,
        });
        // Real server drop + restart on the same port: browser EventSource reconnects and fetches rev 4.
        await server.close();
        server = await startDevEventsServer(port, {
          state: makeState(4),
          distFiles,
        });
        const s4 = await page.evaluate<SseSnap>('globalThis.__waitSse(4, 10000)');
        assert.deepEqual(s4.states[3], { revision: 4, ok: true });
        assert.deepEqual(s4.assetUpdates, [asset]);
        assert.deepEqual(encodedRevisions, [1, 2, 3, 4]);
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
    `socket hand: Grip { joint = arm_r; capacity = one; frame { at = (0u, -6u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }\njoint root {`,
  );
  const snapshot = sealObservation({ name: modelFile, source });
  const prepared = prepare(snapshot);
  const devView = buildDevView(modelFile, snapshot);
  assert.equal(devView.kind, 'model');
  assert.ok(devView.document && devView.glbMeta && (devView.glbMeta.rigSockets?.length ?? 0) > 0);
  assert.deepEqual(devView.glbMeta, extractModelGlbMeta(prepared));
  const devGlb = await compileModelGlbBytes(devView.document, devView.glbMeta);
  const prodGlb = await compileModelGlbBytes(prepared.document!, extractModelGlbMeta(prepared));
  assert.equal(Buffer.compare(Buffer.from(devGlb), Buffer.from(prodGlb)), 0);
  assert.ok((readGlbJson(devGlb).nodes ?? []).some((n) => n.name?.startsWith('anchor_')));
  await verifyCliBuildPreviewRejection(prepared);
  try {
    await verifySocketsAndSoundInBrowser(devView, prepared.document!);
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
