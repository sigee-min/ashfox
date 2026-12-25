import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  buildWaterElevationGrid,
  createAshfoxUnderwaterController,
  createAshfoxWaterMaterial,
  createAshfoxWorldAtmosphere,
  resolveCameraWaterSample,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { mountWater as mountWorldWater } from '../support/watermount';

const mkW = (name: string, y: number) => {
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ name: 'world_water' }),
  );
  m.name = name;
  m.position.y = y;
  return m;
};

// 1. Water elevation grid & underwater controller public contract.
const [lod0, lod1] = [mkW('c_0_0_LOD0_water', 4), mkW('c_0_0_LOD1_water', 99)];
assert.equal(
  resolveCameraWaterSample(
    buildWaterElevationGrid([lod0, lod1]).grid,
    new THREE.Vector3(0, 8, 10),
    0,
  ).waterY,
  4,
);
const bounds = { minX: -32, minZ: -32, maxX: 32, maxZ: 32 };
const half = (): number => 0.5;
const pond = mkW('pond_LOD0', 2);
pond.position.set(-16, 2, -16);
const skirt = new THREE.Mesh(
  new THREE.PlaneGeometry(2400, 2400).rotateX(-Math.PI / 2),
  pond.material,
);
skirt.position.y = 10;
const uwCtrl = createAshfoxUnderwaterController(undefined, bounds);
const set = new Set([pond, skirt]);
assert.equal(uwCtrl.refreshMeshes(set, 10), true);
assert.equal(uwCtrl.refreshMeshes(set, 10), false);
assert.equal(
  resolveCameraWaterSample(uwCtrl.getWaterGrid(), new THREE.Vector3(20, 4, 20), 10).submerged,
  false,
);
assert.equal(
  resolveCameraWaterSample(uwCtrl.getWaterGrid(), new THREE.Vector3(200, 4, 200), 10).submerged,
  true,
);

// 1b. Buffer mutation, index replacement & interleaved updates refresh the grid and stationary camera.
const bufMesh = mkW('buf_LOD0', 0);
const bufCtrl = createAshfoxUnderwaterController(undefined, bounds);
const bufSet = new Set([bufMesh]);
const bufScene = new THREE.Scene();
const bufCam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
bufCam.position.set(0, 1, 0);
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), true);
assert.equal(bufCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 0);
bufMesh.geometry.translate(0, 3, 0);
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), true);
const freshCtrl = createAshfoxUnderwaterController(undefined, bounds);
freshCtrl.refreshMeshes(bufSet, 0);
assert.deepEqual(
  resolveCameraWaterSample(bufCtrl.getWaterGrid(), bufCam.position, 0),
  resolveCameraWaterSample(freshCtrl.getWaterGrid(), bufCam.position, 0),
);
assert.equal(resolveCameraWaterSample(bufCtrl.getWaterGrid(), bufCam.position, 0).waterY, 3);
assert.equal(bufCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 1);
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), false);
bufMesh.geometry.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 0, 0]), 1));
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), true);
assert.equal(resolveCameraWaterSample(bufCtrl.getWaterGrid(), bufCam.position, 0).submerged, false);
assert.equal(bufCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 0);
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), false);
const ib = new THREE.InterleavedBuffer(new Float32Array([-4, 0, -4, 8, 0, -4, -4, 0, 8]), 3);
bufMesh.geometry.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0));
bufMesh.geometry.setIndex([0, 2, 1]);
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), true);
assert.equal(bufCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 0);
ib.array[1] = ib.array[4] = ib.array[7] = 3;
ib.needsUpdate = true;
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), true);
assert.equal(bufCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 1);
assert.equal(bufCtrl.refreshMeshes(bufSet, 0), false);
// 1c. Stale bounding boxes refresh before empty-box rejection and dynamic bounds selection.
const sAt = (g: ReturnType<typeof bufCtrl.getWaterGrid>, p: THREE.Vector3) =>
  resolveCameraWaterSample(g, p, 0);
