import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';

const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.restore_fx']).three[0]!.content;
  // [id, isNight, disableAtmo, checkEnv] — point-shadow cubes (active+idle), sunVis, GI, uploads, disposal
  const rows = [
    ['disabled_lit', 1, 1, 0],
    ['enabled_lit', 1, 0, 1],
    ['enabled_idle_pool', 0, 0, 1],
  ] as const;
  const t0 = Date.now();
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
      const snap = () => ({ t: r.info.memory.textures, g: r.info.memory.geometries, p: r.info.programs?.length ?? 0 }), base = snap(), delFns = ['deleteFramebuffer', 'deleteTexture', 'deleteBuffer', 'deleteVertexArray'] as const, mounted: any[] = [];
      try {
        for (const [id, night, dis, env] of p.rows) {
          const s = new THREE.Scene(), c = new THREE.PerspectiveCamera(50, 1, 0.25, 4000); c.position.set(48, 30, 60); c.lookAt(0, 10, 0);
          const draw = () => { const px = new Uint8Array(S * S * 4); return (r.render(s, c), gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px), px); };
          const rt = createAshfoxRuntime({ scene: s, renderer: r, fetchFn });
          // Two lamp lights light the receiver and keep the shaders, which every restore compiles anew, short.
          const w = await rt.loadWorld('current.json', { camera: c, quality: 'balanced', transcoder, lighting: { maxLights: 2 } });
          await w.streamAround(c);
          // The camera looks down on a floating receiver under a night lamp of the world.
          w.setTimeStage('night');
          // The highest lamp, so that the receiver under it stands clear of the ground.
          const lamp = new THREE.Vector3(...w.getActiveNightLights().map((l: any) => l.position).sort((a: number[], b: number[]) => b[1]! - a[1]!)[0]);
          c.position.set(lamp.x, lamp.y + 4, lamp.z + 5); c.lookAt(lamp.x, lamp.y - 2, lamp.z); c.updateMatrixWorld(true);
          await w.streamAround(c);
          const props = new THREE.Group(), tP = tex([200,90,40,255,220,120,60,255,190,80,30,255,210,110,50,255]), tL = tex([40,160,50,255,40,160,50,255,40,160,50,255,40,160,50,255]);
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
          for (let i = 0; i < (night ? 3 : 1); i++) { w.updateStill(c, 1); draw(); }
          const ref = draw(), refP = spots.map((at) => patch(ref, at)); if (night) ok(refP[0]! > refP[1]! + 10, id + ' ref occ ' + refP[0] + ' vs ' + refP[1]);
          mounted.push({ id, dis, env, night, c, draw, rt, w, props, tP, tL, refP, spots });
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
            if (m.env) for (const [l, g, e] of [...m.spots.map((at: number[], i: number) => ['spot ' + i, patch(px, at), m.refP[i]] as const), ['next', patch(px2, m.spots[0]), m.refP[0]] as const]) ok(Math.abs(g - e) < 18, m.id + ' c' + cyc + ' ' + l + ' ' + g + ' vs ' + e);
            if (m.night) ok(patch(px, m.spots[0]) > patch(px, m.spots[1]) + 10, m.id + ' c' + cyc + ' restored occ');
          }
          const cur = snap(); if (!cSnap) cSnap = cur; else { eq(cur.t, cSnap.t, 'c' + cyc + ' textures'); eq(cur.g, cSnap.g, 'c' + cyc + ' geometries'); eq(cur.p, cSnap.p, 'c' + cyc + ' programs'); }
        }
        for (const m of mounted) { m.tP.dispose(); m.tL.dispose(); m.props.traverse((o: any) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } }); m.w.dispose(); m.rt.dispose(); }
        eq(snap().g, base.g, 'geometries released'); ok((r.info.programs ?? []).every((pr: any) => String(pr.cacheKey).startsWith('depth,')), 'no ashfox programs leaked');
        return { ok: mounted.length };
      } finally { r.dispose(); r.forceContextLoss(); }
    }`,
    { fixture: await regionalFixture(), rows },
  );
  process.stdout.write(`TMPT rows ${Date.now() - t0}\n`);
  // The uploads alone, on their own page: they need no world, and each evaluation has its own two minutes.
  const uploads = await runBrowserModule<{ readonly ok: number }>(
    `${threeTs}\n${THREE_TEST_PRELUDE}
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    export async function run() {
      const S = 32;
      const ev = (el: EventTarget, t: string) => new Promise<void>((res) => el.addEventListener(t, (e) => { if (t === 'webglcontextlost') e.preventDefault(); res(); }, { once: true }));
      const r = new THREE.WebGLRenderer({ alpha: false, antialias: false, preserveDrawingBuffer: true }), gl = r.getContext() as WebGL2RenderingContext;
      r.setSize(S, S, false); r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap;
      try {
        // three uploads its own lighting table at the first standard material: have that done before the unpack state is watched.
        r.render(new THREE.Scene().add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial())), new THREE.PerspectiveCamera());
        // Direct texSubImage3D tiled upload, seam/corner/mip, UNPACK restore, slot detach, key separation, bitmap ownership.
        const px2x2 = new Uint8ClampedArray([255,0,0,0, 0,255,0,255, 10,20,30,1, 40,50,60,255, 0,0,255,255, 255,255,0,255, 90,175,240,0, 128,200,255,1]);
        const bmp = await createImageBitmap(new ImageData(px2x2, 4, 2), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        let bmpCloses = 0; const origClose = bmp.close.bind(bmp); bmp.close = () => { bmpCloses++; origClose(); };
        const aMap = new THREE.Texture(bmp); aMap.needsUpdate = true; aMap.flipY = false;
        const aNorm = new THREE.Texture(bmp); aNorm.needsUpdate = true; aNorm.flipY = false;
        const mOwner = new THREE.MeshStandardMaterial({ map: aMap, roughnessMap: aMap, metalnessMap: aMap, normalMap: aNorm });
        mOwner.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, pomDepthM: [0.03, 0.03] };
        const mProt = new THREE.MeshStandardMaterial({ map: aMap });
        const tr = new THREE.Group(); const tm = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mOwner); const pm = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mProt);
        pm.visible = false; tr.add(tm, pm);
        const ts = new THREE.Scene(); ts.add(tr); const tc = new THREE.PerspectiveCamera(50, 1, 0.1, 10); tc.position.z = 3;
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2); gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 7); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 3);
        let sub3Depth = 0, full2d = 0; const wS2 = gl.texSubImage2D.bind(gl), wI2 = gl.texImage2D.bind(gl), wS3 = gl.texSubImage3D.bind(gl);
        gl.texSubImage2D = (...a: any[]) => { if (a[4] === 4 || a[5] === 4) full2d++; return wS2(...a); };
        gl.texImage2D = (...a: any[]) => { if (a[3] === 4 || a[4] === 4) full2d++; return wI2(...a); };
        gl.texSubImage3D = (...a: any[]) => { if (a[7] === 1) sub3Depth++; return wS3(...a); };
        bindWorldRootPom(tr, tr, { quality: 'high' });
        const tMat = tm.material as THREE.MeshStandardMaterial;
        eq(tMat.map, null, 'map detached'); eq(tMat.roughnessMap, null, 'rough detached'); eq(tMat.metalnessMap, null, 'metal detached'); eq(tMat.normalMap, null, 'norm detached');
        r.render(ts, tc);
        gl.texSubImage2D = wS2; gl.texImage2D = wI2; gl.texSubImage3D = wS3;
        eq(full2d, 0, 'zero full 2D terrain uploads'); ok(sub3Depth >= 6, 'depth=1 layer uploads ' + sub3Depth);
        eq(gl.getParameter(gl.UNPACK_ALIGNMENT), 2, 'align restored'); eq(gl.getParameter(gl.UNPACK_ROW_LENGTH), 7, 'rowLen restored'); eq(gl.getParameter(gl.UNPACK_SKIP_PIXELS), 3, 'skipPx restored');
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4); gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        const uh = threeAdapter().materialHooks.createArrayTexture(2, 2, false), ut0 = gl.createTexture()!, ut1 = gl.createTexture()!, uSpec = { source: { data: new Uint8Array(32), width: 4, height: 2 }, srcWidth: 4, srcHeight: 2, cols: 2, rows: 1, tilePx: 2, layerCount: 2, srgb: false, flipY: false, premultiplyAlpha: false, unpackAlignment: 1, version: 'u1' };
        uh.upload(r, uSpec); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, ut0); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, ut1); uh.upload(r, { ...uSpec, version: 'u2' });
        eq(gl.getParameter(gl.ACTIVE_TEXTURE), gl.TEXTURE1, 'activeTex preserved'); eq(gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY), ut1, 'unit1 array preserved'); gl.activeTexture(gl.TEXTURE0); eq(gl.getParameter(gl.TEXTURE_BINDING_2D_ARRAY), ut0, 'unit0 array preserved'); gl.bindTexture(gl.TEXTURE_2D_ARRAY, null); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, null); gl.activeTexture(gl.TEXTURE0); gl.deleteTexture(ut0); gl.deleteTexture(ut1); uh.dispose();
        const nArr = (tr.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).get('terrain_normal|2|2|2|0')!;
        const nGl = (r.properties.get(nArr) as { __webglTexture: WebGLTexture }).__webglTexture;
        const fbo = gl.createFramebuffer()!; gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); const sample = new Uint8Array(4);
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, nGl, 0, 0); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample); eq(Array.from(sample).join(','), '255,0,0,0', 'layer0 corner alpha0');
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, nGl, 0, 1); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample); eq(Array.from(sample).join(','), '10,20,30,1', 'layer1 corner seam');
        gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample); eq(Array.from(sample).join(','), '128,200,255,1', 'layer1 far corner');
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, nGl, 1, 0); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample); ok(sample[0]! > 80 && sample[1]! > 80 && sample[2]! > 30, 'layer0 mip1 generated ' + Array.from(sample).join(','));
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(fbo);
        const flipped = new THREE.Texture(bmp); flipped.flipY = true;
        const mFlip = new THREE.MeshStandardMaterial({ map: flipped }); mFlip.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, pomDepthM: [0.03, 0.03] };
        const fr = new THREE.Group().add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mFlip)); bindWorldRootPom(fr, tr, { quality: 'high' });
        ok((tr.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).size >= 4, 'key separation for flipY');
        eq(bmpCloses, 0, 'borrowed bitmap never closed');
        // Leaf block & scatter grid reuse the terrain array slots and detach all 2D atlas bindings.
        const lm = new THREE.MeshStandardMaterial({ name: 'world_leaf_block', map: aMap, roughnessMap: aMap, metalnessMap: aMap, aoMap: aMap, alphaTest: 0.5 });
        const sm = new THREE.MeshStandardMaterial({ name: 'world_scatter_emissive', map: aMap, roughnessMap: aMap, metalnessMap: aMap, normalMap: aNorm, emissiveMap: aMap, emissive: 0xffffff });
        sm.userData.ashfoxScatterGrid = { source: [2, 1], packed: [2, 1], slots: [0, 1] };
        const lr = new THREE.Group().add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), lm), new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sm));
        let ext2d = 0; const eS2 = gl.texSubImage2D.bind(gl), eI2 = gl.texImage2D.bind(gl);
        gl.texSubImage2D = (...a: any[]) => { if (a[4] === 4 || a[5] === 4) ext2d++; return eS2(...a); };
        gl.texImage2D = (...a: any[]) => { if (a[3] === 4 || a[4] === 4) ext2d++; return eI2(...a); };
        bindWorldRootPom(lr, tr, { quality: 'high' });
        for (const [tag, mat] of [['leaf', lm], ['scatter', sm]] as const) {
          for (const sl of ['map', 'roughnessMap', 'metalnessMap', 'normalMap', 'aoMap', 'emissiveMap'] as const) eq(mat[sl], null, tag + '.' + sl + ' detached');
        }
        while (gl.getError() !== 0) {}
        const ls = new THREE.Scene().add(lr, new THREE.DirectionalLight(0xffffff, 2)); r.render(ls, tc);
        gl.texSubImage2D = eS2; gl.texImage2D = eI2; eq(ext2d, 0, 'zero leaf/scatter 2D uploads'); eq(gl.getError(), 0, 'leaf/scatter glError');
        // world_voxel_terrain_pbr with std.normalMap === null must still apply ud.__ashfoxNormalTex.
        const renderNorm = async (rgba: number[]) => {
          const nb = new THREE.DataTexture(new Uint8Array(rgba), 4, 2); nb.needsUpdate = true; nb.flipY = false;
          const bb = new THREE.DataTexture(new Uint8Array(32).fill(200), 4, 2); bb.needsUpdate = true; bb.flipY = false;
          const tm2 = new THREE.MeshStandardMaterial({ name: 'world_voxel_terrain_pbr', map: bb });
          tm2.userData.__ashfoxNormalTex = nb; tm2.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, pomDepthM: [0.03, 0.03] };
          const g2 = new THREE.Group().add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), tm2)); bindWorldRootPom(g2, g2, { quality: 'high' });
          const sc2 = new THREE.Scene(), dl = new THREE.DirectionalLight(0xffffff, 3); dl.position.set(2, 0, 1); sc2.add(g2, dl);
          r.render(sc2, tc); const p = new Uint8Array(S * S * 4); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, p);
          for (const t of (g2.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).values()) t.dispose();
          nb.dispose(); bb.dispose(); ((g2.children[0] as THREE.Mesh).material as THREE.Material).dispose(); (g2.children[0] as THREE.Mesh).geometry.dispose();
          return p[(16 * S + 16) * 4]! + p[(16 * S + 16) * 4 + 1]! + p[(16 * S + 16) * 4 + 2]!;
        };
        const flatL = await renderNorm(Array.from({ length: 8 }, () => [128, 128, 255, 255]).flat());
        const tiltL = await renderNorm(Array.from({ length: 8 }, () => [255, 128, 128, 255]).flat());
        ok(Math.abs(tiltL - flatL) > 5, 'normalUri must perturb terrain lighting: ' + flatL + ' vs ' + tiltL);
        // Emissive array parity: preserves emissiveMap UV transform + sRGB decode + intensity=0 zero.
        const emMap = new THREE.DataTexture(new Uint8Array([88,88,88,255, 88,88,88,255, 255,255,255,255, 255,255,255,255, 88,88,88,255, 88,88,88,255, 255,255,255,255, 255,255,255,255]), 4, 2); emMap.colorSpace = THREE.SRGBColorSpace; emMap.flipY = false; emMap.needsUpdate = true;
        const emTx = emMap.clone(); emTx.repeat.set(0, 0); emTx.offset.set(0.25, 0.5); emTx.needsUpdate = true;
        const emSrc = new THREE.MeshStandardMaterial({ name: 'world_scatter_emissive', color: 0x000000, map: emMap, emissive: 0xffffff, emissiveMap: emTx, emissiveIntensity: 1 }); emSrc.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, pomDepthM: [0.03, 0.03], scatter: true, uvScale: 1, emissiveLayers: [{ layer: 1, role: 'w', rgb: [1, 1, 1], intensity: 2 }] };
        const emGeo = new THREE.PlaneGeometry(2, 2); const emUv = emGeo.getAttribute('uv'); for (let i = 0; i < emUv.count; i++) emUv.setX(i, 0.55 + emUv.getX(i) * 0.4);
        const emGrp = new THREE.Group().add(new THREE.Mesh(emGeo, emSrc)); bindWorldRootPom(emGrp, emGrp, { quality: 'high' }); const emMat = (emGrp.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial, emSc = new THREE.Scene().add(emGrp), ep = new Uint8Array(S * S * 4);
        r.render(emSc, tc); gl.readPixels(16, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, ep); ok(Math.abs(ep[0]! - 88) <= 4, 'emissive parity sRGB ' + ep[0]);
        emMat.emissiveIntensity = 0; r.render(emSc, tc); gl.readPixels(16, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, ep); eq(ep[0]! + ep[1]! + ep[2]!, 0, 'emissive intensity=0');
        for (const t of (emGrp.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).values()) t.dispose(); emGeo.dispose(); emMat.dispose(); emMap.dispose(); emTx.dispose();
        lm.dispose(); sm.dispose(); lr.children.forEach((o: any) => o.geometry?.dispose());
        for (const t of (tr.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).values()) t.dispose();
        tm.geometry.dispose(); pm.geometry.dispose(); tMat.dispose(); mProt.dispose(); aMap.dispose(); aNorm.dispose(); flipped.dispose();
        (fr.children[0] as THREE.Mesh).geometry.dispose(); ((fr.children[0] as THREE.Mesh).material as THREE.Material).dispose();
        eq(bmpCloses, 0, 'borrowed bitmap still open after dispose'); origClose();
        // Bounded per-renderer reload recovery, error reporting, dual-renderer mid-flight dispose, layer/mip parity, and listener/bitmap balance.
        const oFetch = globalThis.fetch, oCib = globalThis.createImageBitmap, prevCache = THREE.Cache.enabled;
        THREE.Cache.enabled = false;
        const dualPx = new Uint8ClampedArray([255,0,0,255, 0,255,0,255, 10,20,30,255, 40,50,60,255, 0,0,255,255, 255,255,0,255, 90,175,240,255, 128,200,255,255]);
        const cv = new OffscreenCanvas(4, 2); cv.getContext('2d')!.putImageData(new ImageData(dualPx, 4, 2), 0, 0);
        const atlasBytes = new Uint8Array(await (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer());
        const mkSlot = async (uri: string) => {
          const b0 = await oCib(new Blob([atlasBytes], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
          let p: any; const parser: any = { options: { manager: new THREE.LoadingManager(), path: '' }, textureLoader: Object.assign(new THREE.ImageBitmapLoader(), { isImageBitmapLoader: true }), json: { textures: [{ source: 0 }], images: [{ uri }], samplers: [] }, parse: (d: any) => d({}), loadTextureImage: async () => { const t = new THREE.Texture(b0); return ((t.flipY = false), (t.needsUpdate = true), t); } };
          registerSharedTextures({ register: (fn: any) => { p = fn(parser); }, loadAsync: async () => ({}) });
          const lt: THREE.Texture = await p.loadTexture(0), mat = new THREE.MeshStandardMaterial({ map: lt });
          mat.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, pomDepthM: [0.03, 0.03] };
          const grp = new THREE.Group().add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat)), sc = new THREE.Scene().add(grp);
          return { lt, grp, sc, mat, dispose: () => { for (const t of (grp.userData.__ashfoxArrCache?.values() ?? []) as Iterable<THREE.Texture>) t.dispose(); (grp.children[0] as THREE.Mesh).geometry.dispose(); ((grp.children[0] as THREE.Mesh).material as THREE.Material).dispose(); lt.dispose(); } };
        };
        const loseRestore = async (ren: THREE.WebGLRenderer) => { const g = ren.getContext() as WebGL2RenderingContext, l = ev(ren.domElement, 'webglcontextlost'), re = ev(ren.domElement, 'webglcontextrestored'), ex = g.getExtension('WEBGL_lose_context')!; ex.loseContext(); await l; await wait(5); ex.restoreContext(); await re; await wait(10); };
        let bmpOpen = 0, bmpClosed = 0;
        const wrapCib = (fail: () => boolean) => (async (src: any, o?: any) => { if (fail()) throw new Error('decode fail'); const b = await oCib(src, o); bmpOpen++; const cl = b.close.bind(b); b.close = () => { bmpClosed++; cl(); }; return b; }) as typeof createImageBitmap;
        try {
          for (const [mode, draws] of [['http404', 120], ['http404', 600], ['rejectFetch', 120], ['rejectFetch', 600], ['badDecode', 120], ['badDecode', 600]] as const) {
            let attempts = 0, unhandled = 0, reported = 0, failDec = false;
            const onU = (e: PromiseRejectionEvent) => { e.preventDefault(); unhandled++; }, onE = (e: ErrorEvent) => { e.preventDefault(); reported++; };
            globalThis.addEventListener('unhandledrejection', onU); globalThis.addEventListener('error', onE);
            globalThis.fetch = (async (u: any) => { if (!String(u).startsWith('https://ashfox.invalid/')) return oFetch(u); attempts++; if (mode === 'http404') return new Response(null, { status: 404 }); if (mode === 'rejectFetch') throw new TypeError('net fail'); return new Response(atlasBytes, { status: 200, headers: { 'content-type': 'image/png' } }); }) as typeof fetch;
            globalThis.createImageBitmap = wrapCib(() => failDec && mode === 'badDecode');
            const rr = new THREE.WebGLRenderer({ antialias: false }), sl = await mkSlot('https://ashfox.invalid/' + mode + '_' + draws + '.png');
            rr.setSize(16, 16, false); bindWorldRootPom(sl.grp, sl.grp, { quality: 'high' }); rr.render(sl.sc, tc); eq(sl.lt.image, null, mode + ' released');
            failDec = true; await loseRestore(rr);
            for (let i = 0; i < draws; i++) { rr.render(sl.sc, tc); if ((i & 31) === 31) await wait(0); }
            await wait(15); eq(attempts, 1, mode + '@' + draws + ' bounded attempts'); eq(reported, 1, mode + '@' + draws + ' reported'); eq(unhandled, 0, mode + '@' + draws + ' unhandled');
            if (mode === 'http404' && draws === 120) { globalThis.fetch = (async (u: any) => (String(u).startsWith('https://ashfox.invalid/') ? (attempts++, new Response(atlasBytes, { status: 200, headers: { 'content-type': 'image/png' } })) : oFetch(u))) as typeof fetch; await loseRestore(rr); await wait(15); eq(attempts, 2, 'reactivated on new gen'); ok(Boolean((rr.properties.get([...sl.grp.userData.__ashfoxArrCache.values()][0]) as any).__webglTexture), 'recovered after reactivation'); }
            sl.dispose(); rr.dispose(); rr.forceContextLoss(); globalThis.removeEventListener('unhandledrejection', onU); globalThis.removeEventListener('error', onE);
          }
          // Dual-renderer simultaneous restore: dispose r1 mid-flight, recover r2 with pixel+mip parity, balanced ownership & listeners.
          let gate!: () => void, gating = false, dualFetches = 0, staleSub3 = 0, liveL = 0;
          const gateP = new Promise<void>((res) => { gate = res; });
          const r1 = new THREE.WebGLRenderer({ antialias: false }), r2 = new THREE.WebGLRenderer({ antialias: false }); r1.setSize(16, 16, false); r2.setSize(16, 16, false);
          for (const ren of [r1, r2]) { const d = ren.domElement, add = d.addEventListener.bind(d), rem = d.removeEventListener.bind(d); d.addEventListener = ((t: any, l: any, o: any) => { if (t === 'webglcontextlost' || t === 'webglcontextrestored') liveL++; return add(t, l, o); }) as any; d.removeEventListener = ((t: any, l: any, o: any) => { if (t === 'webglcontextlost' || t === 'webglcontextrestored') liveL--; return rem(t, l, o); }) as any; }
          globalThis.fetch = (async (u: any) => { if (!String(u).startsWith('https://ashfox.invalid/')) return oFetch(u); if (gating) { dualFetches++; await gateP; } return new Response(atlasBytes, { status: 200, headers: { 'content-type': 'image/png' } }); }) as typeof fetch;
          globalThis.createImageBitmap = wrapCib(() => false);
          const dual = await mkSlot('https://ashfox.invalid/dual.png'); bindWorldRootPom(dual.grp, dual.grp, { quality: 'high' });
          r1.render(dual.sc, tc); r2.render(dual.sc, tc); eq(dual.lt.image, null, 'dual released'); await wait(20);
          gating = true;
          const g1 = r1.getContext() as WebGL2RenderingContext, g2 = r2.getContext() as WebGL2RenderingContext, oSub1 = g1.texSubImage3D.bind(g1);
          g1.texSubImage3D = (...a: any[]) => (staleSub3++, oSub1(...a));
          const [l1, re1, l2, re2] = [ev(r1.domElement, 'webglcontextlost'), ev(r1.domElement, 'webglcontextrestored'), ev(r2.domElement, 'webglcontextlost'), ev(r2.domElement, 'webglcontextrestored')];
          const ex1 = g1.getExtension('WEBGL_lose_context')!, ex2 = g2.getExtension('WEBGL_lose_context')!;
          ex1.loseContext(); ex2.loseContext(); await Promise.all([l1, l2]); await wait(5);
          ex1.restoreContext(); ex2.restoreContext(); await Promise.all([re1, re2]); await wait(10);
          eq(dualFetches, 1, 'coalesced dual fetch'); r1.dispose(); gate(); await wait(30);
          eq(staleSub3, 0, 'zero stale uploads to disposed r1');
          const dArr = [...dual.grp.userData.__ashfoxArrCache.values()][0] as THREE.DataArrayTexture, dGl = (r2.properties.get(dArr) as { __webglTexture: WebGLTexture }).__webglTexture;
          const dFbo = g2.createFramebuffer()!, dPx = new Uint8Array(4); g2.bindFramebuffer(g2.FRAMEBUFFER, dFbo);
          g2.framebufferTextureLayer(g2.FRAMEBUFFER, g2.COLOR_ATTACHMENT0, dGl, 0, 0); g2.readPixels(0, 0, 1, 1, g2.RGBA, g2.UNSIGNED_BYTE, dPx); eq(Array.from(dPx).join(','), '255,0,0,255', 'dual layer0 px');
          g2.framebufferTextureLayer(g2.FRAMEBUFFER, g2.COLOR_ATTACHMENT0, dGl, 0, 1); g2.readPixels(0, 0, 1, 1, g2.RGBA, g2.UNSIGNED_BYTE, dPx); eq(Array.from(dPx).join(','), '10,20,30,255', 'dual layer1 seam');
          g2.readPixels(1, 1, 1, 1, g2.RGBA, g2.UNSIGNED_BYTE, dPx); eq(Array.from(dPx).join(','), '128,200,255,255', 'dual layer1 far');
          g2.framebufferTextureLayer(g2.FRAMEBUFFER, g2.COLOR_ATTACHMENT0, dGl, 1, 0); g2.readPixels(0, 0, 1, 1, g2.RGBA, g2.UNSIGNED_BYTE, dPx); ok(dPx[0]! > 80 && dPx[1]! > 80 && dPx[2]! > 30, 'dual mip1 ' + Array.from(dPx).join(','));
          g2.bindFramebuffer(g2.FRAMEBUFFER, null); g2.deleteFramebuffer(dFbo);
          const beforeSwap = liveL; for (let i = 0; i < 4; i++) { const sw = await mkSlot('https://ashfox.invalid/swap_' + i + '.png'); bindWorldRootPom(sw.grp, sw.grp, { quality: 'high' }); r2.render(sw.sc, tc); sw.dispose(); }
          eq(liveL, beforeSwap, 'zero listener growth across slot swaps');
          dual.dispose(); r2.dispose(); r2.forceContextLoss(); r1.forceContextLoss(); eq(bmpClosed, bmpOpen, 'balanced reloaded bitmap closes');
        } finally { globalThis.fetch = oFetch; globalThis.createImageBitmap = oCib; THREE.Cache.enabled = prevCache; }
        return { ok: 1 };
      } finally { r.dispose(); r.forceContextLoss(); }
    }`,
    {},
  );
  process.stdout.write(`TMPT uploads ${Date.now() - t0}\n`);
  const split = await runBrowserModule<{ readonly ok: number }>(
    `import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { bindWorldRootPom, createSha256, getSharedTextureKey, getTextureReloadDescriptor, hasSharedTextureSource, openWorldDelivery, registerSharedTextures, releaseSharedTextures } from './packages/library/sdk/three/adapters/v185';
    import { WORLD_DELIVERY_FORMAT, WORLD_DELIVERY_VERSION, worldDeliveryGenerationPayload, worldDeliveryPartPath } from './packages/library/sdk/spec/worldDelivery';
    import { loadGlbFromCache } from './packages/render-core/src/glbCache';
    ${THREE_TEST_PRELUDE}
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms)), sha = (b: Uint8Array) => { const h = createSha256(); return (h.update(b), h.digestHex()); };
    const png = async (px: number[]) => { const c = new OffscreenCanvas(4, 2); c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px), 4, 2), 0, 0); return new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer()); };
    const mkGlb = () => {
      const jb = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 0, TEXCOORD_0: 1 }, material: 0 }] }], materials: [{ name: 'world_voxel_terrain_pbr', pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, extras: { ashfoxTerrainArray: { cols: 2, rows: 1, tilePx: 2, layerCount: 2, pomDepthM: [0.03, 0.03], normalUri: 'textures/n.png' } } }], textures: [{ source: 0, sampler: 0 }], images: [{ uri: 'textures/b.png' }], samplers: [{ magFilter: 9728, minFilter: 9987, wrapS: 10497, wrapT: 10497 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0,0,1], max: [1,1,1] }, { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2', min: [0,0], max: [1,1] }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 }], buffers: [{ byteLength: 60 }] }));
      const jp = (4 - (jb.length % 4)) % 4, jl = jb.length + jp, out = new Uint8Array(12 + 8 + jl + 8 + 60), dv = new DataView(out.buffer);
      dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true); dv.setUint32(12, jl, true); dv.setUint32(16, 0x4e4f534a, true);
      out.set(jb, 20); out.fill(0x20, 20 + jb.length, 20 + jl); dv.setUint32(20 + jl, 60, true); dv.setUint32(24 + jl, 0x004e4942, true); return (new Float32Array(out.buffer, 28 + jl, 9).set([0,0,1, 1,0,1, 0,1,1]), out);
    };
    const mkSplit = (id: string, entries: readonly (readonly [string, Uint8Array, string])[]) => {
      const files: any[] = [], map = new Map<string, Uint8Array>();
      for (const [p, b, mediaType] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const parts: any[] = []; for (let off = 0, i = 0; off < b.length; i++) { const ch = b.subarray(off, Math.min(b.length, off + Math.ceil(b.length / 2))), pp = worldDeliveryPartPath(p, i); map.set(pp, ch); parts.push({ index: i, path: pp, offset: off, size: ch.length, sha256: sha(ch) }); off += ch.length; }
        files.push({ path: p, size: b.length, sha256: sha(b), mediaType, parts });
      }
      const gen = sha(new TextEncoder().encode(worldDeliveryGenerationPayload(id, 'hosted', files)));
      return (map.set('delivery.json', new TextEncoder().encode(JSON.stringify({ format: WORLD_DELIVERY_FORMAT, version: WORLD_DELIVERY_VERSION, id, layout: 'hosted', generation: gen, files }))), { map, gen });
    };
    const ev = (el: EventTarget, t: string) => new Promise<void>((res) => el.addEventListener(t, (e) => { if (t === 'webglcontextlost') e.preventDefault(); res(); }, { once: true }));
    const loseRestore = async (ren: THREE.WebGLRenderer) => { const g = ren.getContext() as WebGL2RenderingContext, l = ev(ren.domElement, 'webglcontextlost'), re = ev(ren.domElement, 'webglcontextrestored'), ex = g.getExtension('WEBGL_lose_context')!; ex.loseContext(); await l; await wait(5); ex.restoreContext(); await re; await wait(15); };
    const snapArr = (ren: THREE.WebGLRenderer, arr: THREE.DataArrayTexture) => {
      const g = ren.getContext() as WebGL2RenderingContext, t = (ren.properties.get(arr) as { __webglTexture: WebGLTexture }).__webglTexture, sh = (ty: number, s: string) => { const o = g.createShader(ty)!; return (g.shaderSource(o, s), g.compileShader(o), o); };
      const pg = g.createProgram()!, fb = g.createFramebuffer()!, rb = g.createRenderbuffer()!, u = g.getUniformLocation.bind(g);
      g.attachShader(pg, sh(g.VERTEX_SHADER, '#version 300 es\\nvoid main(){vec2 p=vec2((gl_VertexID&1)<<2,(gl_VertexID&2)<<1)-1.0;gl_Position=vec4(p,0,1);}'));
      g.attachShader(pg, sh(g.FRAGMENT_SHADER, '#version 300 es\\nprecision highp float;precision highp sampler2DArray;uniform sampler2DArray A;uniform ivec4 C;out vec4 O;void main(){O=texelFetch(A,C.xyz,C.w);}'));
      g.linkProgram(pg); g.bindRenderbuffer(g.RENDERBUFFER, rb); g.renderbufferStorage(g.RENDERBUFFER, g.RGBA8, 1, 1); g.bindFramebuffer(g.FRAMEBUFFER, fb); g.framebufferRenderbuffer(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.RENDERBUFFER, rb);
      g.useProgram(pg); g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D_ARRAY, t); g.uniform1i(u(pg, 'A'), 0); g.viewport(0, 0, 1, 1);
      const rd = (lv: number, ly: number, x = 0, y = 0) => { const p = new Uint8Array(4); g.uniform4i(u(pg, 'C'), x, y, ly, lv); g.drawArrays(g.TRIANGLES, 0, 3); g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, p); return Array.from(p).join(','); };
      const s = { l0: rd(0, 0), l1: rd(0, 1, 1, 1), m1: rd(1, 0), mag: g.getTexParameter(g.TEXTURE_2D_ARRAY, g.TEXTURE_MAG_FILTER), min: g.getTexParameter(g.TEXTURE_2D_ARRAY, g.TEXTURE_MIN_FILTER), ws: g.getTexParameter(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_S), wt: g.getTexParameter(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_T) };
      return (g.bindFramebuffer(g.FRAMEBUFFER, null), g.bindRenderbuffer(g.RENDERBUFFER, null), g.deleteFramebuffer(fb), g.deleteRenderbuffer(rb), g.deleteProgram(pg), g.bindTexture(g.TEXTURE_2D_ARRAY, null), ren.resetState(), s);
    };
    export async function run() {
      const prevCache = THREE.Cache.enabled, oCib = globalThis.createImageBitmap, oCu = URL.createObjectURL, oRu = URL.revokeObjectURL, oFetch = globalThis.fetch, liveBlobs = new Set<string>();
      let bmpOpen = 0, bmpClosed = 0; THREE.Cache.enabled = false;
      URL.createObjectURL = (b) => { const u = oCu.call(URL, b); return (liveBlobs.add(u), u); }; URL.revokeObjectURL = (u) => { liveBlobs.delete(u); oRu.call(URL, u); };
      globalThis.createImageBitmap = (async (src: any, o?: any) => { const b = await oCib(src, o), cl = b.close.bind(b); return (bmpOpen++, (b.close = () => { bmpClosed++; cl(); }), b); }) as typeof createImageBitmap;
      const base = 'https://cdn.example/w/', tc = new THREE.PerspectiveCamera(50, 1, 0.1, 10), gl = (r: THREE.WebGLRenderer) => r.getContext() as WebGL2RenderingContext; tc.position.z = 3;
      const px1 = [255,0,0,255, 0,255,0,255, 10,20,30,255, 40,50,60,255, 0,0,255,255, 255,255,0,255, 90,175,240,255, 128,200,255,255];
      const pxN = [128,128,255,255, 255,128,128,255, 128,255,128,255, 64,128,240,255, 128,128,255,255, 200,128,128,255, 128,200,128,255, 100,128,220,255];
      const d1 = mkSplit('w1', [['textures/b.png', await png(px1), 'image/png'], ['textures/n.png', await png(pxN), 'image/png'], ['world.glb', mkGlb(), 'model/gltf-binary']]);
      const d2 = mkSplit('w2', [['textures/b.png', await png(px1.map((v, i) => (i % 4 === 3 ? 255 : v ^ 0x7f))), 'image/png'], ['textures/n.png', await png(pxN.map((v, i) => (i % 4 === 3 ? 255 : v ^ 0x3f))), 'image/png'], ['world.glb', mkGlb(), 'model/gltf-binary']]);
      const maps = new Map([['g1', d1.map], ['g2', d2.map]]); let gate: (() => void) | null = null, gateP: Promise<void> | null = null, tamper = false, rawHits = 0, partHits = 0, bAttempts = 0, ver = 'g1';
      const fetchFn: typeof fetch = async (u) => {
        const parsed = new URL(String(u), base), rel = parsed.pathname.slice(3), v = parsed.searchParams.get('v') ?? ver;
        if (rel === 'textures/b.png' || rel === 'textures/n.png') rawHits++;
        if (rel.startsWith('textures/b.png.part-')) { partHits++; if (rel.endsWith('0.bin')) bAttempts++; }
        if (gateP && rel.startsWith('textures/')) await gateP;
        const raw = (maps.get(v) ?? d1.map).get(rel); if (!raw) return new Response(null, { status: 404 });
        const copy = new Uint8Array(raw); if (tamper && rel === 'textures/b.png.part-000.bin') copy[0]! ^= 0xff;
        return new Response(copy, { status: 200 });
      };
      globalThis.fetch = async (u, init) => { if (!String(u).startsWith('blob:')) throw new Error('unexpected global fetch: ' + u); return oFetch(u, init); };
      const r1 = new THREE.WebGLRenderer({ antialias: false }), r2 = new THREE.WebGLRenderer({ antialias: false }); r1.setSize(16, 16, false); r2.setSize(16, 16, false);
      try {
        const dlv1 = await openWorldDelivery(base + 'delivery.json?v=g1', { fetchFn, loadGlbImpl: loadGlbFromCache }), g1 = await dlv1.loadGlb(base + 'world.glb?v=g1') as { scene: THREE.Object3D };
        eq(liveBlobs.size, 0, 'idle blobs'); eq(dlv1.stats().activeBlobs, 0, 'activeBlobs'); ok(dlv1.stats().revokedUrls >= 2, 'revokedUrls');
        let mat1!: THREE.MeshStandardMaterial; g1.scene.traverse((o: any) => { if (o.isMesh) mat1 = o.material; });
        const bt1 = mat1.map!, nt1 = mat1.userData.__ashfoxNormalTex as THREE.Texture;
        eq(getTextureReloadDescriptor(bt1)!.url, base + 'textures/b.png?v=g1', 'base durable url'); eq(getTextureReloadDescriptor(nt1)!.url, base + 'textures/n.png?v=g1', 'norm durable url');
        ok(getSharedTextureKey(bt1)!.includes('"magFilter":9728') && getSharedTextureKey(bt1)!.includes('?v=g1'), 'sampler+query');
        const sc1 = new THREE.Scene().add(g1.scene); bindWorldRootPom(g1.scene, g1.scene, { quality: 'high' }); r1.render(sc1, tc); r2.render(sc1, tc);
        const arrs1 = [...(g1.scene.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).values()];
        for (let i = 0; i < 50 && arrs1.some((a) => snapArr(r2, a).l0 === '0,0,0,0'); i++) await wait(10);
        eq(bt1.image, null, 'base detached'); eq(nt1.image, null, 'norm detached'); eq(rawHits, 0, 'no direct raw');
        const ref1 = arrs1.map((a) => snapArr(r2, a)); ok(ref1[0]!.l0 === '255,0,0,255', 'ref1 loaded'); eq(gl(r2).getError(), 0, 'pre c1 glErr');
        partHits = 0; gateP = new Promise<void>((res) => { gate = res; }); const gl1 = gl(r1), gl2 = gl(r2), ex1 = gl1.getExtension('WEBGL_lose_context')!, ex2 = gl2.getExtension('WEBGL_lose_context')!;
        let stale1 = 0; const oSub1 = gl1.texSubImage3D.bind(gl1); gl1.texSubImage3D = (...a: any[]) => (stale1++, oSub1(...a));
        const [l1, re1, l2, re2] = [ev(r1.domElement, 'webglcontextlost'), ev(r1.domElement, 'webglcontextrestored'), ev(r2.domElement, 'webglcontextlost'), ev(r2.domElement, 'webglcontextrestored')];
        ex1.loseContext(); ex2.loseContext(); await Promise.all([l1, l2]); await wait(5); ex1.restoreContext(); ex2.restoreContext(); await Promise.all([re1, re2]); await wait(10);
        eq(partHits, 2, 'coalesced parts'); r1.dispose(); gate!(); gateP = null; await wait(30);
        eq(stale1, 0, 'no stale upload'); eq(rawHits, 0, 'c1 no raw'); eq(liveBlobs.size, 0, 'c1 blobs'); eq(gl2.getError(), 0, 'c1 glErr');
        arrs1.forEach((a, i) => eq(JSON.stringify(snapArr(r2, a)), JSON.stringify(ref1[i]), 'c1 arr ' + i));
        await loseRestore(r2); await wait(20); eq(rawHits, 0, 'c2 no raw'); eq(liveBlobs.size, 0, 'c2 blobs'); eq(gl2.getError(), 0, 'c2 glErr');
        arrs1.forEach((a, i) => eq(JSON.stringify(snapArr(r2, a)), JSON.stringify(ref1[i]), 'c2 arr ' + i));
        let unhandled = 0, reported = 0; const onU = (e: PromiseRejectionEvent) => { e.preventDefault(); unhandled++; }, onE = (e: ErrorEvent) => { e.preventDefault(); reported++; };
        globalThis.addEventListener('unhandledrejection', onU); globalThis.addEventListener('error', onE);
        tamper = true; bAttempts = 0; await loseRestore(r2); for (let i = 0; i < 60; i++) { r2.render(sc1, tc); if ((i & 15) === 15) await wait(0); }
        await wait(20); eq(bAttempts, 1, 'tamper retry'); eq(reported, 1, 'tamper report'); eq(unhandled, 0, 'tamper unhandled'); tamper = false;
        globalThis.removeEventListener('unhandledrejection', onU); globalThis.removeEventListener('error', onE);
        ver = 'g2'; const dlv2 = await openWorldDelivery(base + 'delivery.json?v=g2', { fetchFn, expectedGeneration: d2.gen, loadGlbImpl: loadGlbFromCache }), g2 = await dlv2.loadGlb(base + 'world.glb?v=g2') as { scene: THREE.Object3D };
        const sc2 = new THREE.Scene().add(g2.scene); bindWorldRootPom(g2.scene, g2.scene, { quality: 'high' }); r2.render(sc2, tc);
        const arrs2 = [...(g2.scene.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).values()], ref2 = arrs2.map((a) => snapArr(r2, a)); ok(ref2[0]!.l0 !== ref1[0]!.l0, 'g2 distinct');
        await loseRestore(r2); await wait(20); arrs2.forEach((a, i) => eq(JSON.stringify(snapArr(r2, a)), JSON.stringify(ref2[i]), 'g2 arr ' + i)); eq(liveBlobs.size, 0, 'g2 blobs'); eq(gl2.getError(), 0, 'g2 glErr');
        const tb = await oCib(new Blob([await png(px1)], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }), tUrl = URL.createObjectURL(new Blob([await png(px1)], { type: 'image/png' })), mgr = new THREE.LoadingManager(); mgr.setURLModifier(() => tUrl);
        let tp: any; registerSharedTextures({ register: (fn: any) => { tp = fn({ options: { manager: mgr, path: base }, textureLoader: Object.assign(new THREE.ImageBitmapLoader(), { isImageBitmapLoader: true }), json: { textures: [{ source: 0 }], images: [{ uri: 'textures/t.png' }], samplers: [] }, parse: (d: any) => d({}), loadTextureImage: async () => new THREE.Texture(tb) }); }, loadAsync: async () => ({}) });
        const tTex: THREE.Texture = await tp.loadTexture(0); eq(getTextureReloadDescriptor(tTex), undefined, 'transient no desc'); ok(tTex.image === tb, 'owned kept'); tTex.dispose(); URL.revokeObjectURL(tUrl);
        for (const a of [...arrs1, ...arrs2]) a.dispose(); releaseSharedTextures(g1.scene); releaseSharedTextures(g2.scene); dlv1.dispose(); dlv2.dispose(); r2.dispose(); r2.forceContextLoss(); r1.forceContextLoss();
        // #3617: Scope live shared texture reuse, delivery admission, aux atlases, and reload to delivery identity.
        const abUrl = base + 'delivery.json?v=1', abGlb = base + 'world.glb?v=1', abMat = (g: any) => { let m!: THREE.MeshStandardMaterial; g.scene.traverse((o: any) => { if (o.isMesh) m = o.material; }); return m; };
        const abHits = { a: 0, b: 0, aNorm: 0, bNorm: 0, c: 0 }, mkAb = (k: 'a' | 'b', m: Map<string, Uint8Array>, gateFn?: () => Promise<void> | null): typeof fetch => async (u) => {
          const rel = new URL(String(u), base).pathname.slice(3);
          if (rel.startsWith('textures/b.png.part-')) abHits[k]++;
          if (rel.startsWith('textures/n.png.part-')) abHits[k === 'a' ? 'aNorm' : 'bNorm']++;
          if (gateFn && rel.startsWith('textures/')) await gateFn();
          const b = m.get(rel); return new Response(b ? new Uint8Array(b) : null, { status: b ? 200 : 404 });
        };
        let abGate: (() => void) | null = null, abGateP: Promise<void> | null = null;
        const fA = mkAb('a', d1.map, () => abGateP), fB = mkAb('b', d2.map, () => abGateP), fBad: typeof fetch = async (u) => {
          const rel = new URL(String(u), base).pathname.slice(3);
          if (rel.startsWith('textures/b.png.part-')) abHits.c++;
          const b = d2.map.get(rel); if (!b) return new Response(null, { status: 404 });
          const cp = new Uint8Array(b); if (rel === 'textures/b.png.part-000.bin') cp[0]! ^= 0xff; return new Response(cp, { status: 200 });
        };
        const ra = new THREE.WebGLRenderer({ antialias: false }), rb = new THREE.WebGLRenderer({ antialias: false }); ra.setSize(16, 16, false); rb.setSize(16, 16, false);
        try {
          const [dA, dB, dA2] = await Promise.all([openWorldDelivery(abUrl, { fetchFn: fA, loadGlbImpl: loadGlbFromCache }), openWorldDelivery(abUrl, { fetchFn: fB, loadGlbImpl: loadGlbFromCache }), openWorldDelivery(abUrl, { fetchFn: fA, loadGlbImpl: loadGlbFromCache })]);
          const [gA, gB] = await Promise.all([dA.loadGlb(abGlb), dB.loadGlb(abGlb)]) as [{ scene: THREE.Object3D }, { scene: THREE.Object3D }];
          const mA = abMat(gA), mB = abMat(gB), btA = mA.map!, btB = mB.map!, ntA = mA.userData.__ashfoxNormalTex as THREE.Texture, ntB = mB.userData.__ashfoxNormalTex as THREE.Texture;
          ok(btA !== btB && ntA !== ntB, 'concurrent A/B distinct');
          ok(getSharedTextureKey(btA) !== getSharedTextureKey(btB) && getSharedTextureKey(ntA) !== getSharedTextureKey(ntB), 'A/B keys distinct');
          eq(getTextureReloadDescriptor(btB)!.url, base + 'textures/b.png?v=1', 'B base url'); eq(getTextureReloadDescriptor(ntB)!.url, base + 'textures/n.png?v=1', 'B norm url');
          const dec0 = bmpOpen, hA0 = abHits.a, nA0 = abHits.aNorm, gA2 = await dA2.loadGlb(abGlb) as { scene: THREE.Object3D }, mA2 = abMat(gA2);
          ok(mA2.map === btA && mA2.userData.__ashfoxNormalTex === ntA, 'same-scope shares');
          eq(bmpOpen, dec0, 'same-scope single decode'); eq(abHits.a, hA0, 'no warm dup base read'); eq(abHits.aNorm, nA0, 'no warm dup norm read'); eq(liveBlobs.size, 0, 'warm idle blobs');
          const dV2 = await openWorldDelivery(base + 'delivery.json?v=2', { fetchFn: fA, loadGlbImpl: loadGlbFromCache }), gV2 = await dV2.loadGlb(base + 'world.glb?v=2') as { scene: THREE.Object3D };
          ok(abMat(gV2).map !== btA && getSharedTextureKey(abMat(gV2).map!)!.includes('?v=2'), 'distinct query version');
          const dBad = await openWorldDelivery(abUrl, { fetchFn: fBad, loadGlbImpl: loadGlbFromCache }), decBad = bmpOpen;
          ok(await (dBad.loadGlb(abGlb) as Promise<unknown>).then(() => false, (e) => /Digest mismatch/u.test(String(e))), 'corrupt B rejected while A live');
          eq(bmpOpen, decBad, 'no decode on corrupt B'); ok(abHits.c > 0 && liveBlobs.size === 0, 'corrupt B read & cleaned');
          const scA = new THREE.Scene().add(gA.scene), scB = new THREE.Scene().add(gB.scene);
          bindWorldRootPom(gA.scene, gA.scene, { quality: 'high' }); bindWorldRootPom(gB.scene, gB.scene, { quality: 'high' });
          ra.render(scA, tc); rb.render(scA, tc); ra.render(scB, tc); rb.render(scB, tc);
          const arrA = [...(gA.scene.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).values()], arrB = [...(gB.scene.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).values()];
          for (let i = 0; i < 50 && [...arrA, ...arrB].some((a) => snapArr(rb, a).l0 === '0,0,0,0'); i++) await wait(10);
          const refA = arrA.map((a) => snapArr(rb, a)), refB = arrB.map((a) => snapArr(rb, a));
          ok(refA[0]!.l0 !== '0,0,0,0' && refB[0]!.l0 !== '0,0,0,0' && refA[0]!.l0 !== refB[0]!.l0 && refA[1]!.l0 !== refB[1]!.l0, 'A/B pixels distinct ' + JSON.stringify({ refA, refB })); eq(btA.image, null, 'btA detached'); eq(btB.image, null, 'btB detached');
          const glRa = gl(ra), glRb = gl(rb); let staleA = 0; const oSubA = glRa.texSubImage3D.bind(glRa); glRa.texSubImage3D = (...x: any[]) => (staleA++, oSubA(...x));
          abHits.a = abHits.b = abHits.aNorm = abHits.bNorm = 0; abGateP = new Promise<void>((res) => { abGate = res; });
          const [la, rea, lb, reb] = [ev(ra.domElement, 'webglcontextlost'), ev(ra.domElement, 'webglcontextrestored'), ev(rb.domElement, 'webglcontextlost'), ev(rb.domElement, 'webglcontextrestored')];
          const exRa = glRa.getExtension('WEBGL_lose_context')!, exRb = glRb.getExtension('WEBGL_lose_context')!;
          exRa.loseContext(); exRb.loseContext(); await Promise.all([la, lb]); await wait(5);
          exRa.restoreContext(); exRb.restoreContext(); await Promise.all([rea, reb]); await wait(10);
          ra.dispose(); abGate!(); abGateP = null; await wait(40);
          eq(staleA, 0, 'no stale upload to disposed ra'); ok(abHits.a === 2 && abHits.b === 2 && abHits.aNorm === 2 && abHits.bNorm === 2, 'scoped reload counts ' + JSON.stringify(abHits));
          arrA.forEach((a, i) => eq(JSON.stringify(snapArr(rb, a)), JSON.stringify(refA[i]), 'A restored ' + i));
          arrB.forEach((a, i) => eq(JSON.stringify(snapArr(rb, a)), JSON.stringify(refB[i]), 'B restored ' + i));
          for (const a of arrA) a.dispose(); releaseSharedTextures(gA.scene); releaseSharedTextures(gA2.scene); dA.dispose(); dA2.dispose();
          const bReload = await getTextureReloadDescriptor(btB)!.reload(); ok(Boolean(bReload), 'B reloads after A disposed'); bReload?.close();
          const dBseq = await openWorldDelivery(abUrl, { fetchFn: mkAb('b', d2.map), loadGlbImpl: loadGlbFromCache }), gBseq = await dBseq.loadGlb(abGlb) as { scene: THREE.Object3D };
          const sPng = await png(px1), s1 = { magFilter: 9728, minFilter: 9987, wrapS: 10497, wrapT: 10497 }, s2 = { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 };
          const mkS = (smp: typeof s1, url: string) => { let p: any; const m = new THREE.LoadingManager(); m.setURLModifier(() => url); registerSharedTextures({ register: (fn: any) => { p = fn({ options: { manager: m, path: base }, textureLoader: Object.assign(new THREE.ImageBitmapLoader(), { isImageBitmapLoader: true }), json: { textures: [{ source: 0, sampler: 0 }], images: [{ uri: 'textures/b.png' }], samplers: [smp] }, parse: (d: any) => d({}), loadTextureImage: async () => new THREE.Texture(await oCib(new Blob([sPng], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })) }); }, loadAsync: async () => ({}) }, { fetchFn: fB, query: '?v=1' }); return p.loadTexture(0) as Promise<THREE.Texture>; };
          const [ts1, ts2] = await Promise.all([mkS(s1, 'blob:s1'), mkS(s2, 'blob:s2')]); ok(ts1 !== ts2 && getSharedTextureKey(ts1) !== getSharedTextureKey(ts2), 'sampler separation');
          ok(abMat(gBseq).map !== btA && abMat(gBseq).map !== btB, 'seq B independent');
          ts1.dispose(); ts2.dispose(); for (const a of arrB) a.dispose(); releaseSharedTextures(gB.scene); releaseSharedTextures(gBseq.scene); releaseSharedTextures(gV2.scene);
          dB.dispose(); dBseq.dispose(); dV2.dispose(); dBad.dispose();
        } finally { rb.dispose(); rb.forceContextLoss(); ra.dispose(); ra.forceContextLoss(); }
        // #3643: Enforce every opener's inventory constraints across cold, warmed, and concurrent shared loads.
        const pOne = new Uint8Array([1]), pSha = sha(pOne), pFiles = [{ path: 'a.png', mediaType: 'image/png', size: 1, sha256: pSha }, { path: 'b.png', mediaType: 'image/png', size: 1, sha256: pSha }];
        const pBody = JSON.stringify({ format: WORLD_DELIVERY_FORMAT, version: WORLD_DELIVERY_VERSION, layout: 'hosted', id: 'first', generation: sha(new TextEncoder().encode(worldDeliveryGenerationPayload('first', 'hosted', pFiles))), files: pFiles });
        const pUrl = 'https://cdn.example/p/delivery.json'; let pInv = 0;
        const pFetch: typeof fetch = async (u) => String(u).endsWith('delivery.json') ? (pInv++, new Response(pBody, { status: 200 })) : new Response(pOne, { status: 200 });
        const pErr = async (o: object) => openWorldDelivery(pUrl, { fetchFn: pFetch, ...o }).then((h) => (h.dispose(), ''), (e) => String(e));
        const pCases = [{ expectedId: 'other' }, { maxFiles: 2 }], pCold: string[] = [];
        for (const o of pCases) pCold.push(await pErr(o));
        ok(pCold[0]!.includes('Unexpected world delivery id: first') && pCold[1]!.includes('World delivery exceeds max file count 2'), 'cold msgs ' + JSON.stringify(pCold));
        const pWarm = await openWorldDelivery(pUrl, { fetchFn: pFetch });
        for (const [i, o] of pCases.entries()) eq(await pErr(o), pCold[i], 'warmed diag ' + i);
        eq(JSON.stringify([pWarm.stats().activeHolders, pWarm.stats().activeWaiters, pWarm.stats().activeBlobs]), '[1,0,0]', 'warmed clean'); pWarm.dispose();
        for (const [i, o] of pCases.entries()) for (const invFirst of [true, false]) {
          pInv = 0; const [s0, s1] = await Promise.allSettled(invFirst ? [openWorldDelivery(pUrl, { fetchFn: pFetch, ...o }), openWorldDelivery(pUrl, { fetchFn: pFetch })] : [openWorldDelivery(pUrl, { fetchFn: pFetch }), openWorldDelivery(pUrl, { fetchFn: pFetch, ...o })]);
          const [invR, valR] = invFirst ? [s0, s1] : [s1, s0];
          eq(pInv, 1, 'conc single fetch ' + i + '/' + invFirst); eq(invR.status, 'rejected', 'conc inv rej'); eq(String((invR as PromiseRejectedResult).reason), pCold[i], 'conc inv diag');
          ok(valR.status === 'fulfilled', 'conc valid ok'); const st = valR.value.stats(); eq(JSON.stringify([st.activeHolders, st.activeWaiters, st.activeBlobs]), '[1,0,0]', 'conc clean'); valR.value.dispose();
        }
        pInv = 0; const [e1, e2] = await Promise.all([openWorldDelivery(pUrl, { fetchFn: pFetch }), openWorldDelivery(pUrl, { fetchFn: pFetch, expectedId: 'first', maxFiles: 3 })]);
        eq(pInv, 1, 'compat single fetch'); eq(e1.stats().activeHolders, 2, 'compat holders'); eq(e1.stats().activeWaiters, 0, 'compat waiters'); e1.dispose(); e2.dispose();
        for (const [a, b] of [[{ maxRetainedBytes: 0 }, { maxRetainedBytes: 100 }], [{ maxConcurrency: 1 }, { maxConcurrency: 4 }], [{ maxStagingBytes: 1 }, { maxStagingBytes: 100 }]]) {
          pInv = 0; const [ha, hb] = await Promise.all([openWorldDelivery(pUrl, { fetchFn: pFetch, ...a }), openWorldDelivery(pUrl, { fetchFn: pFetch, ...b })]);
          eq(pInv, 2, 'distinct policy ' + JSON.stringify(a)); if ('maxRetainedBytes' in a) { ok(await ha.acquireBlobUrl('a.png').then(() => false, (e) => /budget/i.test(String(e))), 'ret0 cap'); (await hb.acquireBlobUrl('a.png')).release(); }
          ha.dispose(); hb.dispose();
        }
        pInv = 0; const pRel = await openWorldDelivery(pUrl, { fetchFn: pFetch }); eq(pInv, 1, 'reload after dispose'); (await pRel.acquireBlobUrl('a.png')).release(); eq(pRel.stats().activeBlobs, 0, 'reload clean'); pRel.dispose();
        // #3656: Validate runtime budgets before key derivation, fetch, or holder attachment.
        const bUrl = 'https://cdn.example/b/delivery.json'; let bInv = 0, bParts = 0, sIn = 0, sPeak = 0, sGates: Array<() => void> | null = null;
        const bFetch: typeof fetch = async (u) => String(u).endsWith('delivery.json') ? (bInv++, new Response(pBody, { status: 200 })) : new Response(pOne, { status: 200 });
        const bBad: readonly (readonly [string, number])[] = [['maxConcurrency', 0], ['maxConcurrency', -1], ['maxConcurrency', 1.5], ['maxConcurrency', NaN], ['maxConcurrency', Infinity], ['maxConcurrency', -Infinity], ['maxConcurrency', Number.MAX_SAFE_INTEGER + 1], ['maxStagingBytes', -1], ['maxStagingBytes', 1.5], ['maxStagingBytes', NaN], ['maxStagingBytes', Infinity], ['maxStagingBytes', -Infinity], ['maxStagingBytes', Number.MAX_SAFE_INTEGER + 1], ['maxRetainedBytes', -1], ['maxRetainedBytes', 1.5], ['maxRetainedBytes', NaN], ['maxRetainedBytes', Infinity], ['maxRetainedBytes', -Infinity], ['maxRetainedBytes', Number.MAX_SAFE_INTEGER + 1]];
        const bRej = async (o: object, f: string) => { const msg = await openWorldDelivery(bUrl, { fetchFn: bFetch, ...o }).then((h) => (h.dispose(), ''), (e) => String(e)); ok(msg.includes(f), 'bad msg ' + f + ': ' + msg); };
        for (const [f, v] of bBad) { bInv = 0; await bRej({ [f]: v }, f); eq(bInv, 0, 'cold no fetch ' + f + '=' + v); }
        const bWarm = await openWorldDelivery(bUrl, { fetchFn: bFetch }), bLease = await bWarm.acquireBlobUrl('a.png');
        for (const [f, v] of bBad) { bInv = 0; await bRej({ [f]: v }, f); eq(bInv, 0, 'warm no fetch ' + f + '=' + v); }
        eq(JSON.stringify([bWarm.stats().activeHolders, bWarm.stats().activeWaiters, bWarm.stats().activeLeases, bWarm.stats().activeBlobs]), '[1,0,1,1]', 'warm untouched');
        bLease.release(); bWarm.dispose();
        for (const invFirst of [true, false]) for (const [f, v] of [['maxConcurrency', 0], ['maxStagingBytes', NaN], ['maxRetainedBytes', Infinity]] as const) {
          bInv = 0; const [s0, s1] = await Promise.allSettled(invFirst ? [openWorldDelivery(bUrl, { fetchFn: bFetch, [f]: v }), openWorldDelivery(bUrl, { fetchFn: bFetch })] : [openWorldDelivery(bUrl, { fetchFn: bFetch }), openWorldDelivery(bUrl, { fetchFn: bFetch, [f]: v })]);
          const [badR, okR] = invFirst ? [s0, s1] : [s1, s0]; eq(bInv, 1, 'conc inv fetch ' + f); eq(badR.status, 'rejected', 'conc inv rej ' + f); ok(String((badR as PromiseRejectedResult).reason).includes(f), 'conc inv msg ' + f);
          ok(okR.status === 'fulfilled', 'conc ok'); const st = okR.value.stats(); eq(JSON.stringify([st.activeHolders, st.activeWaiters, st.activeBlobs]), '[1,0,0]', 'conc clean'); okR.value.dispose();
        }
        for (const [cap, want] of [[0, 0], [1, 1], [2, 2]] as const) {
          const hc = await openWorldDelivery(bUrl, { fetchFn: bFetch, maxRetainedBytes: cap }), held: Array<{ release: () => void }> = [];
          for (const n of ['a.png', 'b.png']) { try { held.push(await hc.acquireBlobUrl(n)); } catch (e) { ok(/budget/i.test(String(e)), 'ret err ' + cap); } }
          eq(held.length, want, 'ret boundary ' + cap); for (const l of held) l.release(); hc.dispose();
        }
        const sD = mkSplit('sp', [['s.bin', new Uint8Array([1, 2]), 'application/octet-stream']]);
        const sFetch: typeof fetch = async (u) => { const r = new URL(String(u), base).pathname.slice(3), isP = r.includes('.part-'); if (isP) { bParts++; sIn++; sPeak = Math.max(sPeak, sIn); if (sGates) await new Promise<void>((res) => sGates!.push(res)); sIn--; } const raw = sD.map.get(r); return new Response(raw ? new Uint8Array(raw) : null, { status: raw ? 200 : 404 }); };
        for (const mc of [1, 2] as const) {
          sIn = 0; sPeak = 0; sGates = []; const hm = await openWorldDelivery(base + 'delivery.json', { fetchFn: sFetch, maxConcurrency: mc, maxStagingBytes: 2 });
          const job = hm.readEntryBytes('s.bin'); await wait(10); const p1 = sPeak; const g = sGates; sGates = null; for (const fn of g) fn(); eq(Array.from(await job).join(','), '1,2', 'conc bytes ' + mc);
          eq(p1, mc, 'conc ceiling ' + mc); hm.dispose();
        }
        const hs0 = await openWorldDelivery(base + 'delivery.json', { fetchFn: sFetch, maxStagingBytes: 0, maxConcurrency: 2 });
        bParts = 0; ok(await hs0.readEntryBytes('s.bin').then(() => false, (e) => /staging cap/i.test(String(e))), 'stage0 cap'); eq(bParts, 0, 'stage0 no part fetch'); hs0.dispose();
        const hs1 = await openWorldDelivery(base + 'delivery.json', { fetchFn: sFetch, maxStagingBytes: 1, maxConcurrency: 2 });
        bParts = 0; eq(Array.from(await hs1.readEntryBytes('s.bin')).join(','), '1,2', 'stage1 bytes'); ok(bParts === 2 && hs1.stats().peakStagingBytes <= 1, 'stage1 cap ' + hs1.stats().peakStagingBytes); hs1.dispose();
        // #3687: Preserve per-slot UV transforms, zero scale, equivalence, and lifetimes across shared loads/releases.
        const qC = new OffscreenCanvas(4, 4), qX = qC.getContext('2d')!;
        [['rgb(255,0,0)', 0, 0], ['rgb(0,255,0)', 2, 0], ['rgb(0,0,255)', 0, 2], ['rgb(255,255,0)', 2, 2]].forEach(([f, x, y]) => { qX.fillStyle = String(f); qX.fillRect(+x, +y, 2, 2); });
        const qPng = new Uint8Array(await (await qC.convertToBlob({ type: 'image/png' })).arrayBuffer());
        const mkTxGlb = (materials: any[], uri: string) => {
          const jb = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, extensionsUsed: ['KHR_texture_transform'], scene: 0, scenes: [{ nodes: materials.map((_, i) => i) }], nodes: materials.map((_, i) => ({ mesh: i })), meshes: materials.map((_, i) => ({ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1, TEXCOORD_1: 1 }, material: i }] })), materials, textures: [{ source: 0, sampler: 0 }], images: [{ uri }], samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 }], accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1,-1,0], max: [1,1,0] }, { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2', min: [0,0], max: [1,1] }, { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 32 }, { buffer: 0, byteOffset: 80, byteLength: 12 }], buffers: [{ byteLength: 92 }] }));
          const jl = jb.length + ((4 - (jb.length % 4)) % 4), out = new Uint8Array(12 + 8 + jl + 8 + 92), dv = new DataView(out.buffer);
          dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true); dv.setUint32(12, jl, true); dv.setUint32(16, 0x4e4f534a, true);
          out.set(jb, 20); out.fill(0x20, 20 + jb.length, 20 + jl); dv.setUint32(20 + jl, 92, true); dv.setUint32(24 + jl, 0x004e4942, true);
          new Float32Array(out.buffer, 28 + jl, 12).set([-1,-1,0, 1,-1,0, 1,1,0, -1,1,0]); new Float32Array(out.buffer, 28 + jl + 48, 8).set([0,0, 1,0, 1,1, 0,1]); new Uint16Array(out.buffer, 28 + jl + 80, 6).set([0,1,2, 0,2,3]); return out.buffer;
        };
        const mTx = { pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.0625, 0.0556], scale: [0, 0] } } } } };
        const mAlt = { pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.55, 0.05], scale: [0, 0] } } } } };
        const mCh1 = { pbrMetallicRoughness: { baseColorTexture: { index: 0, texCoord: 1 } } };
        const mIdE = { pbrMetallicRoughness: { baseColorFactor: [0, 0, 0, 1] }, emissiveFactor: [1, 1, 1], emissiveTexture: { index: 0 } };
        const mIdM = { pbrMetallicRoughness: { metallicRoughnessTexture: { index: 0 } } };
        const mIdB = { pbrMetallicRoughness: { baseColorTexture: { index: 0 } } };
        const uvR = new THREE.WebGLRenderer({ antialias: false }), uvC = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10), uvG = gl(uvR), uvS = new THREE.Scene(), uvGeo = new THREE.PlaneGeometry(2, 2); uvR.setSize(4, 4, false); uvC.position.z = 1;
        const samplePx = (t: THREE.Texture) => { const bm = new THREE.MeshBasicMaterial({ map: t }), mm = new THREE.Mesh(uvGeo, bm), p = new Uint8Array(4), rd = (x: number, y: number) => (uvG.readPixels(x, y, 1, 1, uvG.RGBA, uvG.UNSIGNED_BYTE, p), Array.from(p).slice(0, 3).join(',')); uvS.add(mm); uvR.render(uvS, uvC); uvS.remove(mm); bm.dispose(); return [rd(0, 0), rd(3, 0), rd(0, 3), rd(3, 3)].join('|'); };
        const uvPrev = globalThis.fetch;
        try {
          const matOf = (s: THREE.Object3D, i = 0) => (s.children[i] as THREE.Mesh).material as THREE.MeshStandardMaterial;
          const idPx = '255,0,0|0,255,0|0,0,255|255,255,0', txPx = '255,0,0|255,0,0|255,0,0|255,0,0', altPx = '0,255,0|0,255,0|0,255,0|0,255,0';
          for (const [mode, relTxFirst] of [['tx_first', true], ['id_first', false], ['concurrent', true], ['same_root', false]] as const) {
            const uri = 'https://ashfox.invalid/uv3687/' + mode + '.png'; let qHits = 0;
            globalThis.fetch = async (u, init) => String(u) === uri ? (qHits++, new Response(qPng, { status: 200, headers: { 'content-type': 'image/png' } })) : uvPrev(u, init);
            const ld = registerSharedTextures(new GLTFLoader()), m0 = uvR.info.memory.textures;
            let sA!: THREE.Object3D, sB!: THREE.Object3D, m1!: THREE.MeshStandardMaterial, m2!: THREE.MeshStandardMaterial;
            if (mode === 'tx_first') { sA = (await ld.parseAsync(mkTxGlb([mTx], uri), '')).scene; sB = (await ld.parseAsync(mkTxGlb([mIdE], uri), '')).scene; m1 = matOf(sA); m2 = matOf(sB); }
            else if (mode === 'id_first') { sB = (await ld.parseAsync(mkTxGlb([mIdE], uri), '')).scene; sA = (await ld.parseAsync(mkTxGlb([mTx], uri), '')).scene; m1 = matOf(sA); m2 = matOf(sB); }
            else if (mode === 'concurrent') { const [ga, gb] = await Promise.all([ld.parseAsync(mkTxGlb([mTx], uri), ''), ld.parseAsync(mkTxGlb([mIdE], uri), '')]); sA = ga.scene; sB = gb.scene; m1 = matOf(sA); m2 = matOf(sB); }
            else { sA = (await ld.parseAsync(mkTxGlb([mTx, mIdE], uri), '')).scene; sB = sA; m1 = matOf(sA, 0); m2 = matOf(sA, 1); }
            eq(qHits, 1, mode + ' single fetch'); ok(m1.map!.source === m2.emissiveMap!.source && m1.map !== m2.emissiveMap, mode + ' source shared distinct view');
            eq([m1.map!.offset.x.toFixed(4), m1.map!.offset.y.toFixed(4), m1.map!.repeat.x, m1.map!.repeat.y].join(','), '0.0625,0.0556,0,0', mode + ' tx uv');
            eq([m2.emissiveMap!.offset.x, m2.emissiveMap!.offset.y, m2.emissiveMap!.repeat.x, m2.emissiveMap!.repeat.y].join(','), '0,0,1,1', mode + ' id uv');
            eq(samplePx(m1.map!), txPx, mode + ' tx px'); eq(samplePx(m2.emissiveMap!), idPx, mode + ' id px'); eq(uvR.info.memory.textures - m0, 1, mode + ' single GPU upload');
            if (mode === 'tx_first') {
              const sX = (await ld.parseAsync(mkTxGlb([mAlt, mCh1, mIdB], uri), '')).scene, sM = (await ld.parseAsync(mkTxGlb([mIdM], uri), '')).scene;
              const mA = matOf(sX, 0), mC = matOf(sX, 1), mB = matOf(sX, 2), mM = matOf(sM);
              eq(qHits, 1, 'extra no fetch'); ok(mB.map === m2.emissiveMap, 'equal srgb id views shared'); ok(mM.roughnessMap !== mB.map && mM.roughnessMap!.colorSpace === '', 'colorSpace isolated');
              ok(mC.map !== mB.map && mC.map!.channel === 1, 'channel isolated'); ok(mA.map !== m1.map && samplePx(mA.map!) === altPx, 'alt tx isolated');
              samplePx(mM.roughnessMap!); eq(uvR.info.memory.textures - m0, 2, 'only colorSpace adds GPU upload'); releaseSharedTextures(sX); releaseSharedTextures(sM);
            }
            if (mode !== 'same_root') {
              releaseSharedTextures(relTxFirst ? sA : sB); releaseSharedTextures(relTxFirst ? sA : sB);
              eq(samplePx(relTxFirst ? m2.emissiveMap! : m1.map!), relTxFirst ? idPx : txPx, mode + ' survivor px');
              if (mode === 'tx_first') { await loseRestore(uvR); eq(samplePx(m2.emissiveMap!), idPx, 'ctx restore px'); eq(uvG.getError(), 0, 'ctx restore glErr'); }
              releaseSharedTextures(relTxFirst ? sB : sA); releaseSharedTextures(relTxFirst ? sB : sA);
            } else { releaseSharedTextures(sA); releaseSharedTextures(sA); }
            const sR = (await ld.parseAsync(mkTxGlb([mIdE], uri), '')).scene; eq(qHits, 2, mode + ' reload fetches once'); eq(samplePx(matOf(sR).emissiveMap!), idPx, mode + ' reload px'); releaseSharedTextures(sR);
          }
          const eUri = 'https://ashfox.invalid/uv3687/mat.png'; globalThis.fetch = async (u, init) => String(u) === eUri ? new Response(qPng, { status: 200, headers: { 'content-type': 'image/png' } }) : uvPrev(u, init);
          const mLd = new GLTFLoader();
          mLd.register(() => ({ name: 'manual_mat', afterRoot: (res: any) => { const em = matOf(res.scene).emissiveMap!; em.matrixAutoUpdate = false; em.matrix.makeTranslation(0.55, 0.05); } }));
          registerSharedTextures(mLd);
          const gM = (await mLd.parseAsync(mkTxGlb([mIdE], eUri), '')).scene, gN = (await registerSharedTextures(new GLTFLoader()).parseAsync(mkTxGlb([mIdE], eUri), '')).scene;
          ok(matOf(gM).emissiveMap !== matOf(gN).emissiveMap && matOf(gM).emissiveMap!.matrixAutoUpdate === false, 'matrixAutoUpdate isolated'); releaseSharedTextures(gM); releaseSharedTextures(gN);
          // #3709: an edited view keeps its state; fresh equal requests share a current one.
          const vUri = 'https://ashfox.invalid/uv3709.png', shifted = '0,255,0|255,0,0|255,255,0|0,0,255'; let vHits = 0;
          globalThis.fetch = async (u, init) => String(u) === vUri ? (vHits++, new Response(qPng, { status: 200, headers: { 'content-type': 'image/png' } })) : uvPrev(u, init);
          uvGeo.setAttribute('uv1', new THREE.Float32BufferAttribute(Array.from(uvGeo.getAttribute('uv').array, (v, i) => (i % 2 ? v : v + 0.5)), 2));
          const vLd = registerSharedTextures(new GLTFLoader()), load = async () => (await vLd.parseAsync(mkTxGlb([mIdE], vUri), '')).scene, em = (s: THREE.Object3D) => matOf(s).emissiveMap!;
          for (const [name, edit] of [
            ['offset', (t: THREE.Texture) => { t.offset.x = 0.5; }],
            ['manual matrix', (t: THREE.Texture) => { t.matrixAutoUpdate = false; t.matrix.makeTranslation(0.5, 0); }],
            ['channel', (t: THREE.Texture) => { t.channel = 1; }],
          ] as const) {
            const m0 = uvR.info.memory.textures, hits = vHits, sA = await load(), a = em(sA); edit(a);
            const sB = await load(), sC = await load(), b = em(sB);
            ok(b !== a && em(sC) === b, name + ' fresh view shared'); eq(samplePx(a), shifted, name + ' edit px'); eq(samplePx(b), idPx, name + ' fresh px');
            releaseSharedTextures(sA); const sD = await load(); ok(em(sD) === b, name + ' replacement kept');
            await loseRestore(uvR); eq(samplePx(b), idPx, name + ' survivor px'); eq(uvR.info.memory.textures - m0, 1, name + ' one GPU texture'); eq(vHits - hits, 1, name + ' one fetch');
            for (const s of [sB, sC, sD]) releaseSharedTextures(s);
          }
          // #3709: each direct texture holds one claim until disposal, finalization or parse failure.
          const direct = () => {
            let p: any;
            const parser: any = { options: { manager: new THREE.LoadingManager(), path: '' }, textureLoader: new THREE.ImageBitmapLoader(), json: { textures: [{ source: 0 }, { source: 0 }], images: [{ uri: 'https://ashfox.invalid/d3709.png' }] }, parse: (_: unknown, onError: (e: Error) => void) => onError(new Error('dependency')),
              loadTextureImage: async () => { const t = new THREE.Texture(await createImageBitmap(new ImageData(new Uint8ClampedArray([255,0,0,255, 0,255,0,255, 0,0,255,255, 255,255,0,255]), 2, 2))); return ((t.needsUpdate = true), t); } };
            registerSharedTextures({ register: (fn: any) => { p = fn(parser); }, loadAsync: async () => ({}) });
            return { load: (i: number) => p.loadTexture(i) as Promise<THREE.Texture>, finalize: (scene: THREE.Object3D) => p.afterRoot({ scene }), fail: () => parser.parse(() => {}, () => {}) };
          };
          const tally = () => { const open = bmpOpen, shut = bmpClosed; return () => bmpOpen - open + ',' + (bmpClosed - shut); };
          for (const [scopes, first] of [[1, 0], [1, 1], [2, 0], [2, 1]] as const) {
            const counts = tally(), p = direct(), q = scopes === 1 ? p : direct(), tag = 'scopes ' + scopes + ' first ' + first;
            const pair = await Promise.all([p.load(0), q.load(1)]), kept = pair[1 - first]!;
            pair[first]!.dispose(); pair[first]!.dispose();
            ok(kept.image.width === 2 && kept.image.height === 2 && hasSharedTextureSource(kept), tag + ' survivor'); eq(samplePx(kept), idPx, tag + ' px'); eq(counts(), '1,0', tag + ' live');
            kept.dispose(); kept.dispose(); eq(counts(), '1,1', tag + ' released');
            const again = await p.load(0); eq(counts(), '2,1', tag + ' fresh load'); again.dispose(); eq(counts(), '2,2', tag + ' balanced');
          }
          for (const [name, beside, settled] of [['failed parse', false, true], ['late completion', false, false], ['failed beside a live scope', true, true]] as const) {
            const counts = tally(), holder = beside ? await direct().load(0) : null, p = direct(), jobs = [p.load(0), p.load(1)];
            if (settled) await Promise.all(jobs);
            p.fail(); await Promise.all(jobs); eq(p.load(0), null, name); eq(counts(), beside ? '1,0' : '1,1', name + ' claims');
            holder?.dispose(); eq(counts(), '1,1', name + ' closed once');
          }
          // The root takes its parse's claims, bound or discarded; a later direct load stays its own.
          const counts = tally(), p = direct(), [used, spare] = await Promise.all([p.load(0), p.load(1)]), scene = new THREE.Group().add(new THREE.Mesh(uvGeo, new THREE.MeshBasicMaterial({ map: used! })));
          await p.finalize(scene); spare!.dispose(); (await p.load(1)).dispose(); eq(counts(), '1,0', 'root keeps its claims'); eq(samplePx(used!), idPx, 'root px');
          const late = await p.load(1); releaseSharedTextures(scene); eq(counts(), '1,0', 'late load survives root'); eq(samplePx(late), idPx, 'late px');
          late.dispose(); eq(counts(), '1,1', 'finalized closed once');
        } finally { globalThis.fetch = uvPrev; uvGeo.dispose(); uvR.dispose(); uvR.forceContextLoss(); }
        eq(bmpClosed, bmpOpen, 'balanced bitmaps'); eq(liveBlobs.size, 0, 'final blobs'); return { ok: 1 };
      } finally { globalThis.fetch = oFetch; globalThis.createImageBitmap = oCib; URL.createObjectURL = oCu; URL.revokeObjectURL = oRu; THREE.Cache.enabled = prevCache; }
    }`,
  );
  assert.equal(res.ok, rows.length);
  assert.equal(uploads.ok, 1);
  assert.equal(split.ok, 1);
  process.stdout.write(`worldtexturerestore: ${Date.now() - t0}ms\n`);
};

registerTest(run());
