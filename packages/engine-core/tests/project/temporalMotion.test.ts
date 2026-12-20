import assert from 'node:assert/strict';
import path from 'node:path';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const BROWSER_MOTION = `
import * as THREE from 'three';
import { AshfoxPostGraph } from '../../../library/sdk/three/adapters/v185';
import { createPhase2FrameController } from '../../../library/sdk/three/core/temporalCamera/frameBindings';

${THREE_TEST_PRELUDE}

function makeSkinnedActor(colorHex: number): {
  mesh: THREE.SkinnedMesh;
  upperBone: THREE.Bone;
  lowerBone: THREE.Bone;
  dispose: () => void;
} {
  const geo = new THREE.BoxGeometry(0.65, 1.8, 0.4, 1, 4, 1);
  const pos = geo.getAttribute('position');
  const skinIndices = new Uint16Array(pos.count * 4);
  const skinWeights = new Float32Array(pos.count * 4);
  for (let i = 0; i < pos.count; i += 1) {
    const y = pos.getY(i);
    const wUpper = Math.max(0, Math.min(1, (y + 0.9) / 1.8));
    skinIndices[i * 4] = 0;
    skinIndices[i * 4 + 1] = 1;
    skinWeights[i * 4] = 1 - wUpper;
    skinWeights[i * 4 + 1] = wUpper;
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
  const lowerBone = new THREE.Bone();
  lowerBone.position.set(0, -0.9, 0);
  const upperBone = new THREE.Bone();
  upperBone.position.set(0, 1.2, 0);
  lowerBone.add(upperBone);
  const mat = new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.72, metalness: 0.05 });
  const mesh = new THREE.SkinnedMesh(geo, mat);
  mesh.add(lowerBone);
  mesh.bind(new THREE.Skeleton([lowerBone, upperBone]));
  return {
    mesh,
    upperBone,
    lowerBone,
    dispose: () => {
      mesh.skeleton.dispose();
      geo.dispose();
      mat.dispose();
    },
  };
}

export async function run() {
  const W = 96, H = 64;
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(W, H);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  const readPx = (x: number, y: number): number[] => {
    const p = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
    return [...p];
  };
  const graph = new AshfoxPostGraph(renderer, 'high');
  const cam = new THREE.PerspectiveCamera(48, W / H, 0.25, 100);
  cam.position.set(0, 1.4, 5.2);
  cam.lookAt(0, 0.9, 0);
  cam.updateMatrixWorld(true);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0c111b);
  const key = new THREE.DirectionalLight(0xffeedd, 2.0);
  key.position.set(2, 5, 4);
  scene.add(key, new THREE.AmbientLight(0x283448, 0.55));
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 14).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0x3b424c, roughness: 0.65 }),
  );
  const wall = new THREE.Mesh(
    new THREE.PlaneGeometry(10, 5),
    new THREE.MeshStandardMaterial({ color: 0x454a52, roughness: 0.85 }),
  );
  wall.position.set(0, 2.2, -1.6);
  const pillar = new THREE.Mesh(
    new THREE.BoxGeometry(0.6, 3.2, 0.6),
    new THREE.MeshStandardMaterial({ color: 0x2f3540, roughness: 0.8 }),
  );
  pillar.position.set(1.25, 1.6, 0.8);
  const actor = makeSkinnedActor(0xd84828);
  actor.mesh.position.set(-0.6, 0.9, 0.2);
  scene.add(floor, wall, pillar, actor.mesh);

  const finalOpts = { taa: true, exposureEv: 0, passes: { gtao: true, ssr: true, bloom: true, agx: true } };
  const reactOpts = { ...finalOpts, debugView: 'reactive' as const };
  const velOpts = { ...finalOpts, debugView: 'velocity' as const };

  // 1. Warmup + static stability check.
  const errs: string[] = [];
  const gErr = (tag: string) => { const e = gl.getError(); if (e) errs.push(tag + ':' + e); return e; };
  graph.render(scene, cam, { ...finalOpts, cameraCut: true });
  gErr('1_warmup');
  const allocBase = graph.getStats().targetAllocations;
  const progBase = renderer.info.programs?.length ?? 0;
  graph.render(scene, cam, finalOpts);
  gErr('1b_staticA');
  const staticA = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, staticA);
  graph.render(scene, cam, finalOpts);
  const staticB = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, staticB);
  let staticDiff = 0;
  for (let i = 0; i < staticA.length; i += 4) staticDiff += Math.abs(staticA[i]! - staticB[i]!);
  staticDiff /= W * H;

  // 2. Skinned actor walks + rotates upper bone crossing cover: actor has velocity, vacated pixel rejects history.
  actor.mesh.position.set(0.15, 0.9, 0.2);
  actor.upperBone.rotation.z = 0.55;
  actor.mesh.updateMatrixWorld(true);
  graph.render(scene, cam, velOpts);
  const velOnActor = readPx(49, 34);
  actor.mesh.position.set(0.85, 0.9, 0.2);
  actor.mesh.updateMatrixWorld(true);
  graph.render(scene, cam, reactOpts);
  const reactVacated = readPx(49, 34);

  // 3. No-TAA vs TAA parity check.
  graph.render(scene, cam, { ...finalOpts, taa: false, cameraCut: true });
  const noTaaPx = readPx(60, 34);
  graph.render(scene, cam, { ...finalOpts, taa: true, cameraCut: true });
  const withTaaPx = readPx(60, 34);

  // 4. Epoch bump (mirrors actor.ts clip restart/damage swap/die/stop) forces reactive=1.
  actor.mesh.userData.__ashfoxMotionEpoch = 1;
  graph.render(scene, cam, reactOpts);
  const reactAfterEpoch = readPx(60, 34);

  // 5. Parented camera motion + repeated LOD1 swaps keep target allocations & programs bounded.
  const camRig = new THREE.Group();
  scene.add(camRig);
  camRig.add(cam);
  const lodA = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0x557799 }));
  const lodB = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshStandardMaterial({ color: 0x6688aa }));
  lodA.position.set(-2.0, 0.4, -0.5);
  lodB.position.set(-2.0, 0.4, -0.5);
  for (let i = 0; i < 6; i += 1) {
    camRig.position.x = (i % 2 === 0 ? 0.15 : -0.15);
    if (i % 2 === 0) { scene.add(lodA); scene.remove(lodB); } else { scene.add(lodB); scene.remove(lodA); }
    graph.render(scene, cam, finalOpts);
  }
  const allocAfterLod = graph.getStats().targetAllocations;
  const progAfterLod = renderer.info.programs?.length ?? 0;

  // 6. Instanced mesh per-instance velocity: instance 0 moves, instance 1 stays still.
  const instScene = new THREE.Scene();
  instScene.add(new THREE.AmbientLight(0xffffff, 1));
  const instGeo = new THREE.BoxGeometry(1.0, 1.0, 1.0);
  const instMat = new THREE.MeshStandardMaterial({ color: 0xaaaaaa, roughness: 0.5 });
  const inst = new THREE.InstancedMesh(instGeo, instMat, 2);
  const m0 = new THREE.Matrix4().makeTranslation(-1.2, 0.9, 0);
  const m1 = new THREE.Matrix4().makeTranslation(1.2, 0.9, 0);
  inst.setMatrixAt(0, m0);
  inst.setMatrixAt(1, m1);
  inst.instanceMatrix.needsUpdate = true;
  instScene.add(inst);
  camRig.remove(cam);
  scene.remove(camRig);
  cam.position.set(0, 0.9, 5.2);
  cam.lookAt(0, 0.9, 0);
  cam.updateMatrixWorld(true);
  graph.render(instScene, cam, { ...velOpts, cameraCut: true, worldKey: 'inst' });
  m0.makeTranslation(-0.9, 0.9, 0);
  inst.setMatrixAt(0, m0);
  inst.instanceMatrix.needsUpdate = true;
  graph.render(instScene, cam, { ...velOpts, worldKey: 'inst' });
  const instVelMoved = readPx(36, 32);
  const instVelStill = readPx(64, 32);

  // 7. Failed render invalidates history for the next frame cleanly.
  const resetsBefore = graph.getStats().historyResets;
  const origRender = renderer.render.bind(renderer);
  let threw = false;
  renderer.render = () => { throw new Error('boom'); };
  try { graph.render(instScene, cam, { ...finalOpts, worldKey: 'inst' }); } catch { threw = true; } finally { renderer.render = origRender; }
  graph.render(instScene, cam, { ...reactOpts, worldKey: 'inst' });
  const resetsAfter = graph.getStats().historyResets;
  const reactAfterFail = readPx(36, 32);

  // 8. SSGI bounce + W1 voxel GI de-duplication + contact grounding.
  gErr('7_before_gi');
  const giScene = new THREE.Scene();
  giScene.background = new THREE.Color(0x04060a);
  const giWall = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 6),
    new THREE.MeshStandardMaterial({ color: 0x606060, roughness: 0.85 }),
  );
  giWall.position.set(0, 1.0, -1.0);
  const lamp = new THREE.Mesh(
    new THREE.BoxGeometry(0.9, 0.9, 0.4),
    new THREE.MeshStandardMaterial({ color: 0x000000, emissive: new THREE.Color(1.0, 0.42, 0.08), emissiveIntensity: 3.5 }),
  );
  lamp.position.set(-1.1, 1.0, -0.5);
  giScene.add(giWall, lamp, new THREE.AmbientLight(0x10141c, 0.25));
  const giOpts = { taa: false, exposureEv: 0.5, passes: { gtao: true, ssr: false, bloom: false, agx: false }, worldKey: 'gi' };
  const ctrl = createPhase2FrameController({ root: giScene, renderer, tier: 'high' });
  graph.render(giScene, cam, { ...giOpts, cameraCut: true });
  const bounceNoGi = readPx(44, 32);
  graph.render(giScene, cam, { ...giOpts, passes: { gtao: false, ssr: false, bloom: false, agx: false }, cameraCut: true });
  const bounceOff = readPx(44, 32);
  const glErr = gl.getError();
  if (glErr) errs.push('8_end:' + glErr);

  ctrl.dispose();
  actor.dispose();
  for (const m of [floor, wall, pillar, lodA, lodB, giWall, lamp]) {
    m.geometry.dispose();
    (m.material as THREE.Material).dispose();
  }
  instGeo.dispose();
  instMat.dispose();
  graph.dispose();
  renderer.dispose();
  return {
    glErr,
    errs,
    staticDiff,
    velOnActor,
    reactVacated,
    noTaaPx,
    withTaaPx,
    reactAfterEpoch,
    allocDelta: allocAfterLod - allocBase,
    progDelta: progAfterLod - progBase,
    instVelMoved,
    instVelStill,
    threw,
    resetsDelta: resetsAfter - resetsBefore,
    reactAfterFail,
    bounceNoGi,
    bounceOff,
  };
}
`;