const [farPt, nearPt, originPt] = [
  new THREE.Vector3(500, -1, 0),
  new THREE.Vector3(64, -1, 0),
  new THREE.Vector3(0, -1, 0),
];
const shiftGeo = new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2);
const shiftMesh = new THREE.Mesh(shiftGeo, bufMesh.material);
const [shiftCtrl, shiftSet] = [createAshfoxUnderwaterController(), new Set([shiftMesh])];
bufCam.position.copy(farPt);
assert.equal(shiftCtrl.refreshMeshes(shiftSet, 0), true);
assert.equal(shiftCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 0);
const shiftPos = shiftGeo.getAttribute('position') as THREE.BufferAttribute;
for (let i = 0; i < shiftPos.count; i += 1) shiftPos.setX(i, shiftPos.getX(i) + 64);
shiftPos.needsUpdate = true;
const staleClone = (g: THREE.BufferGeometry) => {
  const m = new THREE.Mesh(g.clone(), bufMesh.material);
  m.geometry.boundingBox = g.boundingBox!.clone();
  return m;
};
const shiftStale = staleClone(shiftGeo);
const shiftRefMesh = new THREE.Mesh(shiftGeo.clone(), bufMesh.material);
shiftRefMesh.geometry.computeBoundingBox();
assert.equal(shiftCtrl.refreshMeshes(shiftSet, 0), true);
const [shiftGrid, shiftRef] = [
  shiftCtrl.getWaterGrid(),
  buildWaterElevationGrid([shiftRefMesh]).grid,
];
assert.deepEqual(
  [shiftGrid.minX, shiftGrid.minZ, shiftGrid.skirtY, sAt(shiftGrid, farPt).submerged],
  [shiftRef.minX, shiftRef.minZ, shiftRef.skirtY, false],
);
assert.equal(buildWaterElevationGrid([shiftStale]).grid.minX, shiftRef.minX);
assert.deepEqual(sAt(shiftGrid, nearPt), sAt(shiftRef, nearPt));
assert.equal(shiftCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 0);
assert.equal(shiftCtrl.refreshMeshes(shiftSet, 0), false);
const emptyGeo = new THREE.BufferGeometry().setAttribute(
  'position',
  new THREE.BufferAttribute(new Float32Array([]), 3),
);
const emptyMesh = new THREE.Mesh(emptyGeo, bufMesh.material);
const [emptyCtrl, emptySet] = [
  createAshfoxUnderwaterController(undefined, bounds),
  new Set([emptyMesh]),
];
bufCam.position.copy(originPt);
assert.equal(emptyCtrl.refreshMeshes(emptySet, 0), true);
assert.equal(emptyCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 0);
assert.equal(emptyCtrl.refreshMeshes(emptySet, 0), false);
emptyGeo.setAttribute(
  'position',
  new THREE.BufferAttribute(new Float32Array([-8, 0, -8, 16, 0, -8, -8, 0, 16]), 3),
);
const emptyStale = staleClone(emptyGeo);
assert.equal(emptyCtrl.refreshMeshes(emptySet, 0), true);
assert.equal(sAt(emptyCtrl.getWaterGrid(), originPt).submerged, true);
assert.equal(sAt(buildWaterElevationGrid([emptyStale], bounds).grid, originPt).submerged, true);
assert.equal(emptyCtrl.updateUnderwater(bufScene, bufCam, new Set(), half), 1);
assert.equal(emptyCtrl.refreshMeshes(emptySet, 0), false);
[shiftCtrl, emptyCtrl].forEach((c) => c.dispose(bufScene));
[shiftMesh, shiftStale, shiftRefMesh, emptyMesh, emptyStale].forEach((m) => m.geometry.dispose());

bufCtrl.dispose(bufScene);
freshCtrl.dispose(bufScene);
bufMesh.geometry.dispose();
(bufMesh.material as THREE.Material).dispose();

// 2. Atmosphere + mounted water lifecycle & underwater state transitions.
const scene = new THREE.Scene();
const root = new THREE.Group();
const hzMesh = Object.assign(
  new THREE.Mesh(
    new THREE.BoxGeometry(2, 2, 2),
    new THREE.MeshStandardMaterial({ name: 'world_horizon' }),
  ),
  { name: 'world_horizon_mesh' },
);
const waterMesh = mkW('c_0_0_water', 0);
root.add(hzMesh, waterMesh);
scene.add(root);

const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
cam.position.set(0, 6, 0);
const atmo = createAshfoxWorldAtmosphere(scene);
atmo.attach(root, cam);
atmo.setEnabled(true);
assert.equal(hzMesh.castShadow, false);
atmo.update(cam, 0.016);

