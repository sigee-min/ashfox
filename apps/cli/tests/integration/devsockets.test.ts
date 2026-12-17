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

// 2. Real Chrome DOM + WebGL2: model glbMeta, <audio> lifecycle, disposal, raycast & async guards.
const BROWSER_MODULE = `
    import * as THREE from 'three';
    import type { ProjectDocument } from '@ashfox/engine-core';
    import { createAssetViewer } from './packages/render-core/src/viewer/assetViewer';
    import { createDevViewerRefresher, disposeDevViewer, pickAtPointer } from './packages/render-core/src/devViewer/state';
    import type { DevInspectRef, DevViewerState, SceneMountLoaders, ViewerContext, ViewerDom } from './packages/render-core/src/devViewer/contract';
    import type { GlbModelHandle, ModelGlbMetaOptions } from './packages/render-core/src/glbModel';
    import type { StructureObservationPayload, StructureSceneHandle } from './packages/render-core/src/glbStruct';
    import type { VfxGlbHandle, VfxObservationPayload } from './packages/render-core/src/glbVfx';
    const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
    const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
    const defer = <T>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };
    const makeCtx = (): { ctx: ViewerContext; container: HTMLDivElement } => {
      const container = document.createElement('div');
      const viewport = document.createElement('div');
      viewport.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:400px;';
      const dom: ViewerDom = {
        viewport, preview2d: document.createElement('div'), titleEl: document.createElement('div'),
        auditEl: document.createElement('div'), inspectEl: document.createElement('div'),
        copyBtn: document.createElement('button'), diagEl: document.createElement('div'),
        entrySelect: document.createElement('select'), playback: document.createElement('div'),
      };
      container.append(...Object.values(dom)); document.body.append(container);
      const viewer = createAssetViewer(viewport, { enableDblClickReset: false });
      viewer.camera.position.set(0, 0, 10); viewer.camera.lookAt(0, 0, 0);
      viewer.camera.updateMatrixWorld(); viewer.camera.updateProjectionMatrix();
      return { ctx: { dom, viewer, activeRefs: [], selectable: [], highlight: null }, container };
    };
    const baseState = (o: Partial<DevViewerState> = {}): DevViewerState => ({
      revision: 1, ok: true, kind: 'sprite', entry: 'demo/asset', selected: 'demo/asset',
      products: [], auditScore: 95, auditDelta: null, diagnostics: [], inspectRefs: [], ...o,
    });
    const STUB_DOC = { animations: {} } as unknown as ProjectDocument;
    const STUB_STRUCT = {} as unknown as StructureObservationPayload;
    const grp = (name: string) => { const g = new THREE.Group(); g.name = name; return g; };
    const mkModel = (root: THREE.Group, look: any, dispose: () => void = () => {}): GlbModelHandle => ({
      root, look, gltfRoot: root, selectable: [], objectsByAshfoxId: new Map(), clips: [], poseAt: () => {}, dispose,
    });
    const mkVfx = (root: THREE.Group, poseAt: () => void, dispose: () => void): VfxGlbHandle => ({ root, clips: [], poseAt, dispose });
    const mkStruct = (root: THREE.Group, look: any, dispose: () => void): StructureSceneHandle => ({ root, look, bounds: new THREE.Box3(), dispose });
    const mkRef = (id: string, symbol: string, kind: string): DevInspectRef => ({
      id, symbol, kind, file: 'demo/' + id + '.ashfox', line: 1, column: 1, sourceRef: 'demo/' + id + '.ashfox:1:1',
    });
    const applyState = (ctx: ViewerContext, state: DevViewerState, loaders?: SceneMountLoaders) =>
      createDevViewerRefresher(ctx, { fetchState: async () => state, resolveEntryIntent: () => null, selectEntry: async () => false, syncEntryParam: () => {}, loaders })();
    const trackShadows = (scene: THREE.Scene) => {
      let key: THREE.DirectionalLight | undefined;
      scene.traverse((x) => { if (!key && x instanceof THREE.DirectionalLight && x.castShadow) key = x; });
      ok(key instanceof THREE.DirectionalLight, 'casting key light');
      const c = { map: 0, mapPass: 0 };
      const map = key!.shadow.map ?? new THREE.WebGLRenderTarget(2, 2);
      const mapPass = key!.shadow.mapPass ?? new THREE.WebGLRenderTarget(2, 2);
      map.addEventListener('dispose', () => { c.map += 1; });
      mapPass.addEventListener('dispose', () => { c.mapPass += 1; });
      key!.shadow.map = map; key!.shadow.mapPass = mapPass;
      return c;
    };
    export async function run(payload: { devView: DevViewerState; soundState: DevViewerState; doc: any; look: any; moonlit: any }) {
      const STUB_VFX = { look: payload.moonlit, glb: '', durationSeconds: 1, loop: 'loop' } as unknown as VfxObservationPayload;
      {
        const { ctx, container } = makeCtx();
        let capturedMeta: ModelGlbMetaOptions | undefined;
        try {
          await applyState(ctx, payload.devView, {
            loadModel: async (_d, opts) => { capturedMeta = opts?.glbMeta; return mkModel(new THREE.Group(), payload.look); },
            buildStructure: async () => { throw new Error('unexpected'); },
            loadVfx: async () => { throw new Error('unexpected'); },
          });
          eq(JSON.stringify(capturedMeta), JSON.stringify(payload.devView.glbMeta), 'glbMeta forwarded');
          disposeDevViewer(ctx);
        } finally { container.remove(); }
      }
      {
        const { ctx, container } = makeCtx();
        let rejectModel = true;
        const loaders: SceneMountLoaders = {
          loadModel: async () => { if (rejectModel) throw new Error('model load failed'); return mkModel(new THREE.Group(), payload.look); },
          buildStructure: async () => { throw new Error('unexpected'); },
          loadVfx: async () => { throw new Error('unexpected'); },
        };
        try {
          await applyState(ctx, payload.soundState, loaders);
          const a1 = [...ctx.dom.preview2d.querySelectorAll('audio')];
          eq(a1.length, 2, 'two audio elements');
          eq(a1.map((a) => a.getAttribute('src')).join(','), 'data:audio/wav;base64,AA==,data:audio/wav;base64,AQ==', 'audio srcs');
          eq(ctx.dom.preview2d.style.display, 'flex', 'visible');
          const modelState: DevViewerState = { ...payload.soundState, revision: 2, kind: 'model', entry: 'demo/model', selected: 'demo/model', sounds: undefined, document: payload.doc };
          let rejected = false;
          try { await applyState(ctx, modelState, loaders); } catch (e) { rejected = /model load failed/.test(String(e)); }
          eq(rejected, true, 'rejects');
          eq(a1.every((a) => a.hasAttribute('src')), true, 'audio survives failed load');
          eq(ctx.dom.preview2d.style.display, 'flex', 'stays visible');
          rejectModel = false;
          await applyState(ctx, modelState, loaders);
          eq(a1.every((a) => !a.hasAttribute('src') && a.paused), true, 'paused & cleared on commit');
          eq(ctx.dom.preview2d.children.length, 0, 'emptied'); eq(ctx.dom.preview2d.style.display, 'none', 'hidden');
          await applyState(ctx, { ...payload.soundState, revision: 3 }, loaders);
          const a2 = [...ctx.dom.preview2d.querySelectorAll('audio')];
          eq(a2.length, 2, 'reloaded');
          disposeDevViewer(ctx); disposeDevViewer(ctx);
          eq(a2.every((a) => !a.hasAttribute('src') && a.paused), true, 'released on teardown');
        } finally { container.remove(); }
      }
      {
        const { ctx, container } = makeCtx();
        const { ctx: ctx2, container: container2 } = makeCtx();
        try {
          const tracked = [];
          for (let rev = 1; rev <= 3; rev += 1) {
            await applyState(ctx, baseState({ revision: rev, kind: 'vfx', vfx: STUB_VFX }), {
              loadVfx: async () => mkVfx(grp('fixture'), () => {}, () => {}),
              loadModel: async () => { throw new Error('unexpected'); },
              buildStructure: async () => { throw new Error('unexpected'); },
            });
            tracked.push(trackShadows(ctx.viewer.scene));
          }
          eq(tracked[0]!.map, 1, 'rev1 map'); eq(tracked[0]!.mapPass, 1, 'rev1 pass');
          eq(tracked[1]!.map, 1, 'rev2 map'); eq(tracked[2]!.map, 0, 'rev3 active');
          eq(ctx.viewer.viewport.renderer, ctx2.viewer.viewport.renderer, 'single shared WebGL2 context');
          disposeDevViewer(ctx2);
          disposeDevViewer(ctx); eq(tracked[2]!.map, 1, 'rev3 disposed');
          disposeDevViewer(ctx); eq(tracked[2]!.map, 1, 'idempotent');
        } finally { container2.remove(); container.remove(); }
      }
      {
        const { ctx, container } = makeCtx();
        const mkBox = (x: number) => {
          const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
          m.position.set(x, 0, 0); m.updateMatrixWorld(); return m;
        };
        const [meshA, meshB] = [mkBox(-1.5), mkBox(1.5)];
        ctx.viewer.scene.add(meshA, meshB); ctx.selectable = [meshA, meshB];
        const trackBox = () => {
          ok(ctx.highlight instanceof THREE.BoxHelper, 'BoxHelper');
          const c = { g: 0, m: 0 };
          ctx.highlight!.geometry.addEventListener('dispose', () => { c.g += 1; });
          (ctx.highlight!.material as THREE.Material).addEventListener('dispose', () => { c.m += 1; });
          return c;
        };
        try {
          pickAtPointer(ctx, 120, 200); const b1 = trackBox();
          pickAtPointer(ctx, 280, 200); eq(b1.g, 1, 'b1 g'); eq(b1.m, 1, 'b1 m');
          const b2 = trackBox();
          pickAtPointer(ctx, 200, 10); eq(b2.g, 1, 'b2 deselect'); eq(ctx.highlight, null, 'cleared');
          pickAtPointer(ctx, 120, 200); const b3 = trackBox();
          await applyState(ctx, baseState({ revision: 2 })); eq(b3.g, 1, 'b3 rev reset'); eq(ctx.highlight, null, 'cleared rev');
          ctx.viewer.scene.add(meshA); ctx.selectable = [meshA];
          ctx.viewer.camera.position.set(0, 0, 10); ctx.viewer.camera.lookAt(0, 0, 0); ctx.viewer.camera.updateMatrixWorld();
          pickAtPointer(ctx, 120, 200); const b4 = trackBox();
          disposeDevViewer(ctx); eq(b4.g, 1, 'b4 teardown'); eq(ctx.highlight, null, 'cleared teardown');
        } finally {
          for (const m of [meshA, meshB]) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); }
          container.remove();
        }
      }
      {
        const { ctx, container } = makeCtx();
        try {
          const q = [defer<DevViewerState | null>(), defer<DevViewerState | null>(), defer<DevViewerState | null>()];
          let idx = 0; const synced: (string | null)[] = [];
          const refresh = createDevViewerRefresher(ctx, {
            fetchState: () => q[idx++]!.promise, resolveEntryIntent: () => null, selectEntry: async () => false,
            syncEntryParam: (id) => { synced.push(id); },
          });
          const [p1, p2, p3] = [refresh(), refresh(), refresh()];
          q[2]!.resolve(baseState({ revision: 3, entry: 'demo/rev3', selected: 'demo/rev3' })); await p3;
          q[0]!.resolve(baseState({ revision: 1, entry: 'demo/rev1', selected: 'demo/rev1' }));
          q[1]!.resolve(baseState({ revision: 2, entry: 'demo/rev2', selected: 'demo/rev2' }));
          await Promise.all([p1, p2]);
          eq(ctx.dom.titleEl.textContent, 'demo/rev3 (sprite)', 'latest wins');
          eq(JSON.stringify(synced), JSON.stringify(['demo/rev3']), 'stale ignored');

          const [mDef, vDef, sDef] = [defer<GlbModelHandle>(), defer<VfxGlbHandle>(), defer<StructureSceneHandle>()];
          const loaders: SceneMountLoaders = { loadModel: () => mDef.promise, loadVfx: () => vDef.promise, buildStructure: () => sDef.promise };
          let [staleM, activeV, ticks, staleS] = [0, 0, 0, 0];
          const activeRoot = grp('activeVfx');
          const mP = applyState(ctx, baseState({ revision: 4, kind: 'model', document: STUB_DOC }), loaders);
          await Promise.resolve();
          const vP = applyState(ctx, baseState({ revision: 5, kind: 'vfx', vfx: STUB_VFX }), loaders);
          vDef.resolve(mkVfx(activeRoot, () => { ticks += 1; }, () => { activeV += 1; }));
          await vP; eq(ctx.viewer.playback.getState().playing, true, 'vfx plays');
          mDef.resolve(mkModel(grp('staleModel'), payload.look, () => { staleM += 1; }));
          await mP;
          eq(staleM, 1, 'stale model disposed'); eq(activeV, 0, 'vfx alive');
          eq(ctx.viewer.scene.getObjectByName('staleModel'), undefined, 'stale not mounted');
          eq(ctx.viewer.scene.getObjectByName('activeVfx'), activeRoot, 'vfx mounted');
          const t0 = ticks; ctx.viewer.playback.update(0.5); eq(ticks, t0 + 1, 'vfx ticks');

          const sP = applyState(ctx, baseState({ revision: 6, kind: 'structure', structure: STUB_STRUCT }), loaders);
          await Promise.resolve();
          disposeDevViewer(ctx); eq(activeV, 1, 'vfx disposed on teardown');
          sDef.resolve(mkStruct(grp('staleStruct'), payload.look, () => { staleS += 1; }));
          await sP; eq(staleS, 1, 'in-flight struct disposed'); eq(ctx.viewer.scene.getObjectByName('staleStruct'), undefined, 'no post-dispose mount');
        } finally { container.remove(); }
      }
      {
        const { ctx, container } = makeCtx();
        try {
          const c = { vfxD: 0, ticks: 0, staleD: 0, nextD: 0 };
          const [vfxRoot, nextRoot] = [grp('committedVfx'), grp('nextStruct')];
          const repDef = defer<GlbModelHandle>();
          const loaders: SceneMountLoaders = {
            loadVfx: async () => mkVfx(vfxRoot, () => { c.ticks += 1; }, () => { c.vfxD += 1; }),
            loadModel: () => repDef.promise,
            buildStructure: async () => mkStruct(nextRoot, payload.look, () => { c.nextD += 1; }),
          };
          const states: (DevViewerState | null)[] = [
            baseState({ revision: 1, kind: 'vfx', vfx: STUB_VFX, inspectRefs: [mkRef('vfx', 'sparkEmitter', 'vfx')] }),
            baseState({ revision: 2, kind: 'model', document: STUB_DOC, inspectRefs: [mkRef('model', 'stalePart', 'part')] }),
            null,
            baseState({ revision: 3, ok: false, kind: 'error', diagnostics: [{ code: 'E_SYNTAX', message: 'unexpected token' }] }),
            baseState({ revision: 4, kind: 'structure', structure: STUB_STRUCT, inspectRefs: [mkRef('struct', 'greatHall', 'room')] }),
          ];
          let i = 0;
          const refresh = createDevViewerRefresher(ctx, {
            fetchState: async () => states[i++] ?? null, resolveEntryIntent: () => null, selectEntry: async () => false, syncEntryParam: () => {}, loaders,
          });
          await refresh();
          const s0 = ctx.viewer.scene, sh0 = trackShadows(s0);
          eq(ctx.viewer.getState().ready, true, 'ready'); eq(ctx.viewer.viewport.canDrawNow(), true, 'drawable');
          const repP = refresh(); await Promise.resolve(); eq(c.vfxD, 0, 'survives pending');
          await refresh();
          repDef.resolve(mkModel(grp('staleRep'), payload.look, () => { c.staleD += 1; }));
          await repP;
          eq(c.staleD, 1, 'stale disposed'); eq(c.vfxD, 0, 'survives null'); eq(sh0.map, 0, 'shadows survive null');
          ok(ctx.dom.inspectEl.textContent?.includes('sparkEmitter') && !ctx.dom.inspectEl.textContent?.includes('stalePart'), 'inspect intact');
          const f0 = ctx.viewer.getState().renderedFrames; ctx.viewer.renderIfLive(); eq(ctx.viewer.getState().renderedFrames, f0 + 1, 'live after null');
          await refresh();
          eq(c.vfxD, 0, 'survives ok:false');
          const f1 = ctx.viewer.getState().renderedFrames; ctx.viewer.renderIfLive(); eq(ctx.viewer.getState().renderedFrames, f1 + 1, 'live after ok:false');
          const t0 = c.ticks; ctx.viewer.playback.update(0.5); eq(c.ticks, t0 + 1, 'ticks after ok:false');
          await refresh();
          eq(c.vfxD, 1, 'prev disposed'); eq(sh0.map, 1, 'prev shadows disposed'); ok(ctx.viewer.scene !== s0, 'swapped');
          eq(ctx.viewer.scene.getObjectByName('nextStruct'), nextRoot, 'next mounted');
          eq(ctx.viewer.getState().renderedFrames, 1, 'frames reset');
          ok(ctx.dom.inspectEl.textContent?.includes('greatHall'), 'next inspect');
          disposeDevViewer(ctx);
          eq(c.nextD, 1, 'next disposed'); eq(ctx.viewer.getState().ready, false, 'not ready');
          eq(ctx.viewer.getState().renderedFrames, 0, 'frames 0'); eq(ctx.viewer.viewport.canDrawNow(), false, 'not drawable');
          eq(ctx.dom.inspectEl.textContent, 'Click a part, room, or anchor to inspect.', 'inspect reset');
        } finally { container.remove(); }
      }
      {
        const { ctx, container } = makeCtx();
        try {
          for (const [rev, kind, spriteFilter, expected] of [
            [1, 'sprite', 'linear', 'auto'], [2, 'world', undefined, 'auto'], [3, 'sprite', 'nearest', 'pixelated'],
          ] as const) {
            await applyState(ctx, baseState({ revision: rev, kind, png: 'AA==', spriteFilter }));
            eq((ctx.dom.preview2d.children[0] as HTMLElement).style.imageRendering, expected, kind + ':' + spriteFilter);
          }
          disposeDevViewer(ctx);
        } finally { container.remove(); }
      }
      return { ok: true };
    }
`;

const verifySocketsAndViewerInBrowser = async (
  devView: ReturnType<typeof buildDevView>,
  document: ProjectDocument,
): Promise<void> => {
  const res = await runBrowserModule<{ readonly ok: boolean }, unknown>(BROWSER_MODULE, {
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
    moonlit: presetLook('moonlit_lantern'),
  });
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
    await verifySocketsAndViewerInBrowser(devView, prepared.document!);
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
