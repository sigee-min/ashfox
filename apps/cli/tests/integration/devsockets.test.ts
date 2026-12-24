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
import { presetLook } from '../../src/observe/studioLook';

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

// Real Chrome DOM + WebGL2: model glbMeta forwarding, <audio> cleanup, same-scene look ownership, and disposal.
const BROWSER_MODULE = `
  import * as THREE from 'three';
  import { createAssetViewer } from './packages/render-core/src/viewer/assetViewer';
  import { createStudioEnvironment } from './packages/render-core/src/viewportEnvironment';
  import { createDevViewerRefresher, disposeDevViewer } from './packages/render-core/src/devViewer/state';
  import type { DevViewerState, SceneMountLoaders, ViewerContext, ViewerDom } from './packages/render-core/src/devViewer/contract';
  import type { GlbModelHandle, ModelGlbMetaOptions } from './packages/render-core/src/glbModel';
  const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': got ' + String(a) + ' expected ' + String(b)); };
  const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
  const meanRgb = (r: THREE.WebGLRenderer) => {
    const gl = r.getContext(), w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let R = 0, G = 0, B = 0;
    for (let i = 0; i < px.length; i += 4) { R += px[i]!; G += px[i + 1]!; B += px[i + 2]!; }
    const n = w * h;
    return [R / n, G / n, B / n] as const;
  };
  const rgbDist = (a: readonly [number, number, number], b: readonly [number, number, number]) =>
    Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const mkBox = () => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xc0c0c0 }));
  const mkTex = () => {
    const t = new THREE.DataTexture(new Uint8Array([12, 34, 56, 255]), 1, 1);
    t.needsUpdate = true;
    return t;
  };
  const mkModel = (root: THREE.Group, look: any): GlbModelHandle => ({ root, look, gltfRoot: root, selectable: [], objectsByAshfoxId: new Map(), clips: [], poseAt: () => {}, dispose: () => {} });
  export async function run(payload: { devView: DevViewerState; soundState: DevViewerState; doc: any; look: any; nightLook: any }) {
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

      const vp = document.createElement('div');
      vp.style.cssText = 'position:fixed;left:0;top:0;width:80px;height:60px;';
      document.body.append(vp);
      let failPrepare = false;
      const seenRenderers: string[] = [];
      const readRenderer = (r: THREE.WebGLRenderer) =>
        [
          r.toneMappingExposure,
          '#' + r.getClearColor(new THREE.Color()).getHexString(),
          r.getClearAlpha(),
        ].join(',');
      const viewer = createAssetViewer(vp, {
        enableDblClickReset: false,
        createStudioEnvironment: (r, s, c, opts) => {
          seenRenderers.push(readRenderer(r));
          const env = createStudioEnvironment(r, s, c, opts);
          return failPrepare ? { ...env, prepare: () => { throw new Error('prepare failed'); } } : env;
        },
      });
      const soloScene = new THREE.Scene();
      const soloBox = mkBox();
      soloScene.add(soloBox);
      const solo = createStudioEnvironment(viewer.renderer, soloScene, viewer.camera, { look: payload.look, backdrop: 'sky', quality: 'balanced' });
      const disposals: Record<string, number> = {};
      const trackDispose = (label: string, obj: { addEventListener: (t: string, fn: () => void) => void }) => {
        disposals[label] = 0;
        obj.addEventListener('dispose', () => { disposals[label]! += 1; });
      };
      const trackSky = (label: string, s: THREE.Scene) => {
        const sky = s.getObjectByName('ashfoxWorldSky') as THREE.Mesh;
        ok(sky instanceof THREE.Mesh, label + ' sky exists');
        trackDispose(label + ':geo', sky.geometry);
        trackDispose(label + ':mat', sky.material as THREE.Material);
      };
      solo.prepare(soloBox);
      solo.render(viewer.camera);
      trackSky('solo', soloScene);
      solo.dispose();
      solo.dispose();
      eq(disposals['solo:geo'], 1, 'solo studio sky geometry disposed once');
      eq(disposals['solo:mat'], 1, 'solo studio sky material disposed once');
      soloBox.geometry.dispose();
      soloBox.material.dispose();

      const baseScene = viewer.scene;
      const baseEnv = mkTex();
      const baseFog = new THREE.FogExp2(0x112233, 0.25);
      const baseBg = new THREE.Color(0x445566);
      baseScene.environment = baseEnv;
      baseScene.environmentIntensity = 0.42;
      baseScene.fog = baseFog;
      baseScene.background = baseBg;
      viewer.renderer.toneMappingExposure = 1;
      viewer.renderer.setClearColor(0x112233, 0.25);
      const baseRenderer = readRenderer(viewer.renderer);
      eq(baseRenderer, '1,#112233,0.25', 'initial renderer baseline');
      const baseTextures = viewer.renderer.info.memory.textures;
      const readSun = (s: THREE.Scene) =>
        (s.getObjectsByProperty('isDirectionalLight', true) as THREE.DirectionalLight[]).map((l) => [l.intensity, ...l.color.toArray()]);
      const counts = { a: 0, b: 0, fail: 0, fresh: 0 };
      const boxA = mkBox(), boxB = mkBox(), boxFail = mkBox(), boxFresh = mkBox();
      try {
        viewer.commitContent({ root: boxA, look: payload.look, dispose: () => { counts.a += 1; boxA.geometry.dispose(); boxA.material.dispose(); } });
        eq(viewer.scene, baseScene, 'commit A keeps caller scene');
        const envA = baseScene.environment as THREE.Texture;
        const fogA = baseScene.fog;
        const texA = viewer.renderer.info.memory.textures;
        ok(envA instanceof THREE.Texture && envA !== baseEnv, 'commit A installs env');
        ok(fogA && fogA !== baseFog, 'commit A installs fog');
        eq(baseScene.background, null, 'commit A clears bg');
        trackSky('A', baseScene);
        viewer.renderNow(0.016);
        const sunA = JSON.stringify(readSun(baseScene));
        const rgbA = meanRgb(viewer.renderer);

        viewer.commitContent({ root: boxB, look: payload.nightLook, dispose: () => { counts.b += 1; boxB.geometry.dispose(); boxB.material.dispose(); } });
        eq(viewer.scene, baseScene, 'commit B keeps caller scene');
        const envB = baseScene.environment as THREE.Texture;
        const fogB = baseScene.fog;
        const envIntB = baseScene.environmentIntensity;
        const childrenB = baseScene.children.length;
        const sunB = JSON.stringify(readSun(baseScene));
        eq(counts.a, 1, 'commit A disposed once on B commit');
        ok(envB instanceof THREE.Texture && envB !== baseEnv && envB !== envA, 'commit B owns env');
        ok(fogB && fogB !== baseFog && fogB !== fogA, 'commit B owns fog');
        eq(baseScene.background, null, 'commit B keeps sky bg');
        ok(sunB !== sunA, 'commit B updates sun lighting');
        trackSky('B', baseScene);
        eq(disposals['A:geo'], 1, 'A sky geometry disposed once on B commit');
        eq(disposals['A:mat'], 1, 'A sky material disposed once on B commit');
        eq(viewer.renderer.info.memory.textures, texA, 'A textures released on B commit');

        viewer.renderNow(0.016);
        const rgbB = meanRgb(viewer.renderer);
        eq(baseScene.environment, envB, 'envB survives frame');
        eq(baseScene.fog, fogB, 'fogB survives frame');
        ok(rgbDist(rgbA, rgbB) > 15, 'commit B lighting differs from A (' + rgbDist(rgbA, rgbB).toFixed(1) + ')');

        const activeRendererB = '2.5,#aa2211,0.8';
        viewer.renderer.toneMappingExposure = 2.5;
        viewer.renderer.setClearColor(0xaa2211, 0.8);
        eq(readRenderer(viewer.renderer), activeRendererB, 'active renderer B seeded');
        failPrepare = true;
        let threw = false;
        try {
          viewer.commitContent({ root: boxFail, look: payload.look, dispose: () => { counts.fail += 1; boxFail.geometry.dispose(); boxFail.material.dispose(); } });
        } catch (e) { threw = /prepare failed/.test(String(e)); }
        failPrepare = false;
        ok(threw && counts.fail === 1, 'failed prepare throws and disposes candidate once');
        eq(counts.b, 0, 'failed prepare keeps B alive');
        eq(baseScene.environment, envB, 'failed prepare preserves envB');
        eq(baseScene.fog, fogB, 'failed prepare preserves fogB');
        eq(baseScene.environmentIntensity, envIntB, 'failed prepare preserves envIntensityB');
        eq(baseScene.background, null, 'failed prepare preserves sky bg');
        eq(readRenderer(viewer.renderer), activeRendererB, 'failed prepare preserves active renderer B');
        eq(JSON.stringify(readSun(baseScene)), sunB, 'failed prepare preserves sun lighting');
        eq(baseScene.children.length, childrenB, 'failed prepare leaves no extra children');
        eq(viewer.renderer.info.memory.textures, texA, 'failed prepare leaks no textures');
        viewer.renderNow(0.016);
        ok(rgbDist(rgbB, meanRgb(viewer.renderer)) < 2, 'B still renders identically after failed prepare');

        const freshScene = new THREE.Scene();
        const freshEnv = mkTex();
        const freshFog = new THREE.FogExp2(0x223344, 0.1);
        const freshBg = new THREE.Color(0x556677);
        freshScene.environment = freshEnv;
        freshScene.environmentIntensity = 0.77;
        freshScene.fog = freshFog;
        freshScene.background = freshBg;
        viewer.renderer.toneMappingExposure = 2.5;
        viewer.renderer.setClearColor(0xaa2211, 0.8);
        let freshThrew = false;
        failPrepare = true;
        const boxFailFresh = mkBox();
        try {
          viewer.commitContent({ scene: freshScene, root: boxFailFresh, look: payload.look, dispose: () => { counts.fail += 1; boxFailFresh.geometry.dispose(); boxFailFresh.material.dispose(); } });
        } catch (e) { freshThrew = /prepare failed/.test(String(e)); }
        failPrepare = false;
        ok(freshThrew && counts.fail === 2, 'failed fresh-scene prepare throws and disposes candidate once');
        eq(viewer.scene, baseScene, 'failed fresh-scene prepare keeps baseScene');
        eq(readRenderer(viewer.renderer), activeRendererB, 'failed fresh-scene prepare preserves active renderer B');
        eq(freshScene.environment, freshEnv, 'failed fresh-scene prepare restores freshEnv');
        eq(freshScene.environmentIntensity, 0.77, 'failed fresh-scene prepare restores fresh envIntensity');
        eq(freshScene.fog, freshFog, 'failed fresh-scene prepare restores freshFog');
        eq(freshScene.background, freshBg, 'failed fresh-scene prepare restores freshBg');
        eq(freshScene.children.length, 0, 'failed fresh-scene prepare leaves no studio children');
        viewer.commitContent({ scene: freshScene, root: boxFresh, look: payload.look, dispose: () => { counts.fresh += 1; boxFresh.geometry.dispose(); boxFresh.material.dispose(); } });
        eq(seenRenderers.every((s) => s === baseRenderer), true, 'every studio sees original renderer baseline: ' + JSON.stringify(seenRenderers));
        eq(baseScene.environment, baseEnv, 'fresh scene restores baseEnv');
        eq(baseScene.environmentIntensity, 0.42, 'fresh scene restores base envIntensity');
        eq(baseScene.fog, baseFog, 'fresh scene restores baseFog');
        eq(baseScene.background, baseBg, 'fresh scene restores baseBg');
        eq(baseScene.userData.__ashfoxAerial, undefined, 'fresh scene restores base aerial meta');
        eq(baseScene.userData.__ashfoxStage, undefined, 'fresh scene restores base stage meta');
        eq(baseScene.children.length, 0, 'fresh scene leaves no studio children on baseScene');
        eq(counts.b, 1, 'B disposed once on fresh scene commit');
        eq(disposals['B:geo'], 1, 'B sky geometry disposed once on fresh scene commit');
        eq(disposals['B:mat'], 1, 'B sky material disposed once on fresh scene commit');
        eq(viewer.renderer.info.memory.textures, texA, 'B textures released on fresh scene commit');
        const envFresh = freshScene.environment as THREE.Texture;
        ok(envFresh instanceof THREE.Texture && envFresh !== freshEnv && envFresh !== envB, 'fresh scene owns its env');
        trackSky('fresh', freshScene);

        viewer.dispose();
        viewer.dispose();
        eq(counts.fresh, 1, 'fresh disposed once across repeated viewer.dispose');
        for (const k of ['A:geo', 'A:mat', 'B:geo', 'B:mat', 'fresh:geo', 'fresh:mat']) {
          eq(disposals[k], 1, k + ' disposed exactly once');
        }
        eq(freshScene.environment, freshEnv, 'final dispose restores freshEnv');
        eq(freshScene.environmentIntensity, 0.77, 'final dispose restores fresh envIntensity');
        eq(freshScene.fog, freshFog, 'final dispose restores freshFog');
        eq(freshScene.background, freshBg, 'final dispose restores freshBg');
        eq(freshScene.userData.__ashfoxAerial, undefined, 'final dispose restores fresh aerial meta');
        eq(freshScene.userData.__ashfoxStage, undefined, 'final dispose restores fresh stage meta');
        eq(freshScene.children.length, 0, 'final dispose leaves no studio children');
        eq(readRenderer(viewer.renderer), baseRenderer, 'final dispose restores original renderer baseline');
        eq(viewer.renderer.getContext().getError(), 0, 'zero WebGL errors');
        eq(viewer.renderer.info.memory.textures, baseTextures, 'zero leaked textures');
        baseEnv.dispose();
        freshEnv.dispose();
      } finally {
        viewer.dispose();
        vp.remove();
      }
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
  const snapshot = sealObservation({ name: modelFile, source });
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
      nightLook: presetLook('moonlit_lantern'),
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
