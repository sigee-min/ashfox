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
          for (let w = 0; w < 200 && mounted.some((m) => Array.from((m.w.root.userData.__ashfoxArrCache?.values() ?? []) as Iterable<THREE.Texture>).some((t) => !(r.properties.get(t) as { __webglTexture?: WebGLTexture }).__webglTexture)); w++) await wait(10);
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
        return { ok: mounted.length };
      } finally { URL.revokeObjectURL(hUrl); for (const u of urls.values()) URL.revokeObjectURL(u); r.dispose(); r.forceContextLoss(); }
    }`,
    { NOON, NIGHT, compiled, rows },
  );
  assert.equal(res.ok, rows.length);
  process.stdout.write(`worldtexturerestore: ${Date.now() - t0}ms\n`);
};

registerTest(run());
