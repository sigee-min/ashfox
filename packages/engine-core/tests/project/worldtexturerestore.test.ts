import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { NIGHT, NOON, compileWorldBundlePayload } from '../support/worldatmo';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.restore_fx']).three[0]!.content;
  const compiled = compileWorldBundlePayload(
    'restore_fx',
    `ashfox 1
world restore_fx {
  terrain { size = 64u; chunk_size = 64u; seed = 11; edge = ocean; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 32; elevation = 4; climate = temperate; blend = 2; }
}`,
    true,
    true,
  );
  const rows = [
    { id: 'disabled_lit', stage: 'night', disableAtmo: true, shadowedPoint: true, checkEnv: false },
    { id: 'enabled_lit', stage: 'night', disableAtmo: false, shadowedPoint: true, checkEnv: true },
    {
      id: 'enabled_idle_pool',
      stage: 'noon',
      disableAtmo: false,
      shadowedPoint: true,
      checkEnv: true,
    },
    {
      id: 'enabled_no_point',
      stage: 'noon',
      disableAtmo: false,
      shadowedPoint: false,
      checkEnv: true,
    },
    {
      id: 'disabled_no_point',
      stage: 'noon',
      disableAtmo: true,
      shadowedPoint: false,
      checkEnv: false,
    },
  ] as const;
  const t0 = Date.now();
  const res = await runBrowserModule<{ readonly results: readonly { id: string; ok: boolean }[] }>(
    `
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    export async function run(p: any) {
      await MeshoptDecoder.ready;
      const results = [];
      for (const row of p.rows) {
        const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
        const hUrl = b64Blob(p.compiled.horizonB64, 'model/gltf-binary');
        const cUrl = b64Blob(p.compiled.chunkB64, 'model/gltf-binary');
        const urlMap = new Map<string, string>([['chunks/c_0_0.glb', cUrl], ...p.compiled.textures.map(([k, b64]: [string, string]) => [k, b64Blob(b64, 'image/png')] as const)]);
        loader.manager.setURLModifier((u) => { const k = u.replace(/^.*?(chunks\\/|textures\\/)/, '$1'); return urlMap.get(u) ?? urlMap.get(k) ?? u; });
        const stage = row.stage === 'night' ? p.NIGHT : p.NOON;
        const activeLamp = row.stage === 'night' && row.shadowedPoint;
        const manifest = { ...p.compiled.manifest, horizonFile: hUrl, chunks: [p.compiled.manifest.chunks[0]], worldState: { ...p.compiled.manifest.worldState, defaultStage: stage.stage, timeStages: [p.NOON, p.NIGHT], weatherPresets: [], nightLights: row.shadowedPoint ? [{ id: 'lamp0', sourceKind: 'poi', fixture: 'street_lamp', position: [-2.5, 9, 0], color: '#ffbb66', radius: 22, intensity: 95, shadow: true }] : [] } };
        const r = new THREE.WebGLRenderer({ alpha: false, antialias: false, preserveDrawingBuffer: true });
        r.setSize(64, 64, false); r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap;
        const gl = r.getContext() as WebGL2RenderingContext;
        const s = new THREE.Scene(), c = new THREE.PerspectiveCamera(50, 1, 0.25, 4000);
        c.position.set(0, 14, 18); c.lookAt(0, 8, 0);
        const rt = createAshfoxRuntime({ scene: s, loader, renderer: r, manifest: { name: row.id, assets: [] } });
        const tex = (rgba: number[]) => { const t = new THREE.DataTexture(new Uint8Array(rgba), 2, 2, THREE.RGBAFormat); t.colorSpace = THREE.SRGBColorSpace; t.needsUpdate = true; return t; };
        const patch = (px: Uint8Array, x0: number, y0: number) => { let a = 0; for (let y = y0; y < y0 + 6; y++) for (let x = x0; x < x0 + 6; x++) { const i = (y * 64 + x) * 4; a += px[i] + px[i + 1] + px[i + 2]; } return a / (36 * 3); };
        const snap = () => ({ t: r.info.memory.textures, g: r.info.memory.geometries, p: r.info.programs?.length ?? 0 });
        const draw = () => { const px = new Uint8Array(64 * 64 * 4); r.render(s, c); gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
        const base = snap();
        try {
          const w = await rt.loadWorld('restore_fx', { camera: c, manifest, quality: 'high', streamSidecars: false, fetchFn: async (u) => new Response(new Uint8Array()) });
          await w.loadChunk(0, 0);
          const props = new THREE.Group();
          const tProp = tex([200,90,40,255, 220,120,60,255, 190,80,30,255, 210,110,50,255]);
          const tLeaf = tex([40,160,50,255, 40,160,50,255, 40,160,50,255, 40,160,50,255]);
          const floor = new THREE.Mesh(new THREE.PlaneGeometry(18, 18), new THREE.MeshStandardMaterial({ color: 0xffffff, map: tProp, roughness: 0.9 }));
          floor.rotation.x = -Math.PI / 2; floor.position.set(0, 6, 0); floor.receiveShadow = true; props.add(floor);
          const blocker = new THREE.Mesh(new THREE.BoxGeometry(1.5, 4.5, 8), new THREE.MeshStandardMaterial({ color: 0x222222 }));
          blocker.position.set(1.5, 8.2, 0); blocker.castShadow = true; blocker.receiveShadow = true; props.add(blocker);
          const leaf = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), new THREE.MeshStandardMaterial({ map: tLeaf, alphaTest: 0.5, side: THREE.DoubleSide }));
          leaf.position.set(-5, 9, -2); props.add(leaf);
          const glow = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xffaa33, emissiveIntensity: 3 }));
          glow.position.set(5, 9, -2); props.add(glow);
          w.root.add(props);
          w.setTimeStage(stage.stage);
          for (let i = 0; i < 6; i++) { w.updateStill(c, 1); draw(); }
          const refPx = draw();
          const refLit = patch(refPx, 20, 22), refOcc = patch(refPx, 40, 22), refLeaf = patch(refPx, 10, 32), refGlow = patch(refPx, 44, 32);
          if (activeLamp) ok(refLit > refOcc + 10, row.id + ' ref shadow occlusion ' + refLit + ' vs ' + refOcc);
          let cycleSnap: ReturnType<typeof snap> | null = null;
          for (let cyc = 1; cyc <= 2; cyc++) {
            const lost = new Promise<void>((res) => r.domElement.addEventListener('webglcontextlost', (e) => { e.preventDefault(); res(); }, { once: true }));
            const restored = new Promise<void>((res) => r.domElement.addEventListener('webglcontextrestored', () => res(), { once: true }));
            if (row.disableAtmo) w.atmosphere?.setEnabled(false);
            const ext = gl.getExtension('WEBGL_lose_context')!;
            ext.loseContext(); await lost; await wait(30); ext.restoreContext(); await restored; await wait(30);
            if (row.disableAtmo) w.atmosphere?.setEnabled(true);
            while (gl.getError() !== 0) {}
            let drawErrs = 0, teardownErrs = 0;
            const oDraw = gl.drawElements.bind(gl);
            const delFns = ['deleteFramebuffer', 'deleteTexture', 'deleteBuffer', 'deleteVertexArray'] as const;
            const oDel = delFns.map((k) => [k, (gl as any)[k].bind(gl)] as const);
            for (const [k, fn] of oDel) (gl as any)[k] = (...a: any[]) => { const out = fn(...a); if (gl.getError()) teardownErrs++; return out; };
            gl.drawElements = (...a: any[]) => { const out = oDraw(...a); if (gl.getError()) drawErrs++; return out; };
            for (let i = 0; i < (activeLamp ? 4 : 1); i++) { w.updateStill(c, 1); draw(); }
            const px = draw();
            gl.drawElements = oDraw;
            for (const [k, fn] of oDel) (gl as any)[k] = fn;
            eq(drawErrs, 0, row.id + ' c' + cyc + ' draw errors (teardown=' + teardownErrs + ')');
            eq(gl.getError(), 0, row.id + ' c' + cyc + ' post-draw GL error');
            let uploads = 0;
            const oS2 = gl.texSubImage2D.bind(gl), oS3 = gl.texSubImage3D.bind(gl);
            gl.texSubImage2D = (...a: any[]) => (uploads++, oS2(...a));
            gl.texSubImage3D = (...a: any[]) => (uploads++, oS3(...a));
            const px2 = draw();
            gl.texSubImage2D = oS2; gl.texSubImage3D = oS3;
            eq(uploads, 0, row.id + ' c' + cyc + ' unchanged frame uploads');
            eq(gl.getError(), 0, row.id + ' c' + cyc + ' next frame GL error');
            if (row.checkEnv) {
              for (const [label, got, exp] of [['lit', patch(px, 20, 22), refLit], ['occ', patch(px, 40, 22), refOcc], ['leaf', patch(px, 10, 32), refLeaf], ['glow', patch(px, 44, 32), refGlow], ['next', patch(px2, 20, 22), refLit]] as const) {
                ok(Math.abs(got - exp) < 18, row.id + ' c' + cyc + ' ' + label + ' ' + got + ' vs ' + exp);
              }
            }
            if (activeLamp) ok(patch(px, 20, 22) > patch(px, 40, 22) + 10, row.id + ' c' + cyc + ' restored occlusion');
            const cur = snap();
            if (!cycleSnap) cycleSnap = cur;
            else { eq(cur.t, cycleSnap.t, row.id + ' stable textures'); eq(cur.g, cycleSnap.g, row.id + ' stable geometries'); eq(cur.p, cycleSnap.p, row.id + ' stable programs'); }
          }
          tProp.dispose(); tLeaf.dispose();
          props.traverse((o: any) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } });
          w.dispose(); rt.dispose();
          eq(snap().g, base.g, row.id + ' geometries released');
          ok((r.info.programs ?? []).every((p: any) => String(p.cacheKey).startsWith('depth,')), row.id + ' no ashfox programs leaked');
          results.push({ id: row.id, ok: true });
        } finally {
          URL.revokeObjectURL(hUrl); for (const u of urlMap.values()) URL.revokeObjectURL(u);
          r.dispose(); r.forceContextLoss();
        }
      }
      return { results };
    }
    `,
    { NOON, NIGHT, compiled, rows },
  );
  assert.equal(res.results.length, rows.length);
  for (const r of res.results) assert.equal(r.ok, true, r.id);
  process.stdout.write(`worldtexturerestore: ${Date.now() - t0}ms\n`);
};

registerTest(run());
