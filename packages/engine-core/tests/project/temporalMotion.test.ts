import assert from 'node:assert/strict';
import path from 'node:path';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const BROWSER_MOTION = `
import * as THREE from 'three';
import { AshfoxPostGraph } from '../../../library/sdk/three/adapters/v185';
import { createRegionalDraw } from '../../../library/sdk/three/core/regionalDraw';
import { setArraySurface } from '../../../library/sdk/three/core/arraySurface';
import { PostMotionPass } from '../../../library/sdk/three/core/post/motion';
import { VOXEL_GI_MAX_RADIANCE } from '../../../library/sdk/spec/voxelGi';
${THREE_TEST_PRELUDE}
export async function run() {
  const W = 96, H = 64, r = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  r.setSize(W, H); r.outputColorSpace = THREE.SRGBColorSpace; r.toneMapping = THREE.NoToneMapping; failOnShaderError(r);
  const gl = r.getContext(), errs: string[] = [], gErr = (t: string) => { const e = gl.getError(); if (e) errs.push(t + ':' + e); };
  const px = (x: number, y: number) => { const p = new Uint8Array(4); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p); return [...p]; };
  const grab = () => { const b = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
  const diff = (a: Uint8Array, b: Uint8Array) => { let d = 0; for (let i = 0; i < a.length; i += 4) d += Math.abs(a[i]! - b[i]!); return d / (W * H); };
  const graph = new AshfoxPostGraph(r, 'high'), cam = new THREE.PerspectiveCamera(48, W / H, 0.25, 100);
  cam.position.set(0, 1.4, 5.2); cam.lookAt(0, 0.9, 0); cam.updateMatrixWorld(true);
  const sc = new THREE.Scene(), key = new THREE.DirectionalLight(0xffeedd, 2.0); sc.background = new THREE.Color(0x0c111b); key.position.set(2, 5, 4);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(14, 14).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x3b424c, roughness: 0.65 }));
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(6, 2.4), new THREE.MeshStandardMaterial({ color: 0x454a52, roughness: 0.85 })); wall.position.set(0, 1.2, -1.6);
  const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.6, 3.2, 0.6), new THREE.MeshStandardMaterial({ color: 0x2f3540, roughness: 0.8 })); pillar.position.set(1.25, 1.6, 0.8);
  const aGeo = new THREE.BoxGeometry(0.65, 1.8, 0.4, 1, 4, 1), pos = aGeo.getAttribute('position'), si = new Uint16Array(pos.count * 4), sw = new Float32Array(pos.count * 4);
  for (let i = 0; i < pos.count; i += 1) { const wu = Math.max(0, Math.min(1, (pos.getY(i) + 0.9) / 1.8)); si[i * 4 + 1] = 1; sw[i * 4] = 1 - wu; sw[i * 4 + 1] = wu; }
  aGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4)); aGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  const lo = new THREE.Bone(), hi = new THREE.Bone(); lo.position.set(0, -0.9, 0); hi.position.set(0, 1.2, 0); lo.add(hi);
  const actor = new THREE.SkinnedMesh(aGeo, new THREE.MeshStandardMaterial({ color: 0xd84828, roughness: 0.72, metalness: 0.05 }));
  actor.add(lo); actor.bind(new THREE.Skeleton([lo, hi])); actor.position.set(-0.6, 0.9, 0.2); sc.add(key, new THREE.AmbientLight(0x283448, 0.55), floor, wall, pillar, actor);
  const opts = { taa: true, exposureEv: 0, passes: { gtao: true, ssr: true, bloom: true, agx: true } };
  const reactOpts = { ...opts, debugView: 'reactive' as const }, velOpts = { ...opts, debugView: 'velocity' as const };
  const ctOpts = { taa: false, exposureEv: 0, passes: { gtao: true, ssr: false, bloom: false, agx: false } };
  graph.render(sc, cam, { ...opts, cameraCut: true }); gErr('warmup'); const detA = grab();
  const [allocBase, progBase] = [graph.getStats().targetAllocations, r.info.programs?.length ?? 0];
  graph.render(sc, cam, { ...opts, cameraCut: true }); const detDiff = diff(detA, grab());
  graph.render(sc, cam, opts); const stA = grab(); graph.render(sc, cam, opts); const staticDiff = diff(stA, grab());
  actor.position.set(0.15, 0.9, 0.2); hi.rotation.z = 0.55; actor.updateMatrixWorld(true); graph.render(sc, cam, velOpts); const velActor = px(49, 34);
  actor.position.set(0.85, 0.9, 0.2); actor.updateMatrixWorld(true); graph.render(sc, cam, reactOpts); const [reactVac, reactSky] = [px(49, 34), px(4, 60)];
  graph.render(sc, cam, opts); const taaActor = px(60, 34);
  graph.render(sc, cam, { ...opts, taa: false, cameraCut: true }); const [vacNoTaa, noTaaActor] = [px(49, 34), px(60, 34)];
  actor.position.set(0.15, 0.9, 0.2); actor.updateMatrixWorld(true); graph.render(sc, cam, { ...opts, cameraCut: true });
  actor.position.set(0.85, 0.9, 0.2); actor.updateMatrixWorld(true); graph.render(sc, cam, opts); const vacTaa = px(49, 34);
  graph.render(sc, cam, { ...ctOpts, cameraCut: true }); const contactOn = px(65, 19);
  graph.render(sc, cam, { ...ctOpts, passes: { ...ctOpts.passes, gtao: false }, cameraCut: true }); const contactOff = px(65, 19);
  actor.userData.__ashfoxMotionEpoch = 1; graph.render(sc, cam, reactOpts); const reactEpoch = px(60, 34);
  const rig = new THREE.Group(); sc.add(rig); rig.add(cam);
  const lodA = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0x557799 })); lodA.position.set(-2, 0.4, -0.5);
  const lodB = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0x6688aa })); lodB.position.set(-2, 0.4, -0.5);
  for (let i = 0; i < 6; i += 1) { rig.position.x = i % 2 ? -0.15 : 0.15; if (i % 2) { sc.add(lodB); sc.remove(lodA); } else { sc.add(lodA); sc.remove(lodB); } graph.render(sc, cam, opts); }
  const [allocDelta, progDelta] = [graph.getStats().targetAllocations - allocBase, (r.info.programs?.length ?? 0) - progBase];
  rig.remove(cam); sc.remove(rig); cam.position.set(0, 0.9, 5.2); cam.lookAt(0, 0.9, 0); cam.updateMatrixWorld(true);
  const iSc = new THREE.Scene(), iGeo = new THREE.BoxGeometry(1, 1, 1), iMat = new THREE.MeshStandardMaterial({ color: 0xaaaaaa, roughness: 0.5 });
  const inst = new THREE.InstancedMesh(iGeo, iMat, 2), m0 = new THREE.Matrix4().makeTranslation(-1.2, 0.9, 0);
  inst.setMatrixAt(0, m0); inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1.2, 0.9, 0)); inst.instanceMatrix.needsUpdate = true; iSc.add(new THREE.AmbientLight(0xffffff, 1), inst);
  graph.render(iSc, cam, { ...velOpts, cameraCut: true, worldKey: 'inst' });
  m0.makeTranslation(-0.9, 0.9, 0); inst.setMatrixAt(0, m0); inst.instanceMatrix.needsUpdate = true;
  graph.render(iSc, cam, { ...velOpts, worldKey: 'inst' }); const [instMoved, instStill] = [px(36, 32), px(64, 32)];
  const resetsBefore = graph.getStats().historyResets, origRender = r.render.bind(r); let threw = false;
  r.render = () => { throw new Error('boom'); }; try { graph.render(iSc, cam, { ...opts, worldKey: 'inst' }); } catch { threw = true; } finally { r.render = origRender; }
  graph.render(iSc, cam, { ...reactOpts, worldKey: 'inst' }); const [resetsDelta, reactFail] = [graph.getStats().historyResets - resetsBefore, px(36, 32)];
  const giSc = new THREE.Scene(); giSc.background = new THREE.Color(0x04060a);
  const giWall = new THREE.Mesh(new THREE.PlaneGeometry(8, 6), new THREE.MeshStandardMaterial({ color: 0x606060, roughness: 0.85 })); giWall.position.set(0, 1, -1);
  const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.9, 0.4), new THREE.MeshStandardMaterial({ color: 0, emissive: new THREE.Color(1, 0.42, 0.08), emissiveIntensity: 3.5 })); lamp.position.set(-1.1, 1, -0.5);
  giSc.add(giWall, lamp, new THREE.AmbientLight(0x10141c, 0.25));
  const giOpts = { ...ctOpts, exposureEv: 0.5, worldKey: 'gi' };
  graph.render(giSc, cam, { ...giOpts, cameraCut: true }); const bounceOn = px(44, 32);
  graph.render(giSc, cam, { ...giOpts, passes: { ...giOpts.passes, gtao: false }, cameraCut: true }); const bounceOff = px(44, 32);
  const mkT = (d: Uint8Array | Uint16Array, ty: THREE.TextureDataType) => { const t = new THREE.DataTexture(d, 4, 2, THREE.RGBAFormat, ty); t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true; return t; };
  const [rv, av] = [2 / 255, 64 / 255], hv = THREE.DataUtils.toHalfFloat(rv * VOXEL_GI_MAX_RADIANCE), ha = THREE.DataUtils.toHalfFloat(av);
  const r8D = new Uint8Array(32), hfD = new Uint16Array(32); for (let i = 0; i < 32; i += 4) { r8D.set([2, 2, 2, 64], i); hfD.set([hv, hv, hv, ha], i); }
  const r8T = mkT(r8D, THREE.UnsignedByteType), hfT = mkT(hfD, THREE.HalfFloatType), noop = () => {};
  const giU = { uAshfoxGiPacked: { value: r8T as THREE.Texture | null }, uAshfoxGiAtlasSize: { value: new THREE.Vector2(4, 2) }, uAshfoxGiReady: { value: 1 }, uAshfoxGiRadianceDecode: { value: VOXEL_GI_MAX_RADIANCE }, uAshfoxGiGrid: { value: new THREE.Vector4(2, 0, 4, 1) }, uAshfoxGiOrigin: { value: new THREE.Vector4(-4, -4, -4, 1) }, uAshfoxGiInvWorld: { value: new THREE.Matrix4() }, uAshfoxGiBrickKeys: { value: Array.from({ length: 64 }, (_, i) => new THREE.Vector4(0, 0, 0, i ? -1 : 0)) } };
  const pr = { ids: ['gi'], giUniforms: giU, isDisposed: () => false, setTier: noop, onInvalidate: noop, onChunkCommit: noop, onChunkUnload: noop, bindWaterMaterials: noop, trackWaterMaterials: noop, setSsrHandoff: noop, syncGi: noop, syncSun: noop, dispose: noop } as never;
  const giCap = (t: THREE.Texture | null, ready: number, dec: number) => { giU.uAshfoxGiPacked.value = t; giU.uAshfoxGiReady.value = ready; giU.uAshfoxGiRadianceDecode.value = dec; graph.render(giSc, cam, { ...giOpts, producers: pr, cameraCut: true }); return px(44, 32); };
  const [giR8, giHf, giOff, giR8b] = [giCap(r8T, 1, VOXEL_GI_MAX_RADIANCE), giCap(hfT, 1, 1), giCap(null, 0, VOXEL_GI_MAX_RADIANCE), giCap(r8T, 1, VOXEL_GI_MAX_RADIANCE)];
  gErr('end');
  const evChecks: [string, boolean, unknown][] = [], cap: Record<string, THREE.IUniform>[] = [], idCap: Record<string, THREE.IUniform>[] = [];
  const sc0 = new THREE.Scene(), empty = new THREE.Scene(), qGeo = new THREE.PlaneGeometry(2, 2);
  const gBuf = { width: 1, height: 1, textures: [r8T, r8T, r8T, r8T] } as never, idT = { width: 1, height: 1, texture: r8T } as never;
  const stubR = { autoClear: false, toneMapping: 0, toneMappingExposure: 1, getRenderTarget: () => null, getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0, setRenderTarget: noop, getClearAlpha: () => 0, getClearColor: (c: THREE.Color) => c.set(0), setClearColor: noop, clear: noop, render: (s: THREE.Scene) => s.traverse((o) => { if (o instanceof THREE.Mesh && o.material instanceof THREE.ShaderMaterial) { o.material.onBeforeRender(stubR, s, cam, o.geometry, o, undefined as never); (s === sc0 ? cap : idCap).push(o.material.uniforms); } }) } as never;
  const mkPass = () => new PostMotionPass(stubR, r8T, new THREE.Matrix4(), new THREE.Matrix4(), new THREE.Mesh(qGeo), new THREE.Scene(), new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
  const trackL = (m: THREE.Material) => { const s = new Set<unknown>(), a = m.addEventListener.bind(m), rm = m.removeEventListener.bind(m); m.addEventListener = (t, f) => { if (t === 'dispose') s.add(f); a(t, f); }; m.removeEventListener = (t, f) => { if (t === 'dispose') s.delete(f); rm(t, f); }; return () => s.size; };
  const sMat = new THREE.MeshStandardMaterial({ color: 0x888888 }), sLC = trackL(sMat), s2Mat = new THREE.MeshStandardMaterial({ color: 0x777777 }), s2LC = trackL(s2Mat);
  let sOther = 0, s2Other = 0; sMat.addEventListener('dispose', () => { sOther += 1; }); s2Mat.addEventListener('dispose', () => { s2Other += 1; });
  const pfCounts: number[] = []; for (let c = 0; c < 3; c += 1) { const p = mkPass(), bm = new THREE.InstancedMesh(iGeo, sMat, 1); sc0.add(bm); p.renderDynamicGbuffer(gBuf, sc0, cam, 0, 0, 0, 0, 0, 0, false); pfCounts.push(sLC()); sc0.remove(bm); p.dispose(); pfCounts.push(sLC()); }
  const sp2 = mkPass(), sm2 = new THREE.InstancedMesh(iGeo, s2Mat, 1); sc0.add(sm2); sp2.renderDynamicGbuffer(gBuf, sc0, cam, 0, 0, 0, 0, 0, 0, false); const s2Mounted = s2LC(); s2Mat.dispose(); const s2AfterSrc = s2LC(); sc0.remove(sm2); sp2.dispose();
  evChecks.push(['pass-first listener balance', pfCounts.every((v, i) => v === (i % 2 ? 1 : 2)), pfCounts], ['source-first listener cleanup', s2Mounted === 2 && s2AfterSrc === 1 && s2Other === 1 && s2LC() === 1, [s2Mounted, s2AfterSrc, s2Other, s2LC()]]);
  const b1 = new THREE.Bone(), skGeo = new THREE.BoxGeometry(1, 1, 1), skPos = skGeo.getAttribute('position'), skW = new Float32Array(skPos.count * 4);
  for (let i = 0; i < skPos.count; i += 1) skW[i * 4] = 1;
  skGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(skPos.count * 4), 4)); skGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skW, 4));
  const sk1 = new THREE.SkinnedMesh(skGeo, sMat); sk1.add(b1); sk1.bind(new THREE.Skeleton([b1]));
  const in2 = new THREE.InstancedMesh(iGeo, sMat, 2); in2.setMatrixAt(0, new THREE.Matrix4()); in2.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1, 0, 0));
  for (const [lbl, mesh, tk, pf] of [['instanced', in2, 'uPrevInstanceTex', 'uHasPrevInst'], ['skinned', sk1, 'uCurrBoneTex', 'uHasSkinPrev']] as const) {
    const p = mkPass(), seen = new Set<THREE.Texture>(); let disposed = 0;
    const step = (s: THREE.Scene, commit = true) => { cap.length = idCap.length = 0; p.renderDynamicGbuffer(gBuf, s, cam, 0, 0, 0, 0, 0, 0, false); p.renderIdPass(idT, s, cam, 0, 0, false); if (commit) p.commitFrame(gBuf, idT); const f = cap[0]?.[pf]?.value, t = cap[0]?.[tk]?.value as THREE.Texture | undefined; if (f === 1 && t && t !== r8T && !seen.has(t)) { seen.add(t); t.addEventListener('dispose', () => { disposed += 1; }); } return { r: cap[0]?.uForceReactive?.value, f, t: f === 1 ? t : null, id: idCap[0]?.uBaseObjectId?.value, a: idCap[0]?.uValidityAlpha?.value }; };
    sc0.add(mesh); step(sc0); const s0 = step(sc0);
    sc0.remove(mesh); for (let i = 0; i < 120; i += 1) p.renderDynamicGbuffer(gBuf, empty, cam, 0, 0, 0, 0, 0, 0, false);
    sc0.add(mesh); const s120 = step(sc0);
    let prevId = s120.id;
    evChecks.push([lbl + ' 120-frame keep', s120.r === 0 && s120.f === 1 && s120.id === s0.id && s120.t === s0.t, [s0, s120]]);
    for (let cyc = 0; cyc < 2; cyc += 1) {
      sc0.remove(mesh); for (let i = 0; i < 121; i += 1) p.renderDynamicGbuffer(gBuf, empty, cam, 0, 0, 0, 0, 0, 0, false);
      sc0.add(mesh);
      try { const re = step(sc0, false); p.markFrameFailed(); const fl = step(sc0), mv = step(sc0); evChecks.push([lbl + ' 121-evict #' + cyc, re.r === 1 && re.f === 0 && re.a === 0.5 && re.id !== prevId && fl.r === 1 && fl.a === 0.5 && mv.r === 0 && mv.f === 1 && mv.a === 1 && disposed === cyc + 1 && seen.size === cyc + 2, [re, fl, mv, disposed, seen.size]]); prevId = mv.id; }
      catch (e) { evChecks.push([lbl + ' 121-evict #' + cyc, false, e instanceof Error ? e.message : String(e)]); }
    }
    sc0.remove(mesh); p.dispose();
  }
  const pfChecks: [string, boolean, unknown][] = [], pdG = new THREE.WebGLRenderTarget(64, 32, { count: 4, type: THREE.FloatType }), pdP = new THREE.WebGLRenderTarget(64, 32, { type: THREE.FloatType }), pdV = new THREE.WebGLRenderTarget(64, 32, { type: THREE.FloatType }), pdCam = new THREE.PerspectiveCamera(40, 2, 0.2, 50);
  let idCur = new THREE.WebGLRenderTarget(64, 32, { type: THREE.FloatType }), idPrv = new THREE.WebGLRenderTarget(64, 32, { type: THREE.FloatType });
  pdCam.position.set(0, 0.2, 4.5); pdCam.lookAt(0, 0.2, 0); pdCam.updateMatrixWorld(true); pdCam.updateProjectionMatrix();
  const pdCur = new THREE.Matrix4().multiplyMatrices(pdCam.projectionMatrix, pdCam.matrixWorldInverse), pdPrv = pdCur.clone(), pdQM = new THREE.MeshBasicMaterial(), pdQS = new THREE.Scene(), pdQ = new THREE.Mesh(qGeo, pdQM); pdQS.add(pdQ);
  const pdPass = new PostMotionPass(r, r8T, pdCur, pdPrv, pdQ, pdQS, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
  const fPx = new Float32Array(64 * 32 * 4), rdMrt = (rt: THREE.WebGLRenderTarget, att: number, x: number, y: number) => { r.setRenderTarget(rt); const p = new Float32Array(4); gl.readBuffer(gl.COLOR_ATTACHMENT0 + att); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, p); return [...p]; };
  const rdId = (rt: THREE.WebGLRenderTarget, x: number, y: number) => { const p = rdMrt(rt, 0, x, y); return Math.round(p[0]! * 255) + Math.round(p[1]! * 255) * 256 + Math.round(p[2]! * 255) * 65536; };
  const rdCov = (rt: THREE.WebGLRenderTarget, att: number) => { r.setRenderTarget(rt); gl.readBuffer(gl.COLOR_ATTACHMENT0 + att); gl.readPixels(0, 0, 64, 32, gl.RGBA, gl.FLOAT, fPx); const out: number[] = []; for (let i = 0; i < 64 * 32; i += 1) out.push(fPx[i * 4 + 3]! > 0 ? 1 : 0); return out; };
  const pdSc = new THREE.Scene(), pdMat = new THREE.MeshStandardMaterial({ color: 0x8090a0 }), pGeo = new THREE.BoxGeometry(0.9, 0.9, 0.2), bgGeo = new THREE.PlaneGeometry(10, 4), wGeo = new THREE.BoxGeometry(1.4, 0.25, 0.25), m4 = new THREE.Matrix4();
  const room = new THREE.Scene(), driver = new THREE.Bone(), material = new THREE.MeshStandardMaterial();
  const layer = new THREE.DataArrayTexture(new Uint8Array(8).fill(255), 1, 1, 2);
  layer.needsUpdate = true;
  setArraySurface(material, { base: layer, mr: layer, normal: layer, layers: [{}, {}], ground: false, uvScale: 1, glowFrom: 2, emission: new Float32Array([0, 0, 0, 0, 0.5, 0]) });
  const parts = [0, 1].map(i => {
    const geometry = new THREE.PlaneGeometry(1, 1);
    const layers = new THREE.Uint8BufferAttribute([i, i, i, i], 1);
    layers.gpuType = THREE.IntType;
    geometry.setAttribute('ashfoxLayer', layers);
    const matrix = new THREE.Matrix4().makeTranslation(i ? -1 : 1, 0, 0);
    return { geometry, material, matrix, joint: i ? { driver, local: matrix } : undefined };
  });
  const model = { design: { id: 'drawer', pivot: [0, 0], batch: {} }, parts, bounds: new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(3, 1, 1)),
    motion: { pose: (_, t) => driver.matrixWorld.makeTranslation(t, 0, 0) } };
  const draw = createRegionalDraw({ root: room, atmosphere: noop, bindWindows: noop, bindFlora: noop, pomOptions: () => ({}), uniformsOf: noop, compile: noop, waterMeshes: new Set() },
    { blockMeters: 1, archetypes: [model.design] }, new Map([[0, model]]));
  const places = [0, 1.4].map(y => new THREE.Matrix4().makeTranslation(0, y, 0));
  const furnish = () => draw.furnish(new Map([[0, places]]), new Set());
  furnish();
  let mrt, ids, previous, resolved, fail = false;
  const render = r.render.bind(r);
  r.render = (scene, camera) => {
    const target = r.getRenderTarget(), u = scene.children[0]?.material?.uniforms;
    if (target?.textures.length === 4) mrt = target;
    if (u?.uCurrObjectIdTex) {
      ids = u.uCurrObjectIdTex.value.renderTarget; previous = u.uPrevObjectIdTex.value.renderTarget; resolved = target;
      if (fail) throw new Error('abort resolve');
    }
    render(scene, camera);
  };
  const project = (x: number) => new THREE.Vector3(x, 0, 0).project(pdCam).x / 2;
  const sample = (t: number, expected: number, label: string, cut = false, eye = pdCam.position) => {
    draw.animate(t, eye);
    graph.render(room, pdCam, { ...opts, cameraCut: cut });
    const read = (x, att) => rdMrt(mrt, att, Math.floor((0.5 + project(x)) * mrt.width), Math.floor(mrt.height / 2));
    const jointX = t - 0.75, [, , normalZ, depth] = read(jointX, 0);
    const [a, y] = read(jointX, 3), b = read(1, 3)[0], glow = read(jointX, 2)[1], dark = read(1, 2)[1];
    r.setRenderTarget(null);
    pfChecks.push(['regional ' + label, Math.abs(a - expected) < 0.001 && Math.abs(y) < 0.001 &&
      Math.abs(b - (label === 'camera' ? expected : 0)) < 0.001 && Math.abs(glow - 0.5) < 0.01 && dark === 0 &&
      normalZ > 0.99 && Math.abs(depth - pdCam.position.z) < 0.01, [a, y, b, expected, glow, dark, normalZ, depth]]);
  };
  sample(0, 0, 'first', true);
  draw.animate(0.1, pdCam.position);
  sample(0.25, project(-1) - project(-0.75), 'joint');
  const prior = project(1);
  pdCam.position.x += 0.15; pdCam.updateMatrixWorld();
  sample(0.25, prior - project(1), 'camera');
  places.reverse(); furnish(); sample(0.25, 0, 'swap');
  draw.furnish(new Map(), new Set()); draw.forget(0); furnish(); sample(0, 0, 'reload');
  sample(0.3, 0, 'reset', true);
  sample(0, 0, 'rest', false, new THREE.Vector3(80, 0, 0));
  sample(0.4, 0, 'resume');
  draw.furnish(new Map(), new Set());
  const pixels = new Uint8Array(32).fill(255); pixels[19] = pixels[27] = 0;
  const base = new THREE.DataArrayTexture(pixels, 2, 2, 2); base.needsUpdate = true;
  const page = { base, mr: layer, normal: layer, layers: 2, size: 2 };
  parts.forEach((part, i) => {
    part.surface = { page, layer: { layer: i, page: 0, width: 2, height: 2 } };
    part.material = new THREE.MeshStandardMaterial({ alphaTest: 0.5, emissive: new THREE.Color(0, i * 0.5, 0) });
  });
  const tile = { tile: { level: 0, x: 0, z: 0 }, root: new THREE.Group(), meshes: [], plants: [],
    placements: [-4, 0].map(x => ({ archetype: 0, turn: 0, x, y: 0, z: 0 })) };
  draw.show(tile, true); draw.flush();
  const at = (x) => Math.floor((0.5 + project(x)) * mrt.width);
  const id = (x, target = ids) => { r.setRenderTarget(target); const [lo, mid, hi] = px(at(x), mrt.height / 2); r.setRenderTarget(null); return lo + 256 * mid + 65536 * hi; };
  const check = (label, t, reject, { same = true, cut = false, eye = pdCam.position } = {}) => {
    sample(t, 0, label, cut, eye); const x = t - 0.75;
    const now = id(x), last = id(x, previous), v = rdMrt(resolved, 0, at(x), mrt.height / 2);
    pfChecks.push([label, now > 0 && (now === last) === same && (v[2] > 0.95) === reject, [now, last, v]]);
    r.setRenderTarget(null);
  };
  sample(0, 0, 'cluster first', true); check('steady joint', 0, false);
  const solid = id(-0.75), fixed = id(1), other = id(-3), hole = id(-1.3);
  pfChecks.push(['clear cutout', !hole && fixed && other && new Set([solid, fixed, other]).size === 3, [solid, fixed, other, hole]]);
  const behind = new THREE.Mesh(bgGeo, pdMat); behind.position.z = -0.5; room.add(behind);
  draw.animate(0.1, pdCam.position);
  sample(0.25, project(-1) - project(-0.75), 'cluster joint');
  const back = id(0), moved = rdMrt(resolved, 0, at(-0.5), mrt.height / 2);
  pfChecks.push(['resolved joint', Math.abs(moved[0] - project(-1) + project(-0.75)) < 0.001 && moved[2] < 0.95, moved]);
  pfChecks.push(['opaque cutout', back && back !== solid && id(-1.05) === back && id(-0.5) === solid, [back, id(-1.05), id(-0.5), solid]]);
  pdCam.position.x = 1.4; pdCam.updateMatrixWorld(); graph.render(room, pdCam, opts);
  pfChecks.push(['compaction', id(1) === fixed && id(-0.5) === solid, [id(1), fixed, id(-0.5), solid]]);
  check('compact history', 0.25, false);
  draw.show(tile, false); tile.placements = [{ ...tile.placements[1] }]; draw.show(tile, true); draw.flush();
  check('new placement', 0.25, true, { same: false }); check('replacement recovery', 0.25, false);
  check('cut history', 0.25, true, { cut: true });
  sample(0, project(-0.75) - project(-1), 'return');
  check('pose invalid', 0, true, { eye: new THREE.Vector3(80, 0, 0) });
  check('pose resumed', 0, true); check('pose recovery', 0, false);
  fail = true;
  try { draw.animate(0.8, pdCam.position); graph.render(room, pdCam, opts); } catch (e) { eq(e.message, 'abort resolve', 'failure'); fail = false; }
  check('failed history', 0, true); check('retry history', 0, false);
  base.dispose();
  for (const part of parts) part.material.dispose();
  r.render = render; draw.dispose(); layer.dispose(); material.dispose();
  for (const part of parts) part.geometry.dispose();
  pdCam.position.x = 0; pdCam.updateMatrixWorld();
  let prg0 = 0;
  for (const rev of [false, true]) {
    pdSc.clear(); const bg = new THREE.Mesh(bgGeo, pdMat), a = new THREE.InstancedMesh(pGeo, pdMat, 1), b = new THREE.InstancedMesh(pGeo, pdMat, 1); bg.position.set(0, 0.2, -1);
    a.setMatrixAt(0, m4.makeTranslation(-1.5, 0.2, 0)); b.setMatrixAt(0, m4.makeTranslation(1.5, 0.2, 0)); pdSc.add(bg, ...(rev ? [b, a] : [a, b]));
    pdPass.renderDynamicGbuffer(pdG, pdSc, pdCam, 0, 0, 0, 0, 0, 0, true); pdPass.renderIdPass(idCur, pdSc, pdCam, 0, 0, true); pdPass.resolveVelocity(pdV, pdG, idCur, pdP, idPrv, true); pdPass.commitFrame(pdG, pdP);
    if (!rev) prg0 = r.info.programs?.length ?? 0;
    const idA0 = rdId(idCur, 17, 16), idB0 = rdId(idCur, 47, 16); [idCur, idPrv] = [idPrv, idCur];
    a.setMatrixAt(0, m4.makeTranslation(-0.9, 0.2, 0)); b.setMatrixAt(0, m4.makeTranslation(0.9, 0.2, 0)); a.instanceMatrix.needsUpdate = b.instanceMatrix.needsUpdate = true;
    pdPass.renderDynamicGbuffer(pdG, pdSc, pdCam, 0, 0, 0, 0, 0, 0, false); pdPass.renderIdPass(idCur, pdSc, pdCam, 0, 0, false);
    const idA = rdId(idCur, 23, 16), idB = rdId(idCur, 41, 16), vA = rdMrt(pdG, 3, 23, 16), vB = rdMrt(pdG, 3, 41, 16), progD = (r.info.programs?.length ?? 0) - prg0;
    pdPass.resolveVelocity(pdV, pdG, idCur, pdP, idPrv, false); const disoc = rdMrt(pdV, 0, 15, 16); [idCur, idPrv] = [idPrv, idCur];
    pfChecks.push(['per-draw ids+motion rev=' + rev, idA0 > 0 && idB0 > 0 && idA0 !== idB0 && idA === idA0 && idB === idB0 && vA[0]! < -0.02 && vB[0]! > 0.02 && disoc[2]! >= 0.9 && progD === 0, [idA0, idB0, idA, idB, vA[0], vB[0], disoc[2], progD]]);
  }
  const wSc = new THREE.Scene(), wMat = new THREE.ShaderMaterial({ uniforms: { uWaveAmplitude: { value: 0 }, uTime: { value: 0 } } }), wM = new THREE.InstancedMesh(wGeo, wMat, 1); wM.setMatrixAt(0, m4.makeTranslation(0, 0, 0)); wSc.add(wM);
  const capW = (role: string | null, h: number, t: number) => { wMat.uniforms.uWaveAmplitude!.value = h; wMat.uniforms.uTime!.value = t; if (role) wM.userData.ashfoxRole = role; else delete wM.userData.ashfoxRole; r.setRenderTarget(pdG); r.setClearColor(0, 0); r.clear(true, true, false); pdPass.renderDynamicGbuffer(pdG, wSc, pdCam, 0, 0, 0, 0, 0, 0, true); pdPass.renderIdPass(idCur, wSc, pdCam, 0, 0, true); return { idC: rdCov(idCur, 0), gbC: rdCov(pdG, 0) }; };
  capW('water', 1.2, 0.98); const memW0 = { g: r.info.memory.geometries, t: r.info.memory.textures };
  const wHi = capW('water', 1.2, 0.98), wT0 = capW('water', 1.2, 0), wZero = capW('water', 0, 0.98), wNon = capW(null, 1.2, 0.98), eqC = (x: number[], y: number[]) => x.every((v, i) => v === y[i]), sumC = (x: number[]) => x.reduce((s, v) => s + v, 0);
  const memD = [r.info.memory.geometries - memW0.g, r.info.memory.textures - memW0.t];
  pfChecks.push(['water disp match + controls', eqC(wHi.idC, wHi.gbC) && !eqC(wHi.idC, wZero.idC) && !eqC(wHi.idC, wT0.idC) && eqC(wZero.idC, wNon.idC) && sumC(wHi.idC) > 0, [sumC(wHi.idC), sumC(wHi.gbC), sumC(wT0.idC), sumC(wZero.idC), sumC(wNon.idC)]], ['per-draw resources stable', memD[0] === 0 && memD[1] === 0 && !gl.getError(), memD]);
  r.setRenderTarget(null); pdPass.dispose(); pdQM.dispose(); pdMat.dispose(); wMat.dispose(); pGeo.dispose(); bgGeo.dispose(); wGeo.dispose(); idCur.dispose(); idPrv.dispose(); pdG.dispose(); pdP.dispose(); pdV.dispose();
  sMat.dispose(); skGeo.dispose(); sk1.skeleton.dispose(); qGeo.dispose();
  evChecks.push(['shared material listener intact', sOther === 1 && sLC() === 1, [sOther, sLC()]]);
  r8T.dispose(); hfT.dispose(); actor.skeleton.dispose(); iGeo.dispose(); iMat.dispose();
  for (const m of [floor, wall, pillar, actor, lodA, lodB, giWall, lamp]) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); }
  graph.dispose(); r.dispose();
  return [
    ['webgl errors', errs.length === 0, errs], ['equal-input determinism', detDiff === 0, detDiff], ['static TAA stability', staticDiff < 2, staticDiff],
    ['skinned velocity', velActor[0]! > 0 || velActor[1]! > 0, velActor], ['disocclusion reactive', reactVac[0]! >= 200, reactVac],
    ['no ghost trail', Math.abs(vacTaa[0]! - vacNoTaa[0]!) <= 8, [vacTaa, vacNoTaa]], ['sky not rejected', reactSky[0] === 0, reactSky],
    ['TAA/no-TAA actor parity', noTaaActor[0]! > 0 && taaActor[0]! > 0, [noTaaActor, taaActor]], ['epoch reactive', reactEpoch[0]! >= 200, reactEpoch],
    ['zero LOD1 realloc/recompile', allocDelta === 0 && progDelta === 0, [allocDelta, progDelta]], ['instanced velocity', instMoved[0]! > 0 && instStill[0] === 0 && instStill[1] === 0, [instMoved, instStill]],
    ['failed render reset', threw && resetsDelta >= 1 && reactFail[0]! >= 200, [threw, resetsDelta, reactFail]], ['SSGI warm bounce', bounceOn[0]! > bounceOff[0]! && bounceOn[0]! > bounceOn[2]!, [bounceOn, bounceOff]],
    ['contact shadow ordering', contactOn[0]! < contactOff[0]!, [contactOn, contactOff]], ['GI RGBA8 decode parity', giR8[0]! > bounceOff[0]! && giR8[0]! < bounceOn[0]! - 4 && Math.abs(giR8[0]! - giHf[0]!) <= 2 && Math.abs(giR8[0]! - giR8b[0]!) <= 1 && giOff[0]! === bounceOn[0]!, [bounceOff, bounceOn, giR8, giHf, giR8b, giOff]],
    ...evChecks,
    ...pfChecks,
  ];
}
`;

registerTest(
  runBrowserModule<[string, boolean, unknown][]>(
    BROWSER_MOTION,
    undefined,
    path.resolve(__dirname, '../support'),
  ).then((checks) => {
    const fails = checks.filter(([, ok]) => !ok);
    assert.equal(fails.length, 0, fails.map(([n, , d]) => `${n}: ${JSON.stringify(d)}`).join('; '));
    console.log('temporalMotion: ' + checks.length + ' checks verified');
  }),
);
