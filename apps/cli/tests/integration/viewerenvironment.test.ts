import { presetLook } from '../../../../packages/engine-core/tests/support/look';
import assert from 'node:assert/strict';
import {
  closeSharedChrome,
  runBrowserModule,
} from '../../../../packages/engine-core/tests/support/chromeHarness';

// Real Chrome WebGL2: who owns a scene's look, environment and fog across commits and disposal.
const BROWSER_MODULE = `
  import * as THREE from 'three';
  import { createAssetViewer } from './packages/render-core/src/viewer/assetViewer';
  import { createStudioEnvironment } from './packages/render-core/src/viewportEnvironment';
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
  export async function run(payload: { look: any; nightLook: any }) {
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
    // Three lazily uploads its shared DFG lookup on the first standard material draw.
    const lens = new THREE.PerspectiveCamera();
    lens.position.z = 2;
    viewer.renderer.render(soloScene, lens);
    const baseTextures = viewer.renderer.info.memory.textures;
    const scratch = new Set<THREE.Texture>();
    const select = viewer.renderer.setRenderTarget.bind(viewer.renderer);
    viewer.renderer.setRenderTarget = (target, ...args) => {
      if (target && (target.texture.isCubeTexture || target.texture.mapping === THREE.CubeUVReflectionMapping)) {
        scratch.add(target.texture);
        target.addEventListener('dispose', () => scratch.delete(target.texture));
      }
      select(target, ...args);
    };
    const solo = createStudioEnvironment(viewer.renderer, soloScene, viewer.camera, { look: payload.look, backdrop: 'sky', quality: 'balanced' });
    viewer.renderer.setRenderTarget = select;
    scratch.delete(soloScene.environment!);
    eq(scratch.size, 0, 'cube and filter scratch released before the first frame');
    const peer = new THREE.Scene(), resident = viewer.renderer.info.memory.textures;
    const other = createStudioEnvironment(viewer.renderer, peer, viewer.camera, { look: structuredClone(payload.look), quality: 'balanced', backdrop: 'neutral', enclosed: true });
    const lut = (s: THREE.Scene) => s.getObjectByName('ashfoxWorldSky').material.uniforms.uSkyLut.value;
    eq(peer.environment, soloScene.environment, 'equivalent looks share PMREM');
    eq(lut(peer), lut(soloScene), 'equivalent looks share sky LUT');
    eq(viewer.renderer.info.memory.textures, resident, 'no other shared texture');
    const day = peer.environment;
    other.dispose();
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
    const readSun = (s: THREE.Scene) =>
      (s.getObjectsByProperty('isDirectionalLight', true) as THREE.DirectionalLight[]).map((l) => [l.intensity, ...l.color.toArray()]);
    const counts = { a: 0, b: 0, fail: 0, fresh: 0 };
    const boxA = mkBox(), boxB = mkBox(), boxFail = mkBox(), boxFresh = mkBox();
    try {
      viewer.commitContent({ root: boxA, look: payload.look, dispose: () => { counts.a += 1; boxA.geometry.dispose(); boxA.material.dispose(); } });
      eq(viewer.scene, baseScene, 'commit A keeps caller scene');
      const envA = baseScene.environment as THREE.Texture;
      const fogA = baseScene.fog;
      eq(envA, day, 'lighting survives a switch with no attached scene');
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
      const texB = viewer.renderer.info.memory.textures;

      viewer.renderNow(0.016);
      const rgbB = meanRgb(viewer.renderer);
      eq(baseScene.environment, envB, 'envB survives frame');
      eq(baseScene.fog, fogB, 'fogB survives frame');
      ok(rgbDist(rgbA, rgbB) > 15, 'commit B lighting differs from A (' + rgbDist(rgbA, rgbB).toFixed(1) + ')');

      const beforeFailure = viewer.renderer.info.memory.textures;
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
      eq(viewer.renderer.info.memory.textures, beforeFailure, 'failed prepare leaks no textures');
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
      eq(freshScene.environment, day, 'day survives night');
      const envFresh = freshScene.environment as THREE.Texture;
      ok(envFresh instanceof THREE.Texture && envFresh !== freshEnv && envFresh !== envB, 'fresh scene owns its env');
      trackSky('fresh', freshScene);
      const night = mkBox();
      viewer.commitContent({ root: night, look: payload.nightLook, dispose: () => { night.geometry.dispose(); night.material.dispose(); } });
      eq(viewer.renderer.info.memory.textures, texB, 'night texture count stable across day');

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
    return { ok: true };
  }
`;

(async () => {
  try {
    const res = await runBrowserModule<{ readonly ok: boolean }, unknown>(BROWSER_MODULE, {
      look: presetLook('sunlit_voxel'),
      nightLook: presetLook('moonlit_lantern'),
    });
    assert.equal(res.ok, true);
  } finally {
    await closeSharedChrome();
  }
  console.log('viewerenvironment: studio environment ownership verified');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
