import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { NIGHT, NOON, compileWorldBundlePayload } from '../support/worldatmo';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.restore_fx']).three[0]!.content;
  const compiled = compileWorldBundlePayload(
    'restore_fx',
    'ashfox 1\nworld restore_fx { terrain { size = 64u; chunk_size = 64u; seed = 11; edge = ocean; hydrology { rivers = 0; lakes = false; } } region core { landform = continent; at = (0, 0); radius = 32; elevation = 4; climate = temperate; blend = 2; } }',
    true,
    true,
  );
  // [id, isNight, disableAtmo, checkEnv] — point-shadow cubes (active+idle), sunVis, GI, uploads, disposal
  const rows = [
    ['disabled_lit', 1, 1, 0],
    ['enabled_lit', 1, 0, 1],
    ['enabled_idle_pool', 0, 0, 1],
  ] as const;
  const t0 = Date.now();
  const res = await runBrowserModule<{ readonly ok: number }>(
    `import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    ${threeTs}\n${THREE_TEST_PRELUDE}
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    export async function run(p: any) {
      await MeshoptDecoder.ready;
      const S = 32, loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder), hUrl = b64Blob(p.compiled.horizonB64);
      const urls = new Map<string, string>([['chunks/c_0_0.glb', b64Blob(p.compiled.chunkB64)], ...p.compiled.textures.map(([k, b]: [string, string]) => [k, b64Blob(b, 'image/png')] as const)]);
      loader.manager.setURLModifier((u) => urls.get(u) ?? urls.get(u.replace(/^.*?(chunks\\/|textures\\/)/, '$1')) ?? u);
      const patch = (px: Uint8Array, x0: number, y0: number) => { let a = 0; for (let y = y0; y < y0 + 3; y++) for (let x = x0; x < x0 + 3; x++) { const i = (y * S + x) * 4; a += px[i] + px[i + 1] + px[i + 2]; } return a / 27; };
      const tex = (rgba: number[]) => { const t = new THREE.DataTexture(new Uint8Array(rgba), 2, 2, THREE.RGBAFormat); return ((t.colorSpace = THREE.SRGBColorSpace), (t.needsUpdate = true), t); };
      const ev = (el: EventTarget, t: string) => new Promise<void>((res) => el.addEventListener(t, (e) => { if (t === 'webglcontextlost') e.preventDefault(); res(); }, { once: true }));
      const r = new THREE.WebGLRenderer({ alpha: false, antialias: false, preserveDrawingBuffer: true }), gl = r.getContext() as WebGL2RenderingContext;
      r.setSize(S, S, false); r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap;
      const snap = () => ({ t: r.info.memory.textures, g: r.info.memory.geometries, p: r.info.programs?.length ?? 0 }), base = snap(), delFns = ['deleteFramebuffer', 'deleteTexture', 'deleteBuffer', 'deleteVertexArray'] as const, mounted: any[] = [];
      try {
        for (const [id, night, dis, env] of p.rows) {
          const stage = night ? p.NIGHT : p.NOON, s = new THREE.Scene(), c = new THREE.PerspectiveCamera(50, 1, 0.25, 4000); c.position.set(0, 14, 18); c.lookAt(0, 8, 0);
          const draw = () => { const px = new Uint8Array(S * S * 4); return (r.render(s, c), gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px), px); };
          const manifest = { ...p.compiled.manifest, horizonFile: hUrl, chunks: [p.compiled.manifest.chunks[0]], worldState: { ...p.compiled.manifest.worldState, defaultStage: stage.stage, timeStages: [p.NOON, p.NIGHT], weatherPresets: [], nightLights: [{ id: 'lamp0', sourceKind: 'poi', fixture: 'street_lamp', position: [-2.5, 9, 0], color: '#ffbb66', radius: 22, intensity: 95, shadow: true }] } };
          const rt = createAshfoxRuntime({ scene: s, loader, renderer: r, manifest: { name: id, assets: [] } });
          const w = await rt.loadWorld('restore_fx', { camera: c, manifest, quality: 'balanced', streamSidecars: false, fetchFn: async () => new Response(new Uint8Array()) }); await w.loadChunk(0, 0);
          const props = new THREE.Group(), tP = tex([200,90,40,255,220,120,60,255,190,80,30,255,210,110,50,255]), tL = tex([40,160,50,255,40,160,50,255,40,160,50,255,40,160,50,255]);
          const add = (g: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number, cs = false, rs = false, rx = 0) => { const o = new THREE.Mesh(g, m); o.position.set(x, y, z); o.rotation.x = rx; o.castShadow = cs; o.receiveShadow = rs; props.add(o); };
          add(new THREE.PlaneGeometry(18, 18), new THREE.MeshStandardMaterial({ color: 0xffffff, map: tP, roughness: 0.9 }), 0, 6, 0, false, true, -Math.PI / 2); add(new THREE.BoxGeometry(1.5, 4.5, 8), new THREE.MeshStandardMaterial({ color: 0x222222 }), 1.5, 8.2, 0, true, true);
          add(new THREE.PlaneGeometry(3, 3), new THREE.MeshStandardMaterial({ map: tL, alphaTest: 0.5, side: THREE.DoubleSide }), -5, 9, -2); add(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xffaa33, emissiveIntensity: 3 }), 5, 9, -2);
          w.root.add(props); w.setTimeStage(stage.stage); for (let i = 0; i < (night ? 3 : 1); i++) { w.updateStill(c, 1); draw(); }
          const ref = draw(), refP = [patch(ref, 10, 11), patch(ref, 20, 11), patch(ref, 5, 16), patch(ref, 22, 16)]; if (night) ok(refP[0]! > refP[1]! + 10, id + ' ref occ ' + refP[0] + ' vs ' + refP[1]);
          mounted.push({ id, dis, env, night, c, draw, rt, w, props, tP, tL, refP });
        }
        let cSnap: ReturnType<typeof snap> | null = null;
        for (let cyc = 1; cyc <= 2; cyc++) {
          const lost = ev(r.domElement, 'webglcontextlost'), restored = ev(r.domElement, 'webglcontextrestored'), ext = gl.getExtension('WEBGL_lose_context')!;
          for (const m of mounted) if (m.dis) m.w.atmosphere?.setEnabled(false); ext.loseContext(); await lost; await wait(10); ext.restoreContext(); await restored; await wait(10); for (const m of mounted) if (m.dis) m.w.atmosphere?.setEnabled(true);
          for (const m of mounted) {
            while (gl.getError() !== 0) {} let drawErrs = 0, tdErrs = 0, uploads = 0;
            const oDraw = gl.drawElements.bind(gl), oDel = delFns.map((k) => [k, (gl as any)[k].bind(gl)] as const);
            for (const [k, fn] of oDel) (gl as any)[k] = (...a: any[]) => { const out = fn(...a); if (gl.getError()) tdErrs++; return out; }; gl.drawElements = (...a: any[]) => { const out = oDraw(...a); if (gl.getError()) drawErrs++; return out; };
            for (let i = 0; i < (m.night ? 3 : 1); i++) { m.w.updateStill(m.c, 1); m.draw(); } const px = m.draw(); gl.drawElements = oDraw; for (const [k, fn] of oDel) (gl as any)[k] = fn;
            eq(drawErrs, 0, m.id + ' c' + cyc + ' drawErrs (td=' + tdErrs + ')'); eq(gl.getError(), 0, m.id + ' c' + cyc + ' postErr');
            const oS2 = gl.texSubImage2D.bind(gl), oS3 = gl.texSubImage3D.bind(gl); gl.texSubImage2D = (...a: any[]) => (uploads++, oS2(...a)); gl.texSubImage3D = (...a: any[]) => (uploads++, oS3(...a));
            const px2 = m.draw(); gl.texSubImage2D = oS2; gl.texSubImage3D = oS3; eq(uploads, 0, m.id + ' c' + cyc + ' uploads'); eq(gl.getError(), 0, m.id + ' c' + cyc + ' nextErr');
            if (m.env) for (const [l, g, e] of [['lit', patch(px, 10, 11), m.refP[0]], ['occ', patch(px, 20, 11), m.refP[1]], ['leaf', patch(px, 5, 16), m.refP[2]], ['glow', patch(px, 22, 16), m.refP[3]], ['next', patch(px2, 10, 11), m.refP[0]]] as const) ok(Math.abs(g - e) < 18, m.id + ' c' + cyc + ' ' + l + ' ' + g + ' vs ' + e);
            if (m.night) ok(patch(px, 10, 11) > patch(px, 20, 11) + 10, m.id + ' c' + cyc + ' restored occ');
          }
          const cur = snap(); if (!cSnap) cSnap = cur; else { eq(cur.t, cSnap.t, 'c' + cyc + ' textures'); eq(cur.g, cSnap.g, 'c' + cyc + ' geometries'); eq(cur.p, cSnap.p, 'c' + cyc + ' programs'); }
        }
        for (const m of mounted) { m.tP.dispose(); m.tL.dispose(); m.props.traverse((o: any) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } }); m.w.dispose(); m.rt.dispose(); }
        eq(snap().g, base.g, 'geometries released'); ok((r.info.programs ?? []).every((pr: any) => String(pr.cacheKey).startsWith('depth,')), 'no ashfox programs leaked');
        return { ok: mounted.length };
      } finally { URL.revokeObjectURL(hUrl); for (const u of urls.values()) URL.revokeObjectURL(u); r.dispose(); r.forceContextLoss(); }
    }`,
    { NOON, NIGHT, compiled, rows },
  );
  assert.equal(res.ok, rows.length);
  process.stdout.write(`worldtexturerestore: ${Date.now() - t0}ms\n`);
};

registerTest(run());
