import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAshfoxWorldAtmosphere } from '../../../library/sdk/three/adapters/v185';
import type { ThreeCsm } from '../../../library/sdk/three/core/adapter';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import { GOLDEN, NIGHT, NOON } from '../support/worldatmo';

const matrices = (light: THREE.DirectionalLight) => {
  light.shadow.updateMatrices(light);
  return [...light.matrixWorld.elements, ...light.shadow.matrix.elements];
};

// Reference the previous two steps independently: r185 bounds, then Ashfox depth snapping.
const reference = (csm: ThreeCsm) => {
  csm.update();
  const basis = new THREE.Matrix4().lookAt(
    new THREE.Vector3(),
    csm.lightDirection,
    new THREE.Vector3(0, 1, 0),
  );
  const inverse = basis.clone().invert();
  return csm.lights.map((light) => {
    const { camera, mapSize } = light.shadow;
    const dx = (camera.right - camera.left) / mapSize.width;
    const dy = (camera.top - camera.bottom) / mapSize.height;
    const p = light.position.applyMatrix4(inverse);
    p.set(
      Math.round(p.x / dx) * dx,
      Math.round(p.y / dy) * dy,
      Math.round(p.z / dx) * dx,
    ).applyMatrix4(basis);
    light.target.position.copy(p).add(csm.lightDirection);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
    return matrices(light);
  });
};

for (const quality of ['mobile', 'balanced', 'high', 'ultra'] as const) {
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial());
  root.add(mesh);
  scene.add(root);
  const camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.25, 1000);
  const atmo = createAshfoxWorldAtmosphere(scene, undefined, { quality });
  try {
    atmo.attach(root, camera);
    atmo.setEnabled(true);
    const csm: ThreeCsm = mesh.material.userData.__ashfoxCsm;
    assert.equal(csm.lights.length, LOOK_QUALITY_TIERS[quality].csmCascades);
    for (const stage of [NOON, GOLDEN, NIGHT]) {
      atmo.setStage(stage);
      for (const x of [-21, 0, 53]) {
        camera.position.set(x, 14, 37);
        camera.lookAt(0, 2, 0);
        camera.fov = 46 + x / 5;
        camera.updateProjectionMatrix();
        atmo.update(camera, 1 / 60);
        const actual = csm.lights.map(matrices);
        const expected = reference(csm);
        for (const [i, values] of actual.entries()) {
          const error = Math.max(...values.map((v, k) => Math.abs(v - expected[i]![k]!)));
          assert.ok(error <= 1e-5, `${quality} ${stage.stage} cascade ${i} matrix error ${error}`);
        }
      }
    }
  } finally {
    atmo.dispose();
    mesh.geometry.dispose();
    mesh.material.dispose();
  }
}