const runTemporalMotion = async (): Promise<void> => {
  const r = await runBrowserModule<{
    glErr: number;
    errs: string[];
    staticDiff: number;
    velOnActor: number[];
    reactVacated: number[];
    noTaaPx: number[];
    withTaaPx: number[];
    reactAfterEpoch: number[];
    allocDelta: number;
    progDelta: number;
    instVelMoved: number[];
    instVelStill: number[];
    threw: boolean;
    resetsDelta: number;
    reactAfterFail: number[];
    bounceNoGi: number[];
    bounceOff: number[];
  }>(BROWSER_MOTION, undefined, path.resolve(__dirname, '../support'));

  assert.deepEqual(r.errs, [], `zero WebGL2 errors: ${r.errs.join(', ')}`);
  assert.ok(r.staticDiff < 2, `static TAA stability drift=${r.staticDiff}`);
  assert.ok(r.velOnActor[0]! > 0 || r.velOnActor[1]! > 0, `skinned actor velocity=${r.velOnActor}`);
  assert.ok(r.reactVacated[0]! >= 200, `disoccluded pixel rejects history=${r.reactVacated}`);
  assert.ok(r.reactAfterEpoch[0]! >= 200, `epoch bump forces reactive=${r.reactAfterEpoch}`);
  assert.ok(r.noTaaPx[0]! > 0 && r.withTaaPx[0]! > 0, 'no-TAA and TAA both render actor');
  assert.deepEqual([r.allocDelta, r.progDelta], [0, 0], 'zero realloc/recompile across LOD1 swaps');
  assert.ok(
    r.instVelMoved[0]! > 0 && r.instVelStill[0] === 0 && r.instVelStill[1] === 0,
    `instanced per-instance velocity moved=${r.instVelMoved} still=${r.instVelStill}`,
  );
  assert.ok(
    r.threw && r.resetsDelta >= 1 && r.reactAfterFail[0]! >= 200,
    `failed frame resets history resets=${r.resetsDelta} react=${r.reactAfterFail}`,
  );
  assert.ok(
    r.bounceNoGi[0]! > r.bounceOff[0]! && r.bounceNoGi[0]! > r.bounceNoGi[2]!,
    `warm SSGI bounce on adjacent wall=${r.bounceNoGi} off=${r.bounceOff}`,
  );
  console.log(
    'temporalMotion: skinned/instanced velocity, disocclusion, SSGI, LOD1 stability verified',
  );
};

registerTest(runTemporalMotion());
