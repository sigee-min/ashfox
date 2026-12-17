import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  closeSharedChrome,
  runBrowserModule,
} from '../../../../packages/engine-core/tests/support/chromeHarness';
import { presetLook } from '../../src/observe/studioLook';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const BROWSER_MODULE = `
import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { createAssetViewer } from './packages/render-core/src/viewer/assetViewer';
import { createDevViewerRefresher, disposeDevViewer, pickAtPointer } from './packages/render-core/src/devViewer/state';
import type { DevInspectRef, DevViewerState, SceneMountLoaders, ViewerContext, ViewerDom } from './packages/render-core/src/devViewer/contract';
import type { GlbModelHandle } from './packages/render-core/src/glbModel';
import type { StructureObservationPayload, StructureSceneHandle } from './packages/render-core/src/glbStruct';
import type { VfxGlbHandle, VfxObservationPayload } from './packages/render-core/src/glbVfx';

const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const defer = <T>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };
const createRealCtx = (): { ctx: ViewerContext; container: HTMLDivElement } => {
  const container = document.createElement('div');
  const viewport = document.createElement('div');
  viewport.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:400px;';
  const dom: ViewerDom = {
    viewport, preview2d: document.createElement('div'), titleEl: document.createElement('div'),
    auditEl: document.createElement('div'), inspectEl: document.createElement('div'),
    copyBtn: document.createElement('button'), diagEl: document.createElement('div'),
    entrySelect: document.createElement('select'), playback: document.createElement('div'),
  };
  container.append(...Object.values(dom));
  document.body.append(container);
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
const mkModel = (root: THREE.Group, look: any, dispose: () => void): GlbModelHandle => ({
  root, look, gltfRoot: root, selectable: [], objectsByAshfoxId: new Map(), clips: [], poseAt: () => {}, dispose,
});
const mkVfx = (root: THREE.Group, poseAt: () => void, dispose: () => void): VfxGlbHandle => ({ root, clips: [], poseAt, dispose });
const mkStruct = (root: THREE.Group, look: any, dispose: () => void): StructureSceneHandle => ({ root, look, bounds: new THREE.Box3(), dispose });
const mkRef = (id: string, symbol: string, kind: string): DevInspectRef => ({
  id, symbol, kind, file: 'demo/' + id + '.ashfox', line: 1, column: 1, sourceRef: 'demo/' + id + '.ashfox:1:1',
});
const apply = (ctx: ViewerContext, state: DevViewerState, loaders?: SceneMountLoaders) =>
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

export async function run(payload: { sunlit: any; moonlit: any }) {
  const STUB_VFX = { look: payload.moonlit, glb: '', durationSeconds: 1, loop: 'loop' } as unknown as VfxObservationPayload;
  // 1. Shadow map disposal across revision transitions + single shared WebGL2 context.
  {
    const { ctx, container } = createRealCtx();
    const { ctx: ctx2, container: container2 } = createRealCtx();
    try {
      const tracked = [];
      for (let rev = 1; rev <= 3; rev += 1) {
        await apply(ctx, baseState({ revision: rev, kind: 'vfx', vfx: STUB_VFX }), {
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

  // 2. Real DOM bounding rect raycast pickAtPointer + BoxHelper disposal.
  {
    const { ctx, container } = createRealCtx();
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
      await apply(ctx, baseState({ revision: 2 })); eq(b3.g, 1, 'b3 rev reset'); eq(ctx.highlight, null, 'cleared rev');
      ctx.viewer.scene.add(meshA); ctx.selectable = [meshA];
      ctx.viewer.camera.position.set(0, 0, 10); ctx.viewer.camera.lookAt(0, 0, 0); ctx.viewer.camera.updateMatrixWorld();
      pickAtPointer(ctx, 120, 200); const b4 = trackBox();
      disposeDevViewer(ctx); eq(b4.g, 1, 'b4 teardown'); eq(ctx.highlight, null, 'cleared teardown');
    } finally {
      for (const m of [meshA, meshB]) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); }
      container.remove();
    }
  }

  // 3. Out-of-order refresh & async load generation guards.
  {
    const { ctx, container } = createRealCtx();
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
      const mP = apply(ctx, baseState({ revision: 4, kind: 'model', document: STUB_DOC }), loaders);
      await Promise.resolve();
      const vP = apply(ctx, baseState({ revision: 5, kind: 'vfx', vfx: STUB_VFX }), loaders);
      vDef.resolve(mkVfx(activeRoot, () => { ticks += 1; }, () => { activeV += 1; }));
      await vP; eq(ctx.viewer.playback.getState().playing, true, 'vfx plays');
      mDef.resolve(mkModel(grp('staleModel'), payload.sunlit, () => { staleM += 1; }));
      await mP;
      eq(staleM, 1, 'stale model disposed'); eq(activeV, 0, 'vfx alive');
      eq(ctx.viewer.scene.getObjectByName('staleModel'), undefined, 'stale not mounted');
      eq(ctx.viewer.scene.getObjectByName('activeVfx'), activeRoot, 'vfx mounted');
      const t0 = ticks; ctx.viewer.playback.update(0.5); eq(ticks, t0 + 1, 'vfx ticks');

      const sP = apply(ctx, baseState({ revision: 6, kind: 'structure', structure: STUB_STRUCT }), loaders);
      await Promise.resolve();
      disposeDevViewer(ctx); eq(activeV, 1, 'vfx disposed on teardown');
      sDef.resolve(mkStruct(grp('staleStruct'), payload.sunlit, () => { staleS += 1; }));
      await sP; eq(staleS, 1, 'in-flight struct disposed'); eq(ctx.viewer.scene.getObjectByName('staleStruct'), undefined, 'no post-dispose mount');
    } finally { container.remove(); }
  }

  // 4. Committed scene preserved across superseding null / ok:false refreshes, swapped cleanly on valid update.
  {
    const { ctx, container } = createRealCtx();
    try {
      const c = { vfxD: 0, ticks: 0, staleD: 0, nextD: 0 };
      const [vfxRoot, nextRoot] = [grp('committedVfx'), grp('nextStruct')];
      const repDef = defer<GlbModelHandle>();
      const loaders: SceneMountLoaders = {
        loadVfx: async () => mkVfx(vfxRoot, () => { c.ticks += 1; }, () => { c.vfxD += 1; }),
        loadModel: () => repDef.promise,
        buildStructure: async () => mkStruct(nextRoot, payload.sunlit, () => { c.nextD += 1; }),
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
      await refresh(); // null
      repDef.resolve(mkModel(grp('staleRep'), payload.sunlit, () => { c.staleD += 1; }));
      await repP;
      eq(c.staleD, 1, 'stale disposed'); eq(c.vfxD, 0, 'survives null'); eq(sh0.map, 0, 'shadows survive null');
      ok(ctx.dom.inspectEl.textContent?.includes('sparkEmitter') && !ctx.dom.inspectEl.textContent?.includes('stalePart'), 'inspect intact');
      const f0 = ctx.viewer.getState().renderedFrames; ctx.viewer.renderIfLive(); eq(ctx.viewer.getState().renderedFrames, f0 + 1, 'live after null');

      await refresh(); // ok:false
      eq(c.vfxD, 0, 'survives ok:false');
      const f1 = ctx.viewer.getState().renderedFrames; ctx.viewer.renderIfLive(); eq(ctx.viewer.getState().renderedFrames, f1 + 1, 'live after ok:false');
      const t0 = c.ticks; ctx.viewer.playback.update(0.5); eq(c.ticks, t0 + 1, 'ticks after ok:false');

      await refresh(); // structure swap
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

  // 5. Real <img> sprite filter imageRendering (auto vs pixelated).
  {
    const { ctx, container } = createRealCtx();
    try {
      for (const [rev, kind, spriteFilter, expected] of [
        [1, 'sprite', 'linear', 'auto'], [2, 'world', undefined, 'auto'], [3, 'sprite', 'nearest', 'pixelated'],
      ] as const) {
        await apply(ctx, baseState({ revision: rev, kind, png: 'AA==', spriteFilter }));
        eq((ctx.dom.preview2d.children[0] as HTMLElement).style.imageRendering, expected, kind + ':' + spriteFilter);
      }
      disposeDevViewer(ctx);
    } finally { container.remove(); }
  }
  return { ok: true };
}
`;

const main = async (): Promise<void> => {
  try {
    const res = await runBrowserModule<
      { readonly ok: boolean },
      { sunlit: unknown; moonlit: unknown }
    >(BROWSER_MODULE, {
      sunlit: presetLook('sunlit_voxel'),
      moonlit: presetLook('moonlit_lantern'),
    });
    assert.equal(res.ok, true);
  } finally {
    await closeSharedChrome();
  }
  for (const deleted of [
    'packages/render-core/src/devViewer/orbit.ts',
    'packages/render-core/src/devViewer/playback.ts',
    'packages/render-core/src/devViewer/scene.ts',
    'scripts/landing/viewer/controls.js',
    'scripts/landing/viewer/motion.js',
    'scripts/landing/viewer/viewportHost.js',
  ])
    assert.equal(fs.existsSync(path.join(REPO_ROOT, deleted)), false, `${deleted} must be deleted`);
  console.log('devViewer: real Chrome DOM + WebGL2 disposal, raycast & async guards verified');
};

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
