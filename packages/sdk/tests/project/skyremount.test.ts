import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import { worldGenerationFiles } from '../../../asset-build/src/node/regionalBuild';
import { worldContent } from '../../../library/sdk/content/worldLife';
import { openRegionalWorld } from '../../../engine-core/src/export/targets/gltf/world/regional/open';
import * as browser from '../../../engine-core/tests/support/chromeHarness';
import {
  fixtureCompilerHash,
  fixtureKey,
  sharedFixtureAsync,
} from '../../../engine-core/tests/support/fixturecache';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { regionalSource, REGIONAL_PAGE, type RegionalFixture } from '../support/regionalworld';
import { testCamera, UNREAD } from '../support/worldatmo';

const BASIS = join(__dirname, '../../../../node_modules/three/examples/jsm/libs/basis');
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const skyFixture = (): Promise<RegionalFixture> => {
  const input = regionalSource({
    'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
      export prop hedge = "std/asset/nature/hedge";
      export terrain flat { base = 7m; relief = 0m; sea = 0m; top = ground.GrassTopSurface; } }`,
    'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 2m;
      eye_above = 8m; travel = (16m, 16m); projection_scale = 4;
      terrain ground { preset = k.flat; size = (16m, 16m); }
      at left { use = k.hedge; position = (-2m, 7m, 0m); mount = floating; facing = south; }
      at right { use = k.hedge; position = (2m, 7m, 0m); mount = floating; facing = south; }
      preview gate { at = (4m, 14m, 6m); target = (0m, 7m, 0m); } }`,
  });
  const content = createHash('sha256')
    .update(JSON.stringify([input.configuration, input.files, [...input.virtualLibraries!]]))
    .digest('hex');
  return sharedFixtureAsync(
    fixtureKey({ content, compiler: fixtureCompilerHash(), flags: { publish: 'skyRemount' } }),
    async () => {
      const { files: built } = await worldGenerationFiles(
        openRegionalWorld(input, worldContent()),
        { jobs: 1 },
      );
      const files = [...built, { path: 'ashfox-voxel.wasm', bytes: loadVoxelModule() }];
      return {
        files: files.map(({ path, bytes }) => [path, bytes.length] as const),
        gzip: b64(gzipSync(Buffer.concat(files.map(({ bytes }) => bytes)))),
        transcoder: {
          js: b64(readFileSync(join(BASIS, 'basis_transcoder.js'))),
          wasm: b64(readFileSync(join(BASIS, 'basis_transcoder.wasm'))),
        },
      };
    },
    { encode: (f) => Buffer.from(JSON.stringify(f)), decode: (b) => JSON.parse(b.toString()) },
  );
};

