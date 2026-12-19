import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  buildWaterElevationGrid,
  createAshfoxUnderwaterController,
  createAshfoxWorldAtmosphere,
  mountAshfoxWorldWater as mountWorldWater,
  resolveCameraWaterSample,
} from '../../../../packages/library/sdk/three/adapters/v185';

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
