import { testSurfaceCatalog } from '../../../engine-core/tests/support/look';
import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../../engine-core/src';
import * as browser from '../../../engine-core/tests/support/chromeHarness';
import { registerTest } from '../../../engine-core/tests/support/pending';

const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.restore_fx']).three[0]!.content;
  const t0 = Date.now();
  // The uploads alone, on their own page: they need no world, and each evaluation has its own two minutes.
  const uploads = await browser.runBrowserModule<{ readonly ok: number }>(
    `${threeTs}\n${browser.THREE_TEST_PRELUDE}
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
        mOwner.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, layers:Array(2).fill({family:${JSON.stringify(testSurfaceCatalog.surfaces[0]!.family)}}), pomDepthM: [0.03, 0.03] };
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
        const mFlip = new THREE.MeshStandardMaterial({ map: flipped }); mFlip.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, layers:Array(2).fill({family:${JSON.stringify(testSurfaceCatalog.surfaces[0]!.family)}}), pomDepthM: [0.03, 0.03] };
        const fr = new THREE.Group().add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mFlip)); bindWorldRootPom(fr, tr, { quality: 'high' });
        ok((tr.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>).size >= 4, 'key separation for flipY');
        eq(bmpCloses, 0, 'borrowed bitmap never closed');
        // Leaf block & scatter grid reuse the terrain array slots and detach all 2D atlas bindings.
        const lm = new THREE.MeshStandardMaterial({ name: 'world_water', userData: { ashfoxRole: 'leaf_block' }, map: aMap, roughnessMap: aMap, metalnessMap: aMap, aoMap: aMap, alphaTest: 0.5 });
        const sm = new THREE.MeshStandardMaterial({ name: 'world_water', userData: { ashfoxRole: 'scatter_solid' }, map: aMap, roughnessMap: aMap, metalnessMap: aMap, normalMap: aNorm, emissiveMap: aMap, emissive: 0xffffff });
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
          tm2.userData.__ashfoxNormalTex = nb; tm2.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, layers:Array(2).fill({family:${JSON.stringify(testSurfaceCatalog.surfaces[0]!.family)}}), pomDepthM: [0.03, 0.03] };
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
        const emSrc = new THREE.MeshStandardMaterial({ name: 'world_water', userData: { ashfoxRole: 'scatter_solid' }, color: 0x000000, map: emMap, emissive: 0xffffff, emissiveMap: emTx, emissiveIntensity: 1 }); emSrc.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, layers:Array(2).fill({family:${JSON.stringify(testSurfaceCatalog.surfaces[0]!.family)}}), pomDepthM: [0.03, 0.03], scatter: true, uvScale: 1, emissiveLayers: [{ layer: 1, role: 'w', rgb: [1, 1, 1], intensity: 2 }] };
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
          mat.userData.ashfoxTerrainArray = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, layers:Array(2).fill({family:${JSON.stringify(testSurfaceCatalog.surfaces[0]!.family)}}), pomDepthM: [0.03, 0.03] };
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
          const beforeSwap = liveL;
          for (const i of [0,1,0,1]) {
            const sw = await mkSlot('https://ashfox.invalid/swap_' + i + '.png');
            const family=sw.mat.userData.ashfoxTerrainArray.layers[0].family;
            Object.assign(family,{id:'glaze',f0:i?0.15:0.07,weatheringClass:'moss',response:[i?0.127:0.251,0,0,0]});
            bindWorldRootPom(sw.grp, sw.grp, {quality:'high'}); r2.render(sw.sc,tc);
            const program=(r2.properties.get((sw.grp.children[0] as THREE.Mesh).material) as any).currentProgram.program;
            const optics=g2.getUniform(program,g2.getUniformLocation(program,'uAshfoxSurfaceClasses[0]')!);
            ok(Math.abs(optics[0]-family.f0)<1e-6,'pack reflectance');
            ok(g2.getAttachedShaders(program)!.some(shader=>g2.getShaderSource(shader)?.includes(String(family.response[0]))),'pack weather');
            const lamp={sourceKind:'poi',color:'#ffffff',radius:8,intensity:2,position:[0,0,-2]};
            const nightLights=[{...lamp,id:'a',appearance:{id:'pendant',weight:i?3:1,halo:!!i}},{...lamp,id:'b',appearance:{id:'marker',weight:2,halo:false}}];
            const top=selectNearbyLights(binWorldLights({nightLights} as any),new THREE.Vector3(),new THREE.Vector3(0,0,-1),1,1)[0]!.source;
            eq(top.data.id,i?'a':'b','pack ranking'); eq(top.halo,!!i,'pack halo');
            sw.dispose();
          }
          eq(liveL, beforeSwap, 'zero listener growth across slot swaps');
          dual.dispose(); r2.dispose(); r2.forceContextLoss(); r1.forceContextLoss(); eq(bmpClosed, bmpOpen, 'balanced reloaded bitmap closes');
        } finally { globalThis.fetch = oFetch; globalThis.createImageBitmap = oCib; THREE.Cache.enabled = prevCache; }
        return { ok: 1 };
      } finally { r.dispose(); r.forceContextLoss(); }
    }`,
    {},
  );
  process.stdout.write(`TMPT uploads ${Date.now() - t0}\n`);
  const split = await browser.runBrowserModule<{ readonly ok: number }>(
    `import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { getSharedTextureKey, getTextureReloadDescriptor, hasSharedTextureSource, registerSharedTextures, releaseSharedTextures } from './packages/library/sdk/three/adapters/v185';
    ${browser.THREE_TEST_PRELUDE}
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const png = async (px: number[]) => { const c = new OffscreenCanvas(4, 2); c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px), 4, 2), 0, 0); return new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer()); };
    const ev = (el: EventTarget, t: string) => new Promise<void>((res) => el.addEventListener(t, (e) => { if (t === 'webglcontextlost') e.preventDefault(); res(); }, { once: true }));
    const loseRestore = async (ren: THREE.WebGLRenderer) => { const g = ren.getContext() as WebGL2RenderingContext, l = ev(ren.domElement, 'webglcontextlost'), re = ev(ren.domElement, 'webglcontextrestored'), ex = g.getExtension('WEBGL_lose_context')!; ex.loseContext(); await l; await wait(5); ex.restoreContext(); await re; await wait(15); };
    export async function run() {
      const prevCache = THREE.Cache.enabled, oCib = globalThis.createImageBitmap, oFetch = globalThis.fetch;
      let bmpOpen = 0, bmpClosed = 0; THREE.Cache.enabled = false;
      globalThis.createImageBitmap = (async (src: any, o?: any) => { const b = await oCib(src, o), cl = b.close.bind(b); return (bmpOpen++, (b.close = () => { bmpClosed++; cl(); }), b); }) as typeof createImageBitmap;
      const base = 'https://cdn.example/w/', gl = (r: THREE.WebGLRenderer) => r.getContext() as WebGL2RenderingContext;
      const px1 = [255,0,0,255, 0,255,0,255, 10,20,30,255, 40,50,60,255, 0,0,255,255, 255,255,0,255, 90,175,240,255, 128,200,255,255];
      try {
        // A blob: texture keeps its image, and two samplers of one image are two textures.
        const tb = await oCib(new Blob([await png(px1)], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }), tUrl = URL.createObjectURL(new Blob([await png(px1)], { type: 'image/png' })), mgr = new THREE.LoadingManager(); mgr.setURLModifier(() => tUrl);
        let tp: any; registerSharedTextures({ register: (fn: any) => { tp = fn({ options: { manager: mgr, path: base }, textureLoader: Object.assign(new THREE.ImageBitmapLoader(), { isImageBitmapLoader: true }), json: { textures: [{ source: 0 }], images: [{ uri: 'textures/t.png' }], samplers: [] }, parse: (d: any) => d({}), loadTextureImage: async () => new THREE.Texture(tb) }); }, loadAsync: async () => ({}) });
        const tTex: THREE.Texture = await tp.loadTexture(0); eq(getTextureReloadDescriptor(tTex), undefined, 'transient no desc'); ok(tTex.image === tb, 'owned kept'); tTex.dispose(); URL.revokeObjectURL(tUrl);
        const sPng = await png(px1), s1 = { magFilter: 9728, minFilter: 9987, wrapS: 10497, wrapT: 10497 }, s2 = { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 };
        const mkS = (smp: typeof s1, url: string) => { let p: any; const m = new THREE.LoadingManager(); m.setURLModifier(() => url); registerSharedTextures({ register: (fn: any) => { p = fn({ options: { manager: m, path: base }, textureLoader: Object.assign(new THREE.ImageBitmapLoader(), { isImageBitmapLoader: true }), json: { textures: [{ source: 0, sampler: 0 }], images: [{ uri: 'textures/b.png' }], samplers: [smp] }, parse: (d: any) => d({}), loadTextureImage: async () => new THREE.Texture(await oCib(new Blob([sPng], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })) }); }, loadAsync: async () => ({}) }, { query: '?v=1' }); return p.loadTexture(0) as Promise<THREE.Texture>; };
        const [ts1, ts2] = await Promise.all([mkS(s1, 'blob:s1'), mkS(s2, 'blob:s2')]); ok(ts1 !== ts2 && getSharedTextureKey(ts1) !== getSharedTextureKey(ts2), 'sampler separation');
        ts1.dispose(); ts2.dispose();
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
        eq(bmpClosed, bmpOpen, 'balanced bitmaps'); return { ok: 1 };
      } finally { globalThis.fetch = oFetch; globalThis.createImageBitmap = oCib; THREE.Cache.enabled = prevCache; }
    }`,
  );
  assert.equal(uploads.ok, 1);
  assert.equal(split.ok, 1);
  process.stdout.write(`worldtexturerestore: ${Date.now() - t0}ms\n`);
};

registerTest(run());
