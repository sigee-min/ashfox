import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { NOON, NIGHT, compileWorldBundlePayload } from '../support/worldatmo';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.alpine']).three[0]!.content;
  const compiled = compileWorldBundlePayload(
    'sky_remount',
    `ashfox 1
world sky_remount {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 32; elevation = 6; climate = temperate; blend = 2; }
}`,
  );
  const res = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    export async function run(p: any) {
      await MeshoptDecoder.ready;
      const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      const url = b64Blob(p.compiled.horizonB64, 'model/gltf-binary');
      const manifest = { ...p.compiled.manifest, horizonFile: url, chunks: [], worldState: { ...p.compiled.manifest.worldState, defaultStage: 'noon', timeStages: [p.NOON, p.NIGHT], weatherPresets: [] } };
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
      const draw = (r: THREE.WebGLRenderer, gl: WebGLRenderingContext, s: THREE.Scene, c: THREE.Camera) => { const px = new Uint8Array(4096); return (r.render(s, c), gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, px), px); };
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
        cA.position.set(0, 18, 36); cA.lookAt(0, 6, 0);
        cB.position.set(0, 18, 36); cB.lookAt(0, 6, 0);
        const rtA = createAshfoxRuntime({ scene: sA, loader, renderer: rA, manifest: { name: 'a', assets: [] } });
        const rtB = createAshfoxRuntime({ scene: sB, loader, renderer: rB, manifest: { name: 'b', assets: [] } });
        let firstPx: Uint8Array | null = null, idleRef: ReturnType<typeof snap> | null = null;
        for (let i = 0; i < 4; i++) {
          if (i === 1) skyCompiles = 0;
          const w = await rtA.loadWorld('sky_remount', { camera: cA, manifest, quality: 'high', streamSidecars: false });
          w.update(0.016, cA);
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
        const wB = await rtB.loadWorld('sky_remount', { camera: cB, manifest, quality: 'high', streamSidecars: false });
        wB.update(0.016, cB); draw(rB, glB, sB, cB);
        const envB0 = sB.environment;
        const wR = await rtA.loadWorld('sky_remount', { camera: cA, manifest, quality: 'high', streamSidecars: false });
        wR.update(0.016, cA); draw(rA, glA, sA, cA);
        const probe = new THREE.Mesh(new THREE.SphereGeometry(4, 16, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.08 }));
        probe.position.set(0, 12, 18); sA.add(probe);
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
        while (glA.getError());
        ok(Math.abs(luma(draw(rA, glA, sA, cA)) - probeRef) < 12, 'restored env produces valid lighting');
        eq(glA.getError(), 0, 'restored frame has zero GL errors');
        wR.update(0.016, cA); draw(rA, glA, sA, cA); eq(envBakes, 1, 'unchanged frame skips rebake');
        const env1 = sA.environment;
        await loseRestore(rA, glA); wR.update(0.016, cA);
        ok(sA.environment && sA.environment !== env1, 'active restore replaces envRT');
        eq(envBakes, 2, 'active restore bakes env once');
        wR.update(0.016, cA); eq(envBakes, 2, 'active unchanged frame skips rebake');
        eq(sB.environment, envB0, 'rB unaffected by rA restore');
        sA.remove(probe); probe.geometry.dispose(); probe.material.dispose(); wR.dispose();
        rtA.dispose();
        eq(idleRef!.t, 1, 'idle A holds only DFG_LUT'); eq(snap(rA).t, baseA.t, 'rtA textures back to base'); eq(snap(rA).g, baseA.g, 'rtA geometries'); eq(snap(rA).p, baseA.p, 'rtA programs');
        wB.dispose(); const idleB = snap(rB);
        eq(idleB.t, 1, 'idle B holds only DFG_LUT'); eq(onlyDfgB(), dfgKey, 'idle B DFG_LUT'); ok(idleB.p > baseB.p, 'independent renderer B keeps own pool');
        rB.domElement.dispatchEvent(new Event('webglcontextlost'));
        eq(snap(rB).p, baseB.p, 'context loss releases idle pool'); eq(snap(rB).t, idleB.t, 'context loss leaves only DFG_LUT');
        rtB.dispose();
        eq(snap(rB).t, idleB.t, 'rtB textures unchanged'); eq(onlyDfgB(), dfgKey, 'rtB DFG_LUT'); eq(snap(rB).g, baseB.g, 'rtB geometries'); eq(snap(rB).p, baseB.p, 'rtB programs');
        // Clear GL_INVALID_OPERATION left when Three disposes pre-loss handles on the restored context.
        while (glA.getError());
        draw(rB, glB, sB, cB);
        return { ok: true, glErr: glA.getError() || glB.getError() };
      } finally { THREE.PMREMGenerator.prototype.fromCubemap = oFC; URL.revokeObjectURL(url); rA.dispose(); rA.forceContextLoss(); rB.dispose(); rB.forceContextLoss(); }
    }
    `,
    { NOON, NIGHT, compiled },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0, 'zero WebGL2 errors in skyremount');
};

registerTest(run());
