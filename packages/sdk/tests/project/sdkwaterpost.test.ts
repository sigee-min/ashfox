import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAshfoxWorldAtmosphere } from '../../../library/sdk/three/adapters/v185';
import { mountWater as mountWorldWater } from '../support/watermount';

const mkW = (name: string, y: number) => {
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({
      name: 'world_leaf_block',
      side: THREE.DoubleSide,
      userData: { ashfoxWater: {} },
    }),
  );
  m.name = name;
  m.position.y = y;
  return m;
};

// Atmosphere + mounted water lifecycle & underwater state transitions.
const scene = new THREE.Scene();
const root = new THREE.Group();
const hzMesh = Object.assign(
  new THREE.Mesh(
    new THREE.BoxGeometry(2, 2, 2),
    new THREE.MeshStandardMaterial({ name: 'world_water' }),
  ),
  { userData: { ashfoxRole: 'horizon' } },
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
assert.equal(aerial?.uAshfoxUnderwater?.value, 0);
cam.position.set(0, 4, 0);
mounted.prepareCamera(scene, cam);
assert.equal(aerial?.uAshfoxUnderwater?.value, 0);

mounted.dispose();
atmo.dispose();
assert.equal((scene.userData as { __ashfoxAerial?: unknown }).__ashfoxAerial, undefined);
[hzMesh, waterMesh].forEach((m) => {
  m.geometry.dispose();
  (m.material as THREE.Material).dispose();
});
