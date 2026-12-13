import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { AshfoxRuntime, AshfoxWorldHandle } from '../../../library/sdk/three/adapters/v185';

export async function checkCrowdWetTicks(
  runtime: AshfoxRuntime,
  world: AshfoxWorldHandle,
  scene: THREE.Scene,
) {
  const parent = new THREE.Group();
  scene.add(parent);
  const size = 10_000;
  const crowd = await runtime.createCrowd('hero', size, {
    world,
    parent,
    batBuffer: new Uint16Array(12),
  });
  const matrices = new Set(crowd.meshes.map((mesh) => mesh.instanceMatrix));
  assert.equal(matrices.size, 2);
  assert.equal(crowd.meshes.length, 3);
  let reads = 0;
  for (const mesh of crowd.meshes) {
    const read = mesh.getMatrixAt.bind(mesh);
    mesh.getMatrixAt = (i, matrix) => {
      // A commit also reads the dirty tail block for bounds. Count visits
      // to the untouched first slot to isolate full exposure passes.
      if (i === 0) reads++;
      return read(i, matrix);
    };
  }
  const check = (value: number) => {
    for (const mesh of crowd.meshes)
      assert.equal(mesh.geometry.getAttribute('aAshfoxWetExposure').getX(size - 1), value);
  };
  runtime.update(0);
  world.update(0);
  assert.equal(reads, 0);
  crowd.setTransform(size - 1, [8, 0, 8]);
  world.update(0);
  check(0);
  runtime.update(0);
  assert.equal(reads, matrices.size);
  parent.visible = false;
  crowd.setMatrix(size - 1, new THREE.Matrix4().makeTranslation(20, 0, 20));
  runtime.update(0);
  world.update(0);
  assert.equal(reads, matrices.size);
  parent.visible = true;
  runtime.update(0);
  check(1);
  parent.position.set(-12, 0, -12);
  world.update(0);
  check(0);
  world.root.position.x = 16;
  runtime.update(0);
  check(1);
  world.root.position.x = 0;
  crowd.dispose();
  parent.removeFromParent();
}