const run = async (): Promise<void> => {
  const res = await browser.runBrowserModule<
    { readonly ok: boolean; readonly glErr: number },
    unknown
  >(
    `
    import * as THREE from 'three';
    import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
    ${browser.THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    ${UNREAD}
    export async function run(p: any) {
      const { fetchFn, transcoder } = await regionalPage(p);
      const mk = () => { const r = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true }); return (r.setSize(32, 32, false), (r.shadowMap.enabled = false), r); };
      const [rA, rB] = [mk(), mk()], [glA, glB] = [rA.getContext(), rB.getContext()];
      const g2 = glB as WebGL2RenderingContext, dfgKey = g2.TEXTURE_2D + ':' + g2.RG16F + ':16x16', liveB = new Map<any, string>(); let curB: any = null;
      const [oC, oD, oB, oS] = [g2.createTexture.bind(g2), g2.deleteTexture.bind(g2), g2.bindTexture.bind(g2), g2.texStorage2D.bind(g2)];
      g2.createTexture = () => { const t = oC(); return (liveB.set(t, 'other'), t); }; g2.deleteTexture = (t) => (liveB.delete(t), oD(t)); g2.bindTexture = (tg, t) => ((curB = t), oB(tg, t)); g2.texStorage2D = (tg, lv, fmt, w, h) => (curB && liveB.has(curB) && liveB.set(curB, tg + ':' + fmt + ':' + w + 'x' + h), oS(tg, lv, fmt, w, h));
      const onlyDfgB = () => [...liveB.values()].join(',');
      let skyCompiles = 0;
      const shSrc = new Map<any, string>(), prSrc = new Map<any, string>();
      const [oSS, oAS, oLP] = [glA.shaderSource.bind(glA), glA.attachShader.bind(glA), glA.linkProgram.bind(glA)];
      glA.shaderSource = (s: any, src: string) => (shSrc.set(s, src), oSS(s, src));
      glA.attachShader = (pr: any, s: any) => (prSrc.set(pr, (prSrc.get(pr) || '') + (shSrc.get(s) || '')), oAS(pr, s));
      glA.linkProgram = (pr: any) => (/ashfoxEval(CloudVolume|PhysicalSky)|PMREMGGX/.test(prSrc.get(pr) || '') && skyCompiles++, oLP(pr));
      const snap = (r: THREE.WebGLRenderer) => ({ t: r.info.memory.textures, g: r.info.memory.geometries, p: r.info.programs?.length ?? 0 });
      // A program costs seconds to compile in software GL, and the ground's are compiled anew by every mount and restore:
      // only wB's still draws the ground, on the renderer whose release counts show that it went away.
      const skyOnly = (o: any) => { if (o.isMesh && /^(voxel_ground|world_voxel_terrain_pbr)$/.test(o.material.name)) o.visible = false; };
      const draw = (r: THREE.WebGLRenderer, gl: WebGLRenderingContext, s: THREE.Scene, c: THREE.Camera) => { if (r === rA) s.traverse(skyOnly); const px = new Uint8Array(4096); return (r.render(s, c), gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, px), px); };
      const luma = (px: Uint8Array) => px.reduce((a, v, i) => (i % 4 < 3 ? a + v : a), 0) / 1024;
      const baseA = snap(rA), baseB = snap(rB);
      const unread = unreadDraws(rA, rB);
      unread(/^/);
      let envBakes = 0;
      const oFC = THREE.PMREMGenerator.prototype.fromCubemap;
      THREE.PMREMGenerator.prototype.fromCubemap = function (t) { envBakes++; return oFC.call(this, t); };
      const loseRestore = async (r: THREE.WebGLRenderer, gl: WebGLRenderingContext) => {
        const ext = gl.getExtension('WEBGL_lose_context')!;
        ok(ext, 'WEBGL_lose_context');
        const wait = (ev: string) => new Promise<void>((res) => r.domElement.addEventListener(ev, () => res(), { once: true }));
        r.domElement.addEventListener('webglcontextlost', (e) => e.preventDefault(), { once: true });
        const lost = wait('webglcontextlost'); ext.loseContext(); await lost;
        await new Promise((res) => setTimeout(res, 0));
        const restored = wait('webglcontextrestored'); ext.restoreContext(); await restored;
      };
      try {
        const [sA, sB] = [new THREE.Scene(), new THREE.Scene()];
        const [cA, cB] = [new THREE.PerspectiveCamera(46, 1, 0.25, 4000), new THREE.PerspectiveCamera(46, 1, 0.25, 4000)];
        // Only the sky is under test; the still of wB below aims down to draw the full ground.
        cA.position.set(8, 40, 10); cA.lookAt(8, 200, 10);
        cB.position.copy(cA.position); cB.lookAt(8, 200, 10);
        const warnings: string[] = [], onDiagnostic = d => warnings.push(d.code);
        const rtA = createAshfoxRuntime({ scene: sA, renderer: rA, fetchFn, onDiagnostic });
        const rtB = createAshfoxRuntime({ scene: sB, renderer: rB, fetchFn, onDiagnostic });
        const second = createAshfoxRuntime({ scene: new THREE.Scene(), fetchFn });
        await second.loadWorld('current.json').then(() => ok(false, 'renderer required'), e => ok(/needs a renderer/.test(String(e)), 'renderer required'));
        second.dispose();
        const mount = async (rt: typeof rtA, camera: THREE.PerspectiveCamera) => {
          // Two lamp lights are enough to tell a sky program of a lit scene from one of an unlit one.
          // Omitting camera from loadWorld skips per-mount post-graph prewarm; world.update binds the camera.
          const world = await rt.loadWorld('current.json', { quality: 'high', transcoder, lighting: { maxLights: 2 } });
          world.update(0.016, camera);
          return world;
        };
        const unopened = await rtA.loadWorld('current.json', { camera: cA, quality: 'high', transcoder, lighting: { maxLights: 2 } });
        const links = skyCompiles;
        // One sky serves both placements, also when the query region goes while the other loads.
        const load = rtA.loadWorld('current.json', { placement: { key: 'next', blocks: [8, 0, 0], turns: 1 }, camera: cA, quality: 'high', transcoder, lighting: { maxLights: 2 } });
        unopened.dispose();
        const successor = await load;
        eq(successor, rtA.queryWorld, 'successor takes over');
        ok(sA.getObjectByName('ashfoxWorldAtmosphere'), 'sky outlives the query region');
        successor.dispose();
        ok(!sA.getObjectByName('ashfoxWorldAtmosphere'), 'last release ends the sky');
        eq(skyCompiles, links, 'closing before the first frame submits no sky programs');
        skyCompiles = 0;
        // The pictures of the cycles show the sky, not the light it bakes.
        unread(LIGHT_BAKES);
        let firstPx: Uint8Array | null = null, idleRef: ReturnType<typeof snap> | null = null;
        for (let i = 0; i < 2; i++) {
          const w = await mount(rtA, cA);
          const px = draw(rA, glA, sA, cA);
          if (!firstPx) firstPx = px;
          else ok(px.every((v, k) => v === firstPx![k]), 'cycle ' + i + ' pixel equality');
          if (i === 1) {
            const envDay = sA.environment;
            w.setTimeStage('night'); w.update(0.016, cA);
            const nightPx = draw(rA, glA, sA, cA);
            ok(sA.environment && sA.environment !== envDay, 'changed lighting rebakes envRT');
            ok(luma(firstPx) > luma(nightPx) + 20, 'noon brighter than night');
          }
          w.dispose();
          const cur = snap(rA);
          if (!idleRef) idleRef = cur;
          else { eq(cur.t, idleRef.t, 'textures ' + i); eq(cur.g, idleRef.g, 'geometries ' + i); eq(cur.p, idleRef.p, 'programs ' + i); }
        }
        eq(skyCompiles, 0, 'remount reuses sky/LUT/PMREM programs');
        unread(/^/);
        const wB = await mount(rtB, cB);
        const groundCam = cA.clone(); groundCam.position.set(4, 14, 6); groundCam.lookAt(0, 7, 0);
        await wB.updateStill(groundCam, 0); rB.render(sB, groundCam);
        const grove = sB.getObjectsByProperty('isMesh', true).filter(m => m.geometry.isInstancedBufferGeometry && m.geometry.hasAttribute('ashfoxLayer'));
        ok(grove.length && grove.every(m => m.geometry.getAttribute('ashfoxLayer').gpuType === THREE.IntType), 'layered foliage binds the unsigned integer shader input');
        eq(glB.getError(), 0, 'fully drawn ground');
        const envB0 = sB.environment;
        const siblingScene = new THREE.Scene();
        const sibling = createAshfoxRuntime({ scene: siblingScene, renderer: rA, fetchFn });
        // The next world on this renderer draws from the same sky map.
        unread();
        await mount(sibling, cA);
        const wR = await mount(rtA, cA);
        const lights = (scene: THREE.Scene) => scene.getObjectsByProperty('isLight', true).map(l => [l.type, l.castShadow]);
        const state = () => JSON.stringify([rA.shadowMap.enabled, rB.shadowMap.enabled, snap(rA), snap(rB), rA.info.render.calls, rB.info.render.calls, lights(sA), lights(sB), warnings]);
        const refuse = (w: typeof wR, other: THREE.WebGLRenderer, camera: THREE.Camera) => {
          const before = state(), atmo = w.atmosphere, producers = w.producers, post = w.postStats; let error = '';
          try { w.attachAtmosphere(other, camera); } catch (e) { error = String(e); }
          ok(/open a new world/i.test(error), 'foreign renderer refused');
          eq(state(), before, 'lights, diagnostics and resources unchanged'); eq(w.atmosphere, atmo, 'same atmosphere'); eq(w.producers, producers, 'same producers'); eq(w.postStats, post, 'same post');
        };
        const beforeCamera = envBakes, spare = cA.clone(); eq(wR.attachAtmosphere(rA, spare), wR.attachAtmosphere(), 'same renderer');
        rB.shadowMap.enabled = true;
        const pending = wR.streamAround(spare); refuse(wR, rB, cB); refuse(wB, rA, spare);
        rB.shadowMap.enabled = false;
        wR.setCamera(p.lens); eq(spare.fov, p.lens.fov, 'changed camera retained'); eq(cB.fov, 46, 'other lens untouched');
        eq((await pending).failed, 0, 'pending preparation completed');
        wR.attachAtmosphere(undefined, cA);
        eq(envBakes, beforeCamera, 'camera remount reuses the probe');
        draw(rA, glA, sA, cA);
        rA.domElement.addEventListener('webglcontextlost', () => sibling.dispose(), { once: true });
        const probe = new THREE.Mesh(new THREE.SphereGeometry(4, 16, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.08 }));
        probe.position.copy(cA.position).addScaledVector(cA.getWorldDirection(new THREE.Vector3()), 18); sA.add(probe);
        const releaseProbe = () => probe.geometry.dispose();
        rA.domElement.addEventListener('webglcontextlost', releaseProbe);
        const probePx = draw(rA, glA, sA, cA), probeRef = luma(probePx), env0 = sA.environment;
        envBakes = 0;
        wR.atmosphere!.setEnabled(false); eq(sA.environment, null, 'disabled restores host env');
        wR.atmosphere!.setEnabled(true); wR.update(0.016, cA);
        eq(sA.environment, env0, 'toggle without loss keeps envRT'); eq(envBakes, 0, 'toggle without loss skips bake');
        wR.atmosphere!.setEnabled(false);
        await loseRestore(rA, glA);
        eq(sA.environment, null, 'host env preserved across restore while disabled');
        wR.atmosphere!.setEnabled(true); wR.update(0.016, cA);
        ok(sA.environment && sA.environment !== env0, 'disabled restore replaces stale envRT');
        eq(envBakes, 1, 'disabled restore bakes env once');
        eq(glA.getError(), 0, 'restore while disabled');
        ok(Math.abs(luma(draw(rA, glA, sA, cA)) - probeRef) < 12, 'restored env produces valid lighting');
        eq(glA.getError(), 0, 'restored frame has zero GL errors');
        wR.update(0.016, cA); draw(rA, glA, sA, cA); eq(envBakes, 1, 'unchanged frame skips rebake');
        const env1 = sA.environment;
        unread(/^/);
        await loseRestore(rA, glA); wR.update(0.016, cA);
        ok(sA.environment && sA.environment !== env1, 'active restore replaces envRT');
        eq(envBakes, 2, 'active restore bakes env once');
        wR.update(0.016, cA); eq(envBakes, 2, 'active unchanged frame skips rebake');
        eq(sB.environment, envB0, 'rB unaffected by rA restore');
        rA.domElement.removeEventListener('webglcontextlost', releaseProbe);
        sA.remove(probe); probe.geometry.dispose(); probe.material.dispose(); wR.dispose();
        rtA.dispose();
        // Restored GI materials outlive the scene only while their programs link.
        for (let i = 0; i < 60 && snap(rA).p > baseA.p; i++) await new Promise(requestAnimationFrame);
        eq(idleRef!.t, 1, 'idle A holds only DFG_LUT'); eq(snap(rA).t, baseA.t, 'rtA textures back to base'); eq(snap(rA).g, baseA.g, 'rtA geometries'); eq(snap(rA).p, baseA.p, 'rtA programs');
        wB.dispose(); const idleB = snap(rB);
        eq(idleB.t, 1, 'idle B holds only DFG_LUT'); eq(onlyDfgB(), dfgKey, 'idle B DFG_LUT'); ok(idleB.p > baseB.p, 'independent renderer B keeps own pool');
        rB.domElement.dispatchEvent(new Event('webglcontextlost'));
        eq(snap(rB).p, baseB.p, 'context loss releases idle pool'); eq(snap(rB).t, idleB.t, 'context loss leaves only DFG_LUT');
        rtB.dispose();
        eq(snap(rB).t, idleB.t, 'rtB textures unchanged'); eq(onlyDfgB(), dfgKey, 'rtB DFG_LUT'); eq(snap(rB).g, baseB.g, 'rtB geometries'); eq(snap(rB).p, baseB.p, 'rtB programs');
        eq(glA.getError(), 0, 'release after repeated restore');
        draw(rB, glB, sB, cB);
        return { ok: true, glErr: glA.getError() || glB.getError() };
      } finally { THREE.PMREMGenerator.prototype.fromCubemap = oFC; rA.dispose(); rA.forceContextLoss(); rB.dispose(); rB.forceContextLoss(); }
    }
    `,
    { ...(await skyFixture()), lens: testCamera(0, { fov: 33 }).camera },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0, 'zero WebGL2 errors in skyremount');
};

registerTest(run());