const mounted = mountWorldWater(root);
cam.position.set(0, -2, 0);
mounted.prepareCamera(scene, cam);
const aerial = (scene.userData as { __ashfoxAerial?: Record<string, { value: unknown }> })
  .__ashfoxAerial;
assert.ok((aerial?.uAshfoxUnderwater?.value as number) > 0.9);
cam.position.set(0, 4, 0);
mounted.prepareCamera(scene, cam);
assert.equal(aerial?.uAshfoxUnderwater?.value, 0);

mounted.dispose();
atmo.dispose();
uwCtrl.dispose(scene);
assert.equal((scene.userData as { __ashfoxAerial?: unknown }).__ashfoxAerial, undefined);
[lod0, lod1, pond, hzMesh, waterMesh].forEach((m) => {
  m.geometry.dispose();
  (m.material as THREE.Material).dispose();
});

// 3. Attached-root removal, equal-size replacement, empty release, reattachment & fast path.
for (const origFog of [null, new THREE.FogExp2('#88aacc', 0.002)]) {
  const [ms, mr] = [new THREE.Scene(), new THREE.Group()];
  const mc = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
  const ma = { uAshfoxUnderwater: { value: 0 }, uAshfoxUnderwaterDensity: { value: 0 } };
  ((ms.fog = origFog), (ms.userData.__ashfoxAerial = ma));
  const [hi, lo, rep] = [mkW('c_0_0_water', 10), mkW('c_0_1_water', 2), mkW('c_0_2_water', 10)];
  const origMats = [hi, lo, rep].map((x) => x.material as THREE.Material);
  (mr.add(hi, lo), ms.add(mr), mc.position.set(0, 8, 0));
  const m = mountWorldWater(mr);
  let wm = 0;
  for (const x of [hi, rep]) {
    const f = x.updateWorldMatrix.bind(x);
    x.updateWorldMatrix = (...a) => ((wm += 1), f(...a));
  }
  const okWet = (on: boolean) => {
    const d = ma.uAshfoxUnderwaterDensity.value;
    assert.deepEqual(
      [ma.uAshfoxUnderwater.value, on ? d > 0 : d === 0, ms.fog !== origFog],
      [on ? 1 : 0, true, on],
    );
    assert.equal(ms.userData.__ashfoxUnderwater, on ? 1 : 0);
  };
  const step = (c = true) => (m.update(0.016), c && m.prepareCamera(ms, mc));
  (step(), okWet(true), (wm = 0), step(), assert.equal(wm, 0));
  (mr.remove(hi), step(), okWet(false));
  (mr.remove(lo), mr.add(rep), step(), okWet(true), (wm = 0), step(), assert.equal(wm, 0));
  const repMat = rep.material;
  (mr.remove(rep), step(false), okWet(false));
  (mr.add(rep), step(), okWet(true), assert.equal(rep.material, repMat));
  (m.dispose(), m.dispose(), okWet(false));
  ([hi, lo, rep].forEach((x) => x.geometry.dispose()), origMats.forEach((mat) => mat.dispose()));
}

// 4. Water SSR confidence & miss handoff contract on compiled GLSL3 fragment shader.
const ssrMesh = mkW('ssr_contract_water', 0);
const ssrMat = createAshfoxWaterMaterial(new Set([ssrMesh]));
const ssrFrag = ssrMat.fragmentShader;
assert.equal(/max\(\s*hitThicknessConf\s*,/.test(ssrFrag), false, 'no hit confidence floor');
assert.equal(ssrFrag.includes('smoothstep(-0.15,'), false, 'no submerged hit height acceptance');
assert.equal(ssrFrag.includes('reflV * 400.0'), false, 'no finite sky projection distortion');
assert.equal(ssrFrag.includes('amp * 0.082'), false, 'no overscaled directional wave slope');
for (const token of [
  'prevInFront && diff <= thickness',
  'refinedDiff = refinedRayZ - refinedSceneZ',
  'smoothstep(0.0, 0.14, hitWorld.y - worldPos.y)',
  'hitThicknessConf',
  'if (!sawOcclusion)',
  'uSceneProjection * vec4(reflV, 0.0)',
  'clear * 0.85',
]) {
  assert.ok(ssrFrag.includes(token), `missing SSR continuity contract: ${token}`);
}
ssrMat.dispose();
ssrMesh.geometry.dispose();
(ssrMesh.material as THREE.Material).dispose();
