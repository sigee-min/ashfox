import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { AshfoxRuntime, AshfoxWorldHandle } from '../../../library/sdk/three/adapters/v185';

function checkDirectEdits(meshes: readonly THREE.InstancedMesh[], index: number, tick: () => void) {
  const [single, first, second] = meshes;
  assert.ok(single && first && second);
  assert.equal(first.instanceMatrix, second.instanceMatrix);
  const exposure = (mesh: THREE.InstancedMesh) =>
    mesh.geometry.getAttribute('aAshfoxWetExposure').getX(index);
  const move = (x: number) => {
    first.setMatrixAt(index, new THREE.Matrix4().makeTranslation(x, 0, x));
    first.instanceMatrix.needsUpdate = true;
    tick();
  };
  move(20);
  assert.equal(exposure(first), 1);
  assert.equal(exposure(second), 1);
  assert.equal(exposure(single), 0);
  first.visible = second.visible = false;
  move(8);
  assert.equal(exposure(second), 1);
  second.visible = true;
  tick();
  assert.equal(exposure(second), 0);
  first.visible = true;
  assert.equal(exposure(first), 0);
}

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
  const tick = () => {
    runtime.update(0);
    world.update(0);
  };
  tick();
  assert.equal(reads, 0);
  crowd.setTransform(size - 1, [8, 0, 8]);
  world.update(0);
  check(0);
  runtime.update(0);
  assert.equal(reads, matrices.size);
  checkDirectEdits(crowd.meshes, size - 1, tick);
  assert.equal(reads, matrices.size + 2);
  parent.visible = false;
  crowd.setMatrix(size - 1, new THREE.Matrix4().makeTranslation(20, 0, 20));
  tick();
  assert.equal(reads, matrices.size + 2);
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
