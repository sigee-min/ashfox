import assert from 'node:assert/strict';
import * as browser from '../../../engine-core/tests/support/chromeHarness';
import { registerTest } from '../../../engine-core/tests/support/pending';

const run = async (): Promise<void> => {
  const t0 = Date.now();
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
  assert.equal(split.ok, 1);
  process.stdout.write(`worldtexturerestore: ${Date.now() - t0}ms\n`);
};

registerTest(run());
