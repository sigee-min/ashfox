import assert from 'node:assert/strict';
import path from 'node:path';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const BROWSER_MOTION = `
import * as THREE from 'three';
import { AshfoxPostGraph } from '../../../library/sdk/three/adapters/v185';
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
  gErr('end'); r8T.dispose(); hfT.dispose(); actor.skeleton.dispose(); iGeo.dispose(); iMat.dispose();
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
  ];
}
`;

registerTest(
  runBrowserModule<[string, boolean, unknown][]>(
    BROWSER_MOTION,
    undefined,
    path.resolve(__dirname, '../support'),
  ).then((checks) => {
    for (const [name, ok, detail] of checks) assert.ok(ok, `${name}: ${JSON.stringify(detail)}`);
    console.log('temporalMotion: ' + checks.length + ' checks verified');
  }),
);
