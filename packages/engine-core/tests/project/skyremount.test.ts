import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { testCamera } from '../support/worldatmo';
import { registerTest } from '../support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';

const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.alpine']).three[0]!.content;
  const res = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    export async function run(p: any) {
      const { fetchFn, transcoder } = await regionalPage(p);
      const mk = () => { const r = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true }); return (r.setSize(32, 32, false), (r.shadowMap.enabled = false), r); };
      const [rA, rB, shadowed] = [mk(), mk(), mk()], [glA, glB] = [rA.getContext(), rB.getContext()];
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
      // Every mount and restore compiles the world's programs anew: of the world only its ground is drawn.
      const ground = (o: any) => { if (o.isMesh && /^(world_water|kiln_)/.test(o.material.name)) o.visible = false; };
      const draw = (r: THREE.WebGLRenderer, gl: WebGLRenderingContext, s: THREE.Scene, c: THREE.Camera) => { s.traverse(ground); const px = new Uint8Array(4096); return (r.render(s, c), gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, px), px); };
      const luma = (px: Uint8Array) => px.reduce((a, v, i) => (i % 4 < 3 ? a + v : a), 0) / 1024;
      const baseA = snap(rA), baseB = snap(rB);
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
        // Only the sky is under test, with what ground the bounds of the coarse tiles bring into view.
        cA.position.set(48, 30, 60); cA.lookAt(0, 200, 0);
        cB.position.copy(cA.position); cB.lookAt(0, 200, 0);
        const warnings: string[] = [], onDiagnostic = d => warnings.push(d.code);
        const rtA = createAshfoxRuntime({ scene: sA, renderer: rA, fetchFn, onDiagnostic });
        const rtB = createAshfoxRuntime({ scene: sB, renderer: rB, fetchFn });
        const litScene = new THREE.Scene(), second = createAshfoxRuntime({ scene: litScene, fetchFn, onDiagnostic });
        await second.loadWorld('current.json').then(() => ok(false, 'renderer required'), e => ok(/needs a renderer/.test(String(e)), 'renderer required'));
        const mount = async (rt: typeof rtA, camera: THREE.PerspectiveCamera) => {
          // Two lamp lights are enough to tell a sky program of a lit scene from one of an unlit one.
          const world = await rt.loadWorld('current.json', { camera, quality: 'high', transcoder, lighting: { maxLights: 2 } });
          world.update(0.016, camera);
          return world;
        };
        const unopened = await rtA.loadWorld('current.json', { camera: cA, quality: 'high', transcoder, lighting: { maxLights: 2 } });
        const links = skyCompiles;
        unopened.dispose();
        eq(skyCompiles, links, 'closing before the first frame submits no sky programs');
        skyCompiles = 0;
        let firstPx: Uint8Array | null = null, idleRef: ReturnType<typeof snap> | null = null;
        for (let i = 0; i < 4; i++) {
          const w = await mount(rtA, cA);
          const px = draw(rA, glA, sA, cA);
          if (!firstPx) firstPx = px;
          else ok(px.every((v, k) => v === firstPx![k]), 'cycle ' + i + ' pixel equality');
          if (i === 3) {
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
        shadowed.shadowMap.enabled = true;
        const wR = await mount(rtA, cA);
        const lights = (scene: THREE.Scene) => scene.getObjectsByProperty('isLight', true).map(l => [l.type, l.castShadow]);
        const state = () => JSON.stringify([rA.shadowMap.enabled, shadowed.shadowMap.enabled, snap(rA), snap(shadowed), rA.info.render.calls, shadowed.info.render.calls, lights(sA), lights(litScene), warnings]);
        const refuse = (w: typeof wR, other: THREE.WebGLRenderer, camera: THREE.Camera) => {
          const before = state(), atmo = w.atmosphere, producers = w.producers, post = w.postStats; let error = '';
          try { w.attachAtmosphere(other, camera); } catch (e) { error = String(e); }
          ok(/open a new world/i.test(error), 'foreign renderer refused');
          eq(state(), before, 'lights, diagnostics and resources unchanged'); eq(w.atmosphere, atmo, 'same atmosphere'); eq(w.producers, producers, 'same producers'); eq(w.postStats, post, 'same post');
        };
        const spare = cA.clone(); eq(wR.attachAtmosphere(rA, spare), wR.attachAtmosphere(), 'same renderer');
        const pending = wR.streamAround(spare); refuse(wR, shadowed, cB);
        wR.setCamera(p.lens); eq(spare.fov, p.lens.fov, 'changed camera retained'); eq(cB.fov, 46, 'other lens untouched');
        eq((await pending).failed, 0, 'pending preparation completed');
        wR.attachAtmosphere(undefined, cA);
        const prior = warnings.length, fresh = await second.loadWorld('current.json', { renderer: shadowed, camera: cB, quality: 'high', transcoder, lighting: { maxLights: 2 } });
        ok(prior && warnings.length === prior, 'only the unshadowed renderer warns');
        for (const [w, r, gl, scene, cam, other] of [[wR,rA,glA,sA,cA,shadowed], [fresh,shadowed,shadowed.getContext(),litScene,cB,rA]] as const) {
          eq(lights(scene).some(([kind, cast]) => kind === 'DirectionalLight' && cast), r.shadowMap.enabled, 'own sun policy');
          eq(lights(scene).filter(([kind, cast]) => kind === 'PointLight' && cast).length, 2, 'point shadow slots');
          w.prepareView(cam); refuse(w, other, cam.clone()); w.prepareView();
          for (const stage of ['noon', 'night']) {
            w.setTimeStage(stage); w.updateStill(cam, 0);
            const before = draw(r, gl, scene, cam); refuse(w, other, cam.clone());
            ok(draw(r, gl, scene, cam).every((v,k) => v === before[k]), stage + ' unchanged');
          }
          w.setTimeStage('noon'); w.updateStill(cam, 0);
        }
        fresh.dispose(); second.dispose(); eq(shadowed.getContext().getError(), 0, 'shadowed renderer GL');
        const wB = await mount(rtB, cB);
        draw(rB, glB, sB, cB);
        const envB0 = sB.environment;
        const siblingScene = new THREE.Scene();
        const sibling = createAshfoxRuntime({ scene: siblingScene, renderer: rA, fetchFn });
        const siblingWorld = await mount(sibling, cA);
        refuse(siblingWorld, rB, cB);
        draw(rA, glA, sA, cA);
        const groundCam = cA.clone(); groundCam.lookAt(0, 10, 0);
        siblingWorld.updateStill(groundCam, 0); rA.render(siblingScene, groundCam);
        eq(glA.getError(), 0, 'fully drawn sibling');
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
      } finally { shadowed.dispose(); THREE.PMREMGenerator.prototype.fromCubemap = oFC; rA.dispose(); rA.forceContextLoss(); rB.dispose(); rB.forceContextLoss(); }
    }
    `,
    { ...(await regionalFixture()), lens: testCamera(0, { fov: 33 }).camera },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0, 'zero WebGL2 errors in skyremount');
};

registerTest(run());
