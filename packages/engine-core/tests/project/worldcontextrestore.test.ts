import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';

/** Worlds of one renderer through two lost and restored GPU contexts, under a night lamp. */
const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.restore_fx']).three[0]!.content;
  // [id, isNight, disableAtmo, checkEnv] — point-shadow cubes (active+idle), sunVis, GI, uploads, disposal
  const rows = [
    ['disabled_lit', 1, 1, 0],
    ['enabled_lit', 1, 0, 1],
    ['enabled_idle_pool', 0, 0, 1],
  ] as const;
  const res = await runBrowserModule<{ readonly ok: number }>(
    `${threeTs}\n${THREE_TEST_PRELUDE}\n${REGIONAL_PAGE}
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    export async function run(p: any) {
      const { fetchFn, transcoder } = await regionalPage(p.fixture);
      const S = 32;
      const patch = (px: Uint8Array, [x0, y0]: number[]) => { let a = 0; for (let y = y0! - 1; y <= y0! + 1; y++) for (let x = x0! - 1; x <= x0! + 1; x++) { const i = (y * S + x) * 4; a += px[i]! + px[i + 1]! + px[i + 2]!; } return a / 27; };
      const tex = (rgba: number[]) => { const t = new THREE.DataTexture(new Uint8Array(rgba), 2, 2, THREE.RGBAFormat); return ((t.colorSpace = THREE.SRGBColorSpace), (t.needsUpdate = true), t); };
      const ev = (el: EventTarget, t: string) => new Promise<void>((res) => el.addEventListener(t, (e) => { if (t === 'webglcontextlost') e.preventDefault(); res(); }, { once: true }));
      const r = new THREE.WebGLRenderer({ alpha: false, antialias: false, preserveDrawingBuffer: true }), gl = r.getContext() as WebGL2RenderingContext;
      r.setSize(S, S, false); r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap;
      // A lamp's shadow cube is filled over several frames and then fades in, which a still alone never sees.
      const settle = (w: any, c: THREE.Camera, draw: () => unknown) => { w.updateStill(c, 1); draw(); for (let i = 0; i < 8; i++) { w.update(0, c); draw(); } };
      const snap = () => ({ t: r.info.memory.textures, g: r.info.memory.geometries, p: r.info.programs?.length ?? 0 }), base = snap(), delFns = ['deleteFramebuffer', 'deleteTexture', 'deleteBuffer', 'deleteVertexArray'] as const, mounted: any[] = [];
      try {
        for (const [id, night, dis, env] of p.rows) {
          const s = new THREE.Scene(), c = new THREE.PerspectiveCamera(50, 1, 0.25, 4000); c.position.set(48, 30, 60); c.lookAt(0, 10, 0);
          const draw = () => { const px = new Uint8Array(S * S * 4); return (r.render(s, c), gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px), px); };
          const rt = createAshfoxRuntime({ scene: s, renderer: r, fetchFn });
          // One lamp light lights the receiver and keeps the shaders, which every restore compiles anew, short.
          const w = await rt.loadWorld('current.json', { camera: c, quality: 'balanced', transcoder, lighting: { maxLights: 1 } });
          await w.streamAround(c);
          // The camera looks down on a floating receiver under a night lamp of the world.
          w.setTimeStage('night');
          // The highest lamp, so that the receiver under it stands clear of the ground.
          const lamp = new THREE.Vector3(...w.getActiveNightLights().map((l: any) => l.position).sort((a: number[], b: number[]) => b[1]! - a[1]!)[0]);
          c.position.set(lamp.x, lamp.y + 4, lamp.z + 5); c.lookAt(lamp.x, lamp.y - 2, lamp.z); c.updateMatrixWorld(true);
          await w.streamAround(c);
          // Every restore compiles each program anew, so of the world only its ground is drawn.
          const hidden: any[] = [];
          w.root.traverse((o: any) => { if (o.isMesh && !o.name.startsWith('ashfox') && o.material.name !== 'world_voxel_terrain_pbr') { o.visible = false; hidden.push(o); } });
          const props = new THREE.Group(), tP = tex([220,180,140,255,235,200,160,255,210,170,130,255,225,190,150,255]), tL = tex([40,160,50,255,40,160,50,255,40,160,50,255,40,160,50,255]);
          const add = (g: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number, cs = false, rs = false, rx = 0) => { const o = new THREE.Mesh(g, m); o.position.set(lamp.x + x, lamp.y + y, lamp.z + z); o.rotation.x = rx; o.castShadow = cs; o.receiveShadow = rs; props.add(o); };
          add(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xffffff, map: tP, roughness: 0.9 }), 0, -2.5, 0, false, true, -Math.PI / 2);
          add(new THREE.BoxGeometry(0.8, 0.3, 2), new THREE.MeshStandardMaterial({ color: 0x222222 }), 0.9, -1.2, 0, true);
          add(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ map: tL, alphaTest: 0.5, side: THREE.DoubleSide }), -2.2, -1.8, 1);
          add(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xffaa33, emissiveIntensity: 2 }), 0, -2, 2);
          w.root.add(props);
          w.setTimeStage(night ? 'night' : 'noon');
          // Screen places of a lit and a shadowed point of the receiver, the leaf and the glow.
          const spots = [[-1.2, -2.5, 0], [1.9, -2.5, 0], [-2.2, -1.8, 1], [0, -1.75, 2]].map(([x, y, z]) => {
            const at = new THREE.Vector3(lamp.x + x!, lamp.y + y!, lamp.z + z!).project(c);
            return [Math.round((at.x * 0.5 + 0.5) * (S - 1)), Math.round((at.y * 0.5 + 0.5) * (S - 1))];
          });
          settle(w, c, draw);
          const ref = draw(), refP = spots.map((at) => patch(ref, at)); if (night) ok(refP[0]! > refP[1]! + 10, id + ' ref occ ' + refP[0] + ' vs ' + refP[1]);
          mounted.push({ id, dis, env, night, c, draw, rt, w, props, tP, tL, refP, spots, hidden });
        }
        let cSnap: ReturnType<typeof snap> | null = null;
        for (let cyc = 1; cyc <= 2; cyc++) {
          const lost = ev(r.domElement, 'webglcontextlost'), restored = ev(r.domElement, 'webglcontextrestored'), ext = gl.getExtension('WEBGL_lose_context')!;
          for (const m of mounted) if (m.dis) m.w.atmosphere?.setEnabled(false); ext.loseContext(); await lost; await wait(10); ext.restoreContext(); await restored; await wait(10); for (const m of mounted) if (m.dis) m.w.atmosphere?.setEnabled(true);
          for (const m of mounted) {
            while (gl.getError() !== 0) {} let drawErrs = 0, tdErrs = 0, uploads = 0;
            const oDraw = gl.drawElements.bind(gl), oDel = delFns.map((k) => [k, (gl as any)[k].bind(gl)] as const);
            for (const [k, fn] of oDel) (gl as any)[k] = (...a: any[]) => { const out = fn(...a); if (gl.getError()) tdErrs++; return out; }; gl.drawElements = (...a: any[]) => { const out = oDraw(...a); if (gl.getError()) drawErrs++; return out; };
            settle(m.w, m.c, m.draw); const px = m.draw(); gl.drawElements = oDraw; for (const [k, fn] of oDel) (gl as any)[k] = fn;
            eq(drawErrs, 0, m.id + ' c' + cyc + ' drawErrs (td=' + tdErrs + ')'); eq(gl.getError(), 0, m.id + ' c' + cyc + ' postErr');
            const oS2 = gl.texSubImage2D.bind(gl), oS3 = gl.texSubImage3D.bind(gl); gl.texSubImage2D = (...a: any[]) => (uploads++, oS2(...a)); gl.texSubImage3D = (...a: any[]) => (uploads++, oS3(...a));
            const px2 = m.draw(); gl.texSubImage2D = oS2; gl.texSubImage3D = oS3; eq(uploads, 0, m.id + ' c' + cyc + ' uploads'); eq(gl.getError(), 0, m.id + ' c' + cyc + ' nextErr');
            if (m.env) for (const [l, g, e] of [...m.spots.map((at: number[], i: number) => ['spot ' + i, patch(px, at), m.refP[i]] as const), ['next', patch(px2, m.spots[0]), m.refP[0]] as const]) ok(Math.abs(g - e) < 18, m.id + ' c' + cyc + ' ' + l + ' ' + g + ' vs ' + e);
            if (m.night) ok(patch(px, m.spots[0]) > patch(px, m.spots[1]) + 10, m.id + ' c' + cyc + ' restored occ');
          }
          const cur = snap(); if (!cSnap) cSnap = cur; else { eq(cur.t, cSnap.t, 'c' + cyc + ' textures'); eq(cur.g, cSnap.g, 'c' + cyc + ' geometries'); eq(cur.p, cSnap.p, 'c' + cyc + ' programs'); }
        }
        // One mesh of each kind left out above, drawn once in a restored context: a building of the shared
        // texture arrays, water with its body index and a model placed by instance.
        const [first] = mounted, drawn = new Set<number>();
        [(o: any) => o.material.name === 'kiln_hall_opaque', (o: any) => o.material.name === 'world_water', (o: any) => o.isInstancedMesh && o.count > 0 && o.material.type === 'MeshStandardMaterial'].forEach((kind, i) => {
          const mesh = first.hidden.find(kind); ok(mesh, 'no mesh of kind ' + i);
          for (let at = mesh; at; at = at.parent) at.visible = true;
          mesh.frustumCulled = false; mesh.onBeforeRender = () => drawn.add(i);
        });
        first.draw(); eq(gl.getError(), 0, 'restored draw of the rest'); eq(drawn.size, 3, 'kinds drawn after restore');
        for (const m of mounted) { m.tP.dispose(); m.tL.dispose(); m.props.traverse((o: any) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } }); m.w.dispose(); m.rt.dispose(); }
        eq(snap().g, base.g, 'geometries released'); ok((r.info.programs ?? []).every((pr: any) => String(pr.cacheKey).startsWith('depth,')), 'no ashfox programs leaked');
        return { ok: mounted.length };
      } finally { r.dispose(); r.forceContextLoss(); }
    }`,
    { fixture: await regionalFixture(), rows },
  );
  assert.equal(res.ok, rows.length);
};

registerTest(run());
