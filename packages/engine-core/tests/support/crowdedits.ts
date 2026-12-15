import assert from 'node:assert/strict';
import * as THREE from 'three';
import { pointShadowFaceMask } from '../../../library/sdk/spec/pointShadows';
import { createPointCasterIndex } from '../../../library/sdk/three/core/shadowCasters';
import { syncDynamicLifeWetExposure } from '../../../library/sdk/three/core/worldWetExposure';
import {
  createCrowdGroup,
  type AshfoxCrowdMeta,
  type AshfoxCrowdHandle,
} from '../../../library/sdk/three/adapters/v185';

function playbackBuffers(handle: AshfoxCrowdHandle) {
  const geometry = handle.meshes[0]!.geometry;
  const clip = geometry.getAttribute('aBatClip');
  const state = geometry.getAttribute('aBatState');
  assert.ok(clip instanceof THREE.InstancedBufferAttribute);
  assert.ok(state instanceof THREE.InstancedBufferAttribute);
  return { clip, state };
}

function checkPlayback(handle: AshfoxCrowdHandle) {
  const { clip, state } = playbackBuffers(handle);
  const snapshot = () =>
    [clip, state].map((a) => ({
      values: a.array.slice(),
      version: a.version,
      ranges: structuredClone(a.updateRanges),
    }));
  const before = snapshot();
  for (const i of [0.5, -1, NaN, Infinity, -Infinity, handle.capacity]) {
    assert.equal(handle.play(i, 'jump', { phase: 0.25 }), false);
  }
  for (const name of ['missing', 'toString', 'constructor', '__proto__', 'broken']) {
    assert.equal(handle.play(0, name), false);
  }
  handle.commit();
  assert.deepEqual(snapshot(), before);
  assert.equal(handle.play(0, 'jump', { speed: 0 }), true);
  assert.equal(handle.play(handle.capacity - 1, 'jump', { speed: 0 }), true);
  handle.commit();
  for (const a of [clip, state]) {
    assert.deepEqual(a.updateRanges, [
      { start: 0, count: 4 },
      { start: 4 * (handle.capacity - 1), count: 4 },
    ]);
    assert.deepEqual(a.array.slice(4, -4), before[a === clip ? 0 : 1]!.values.slice(4, -4));
  }
}

function checkSparse(handle: AshfoxCrowdHandle) {
  const { clip, state } = playbackBuffers(handle);
  const mesh = handle.meshes[0]!;
  const color = mesh.instanceColor!;
  const last = handle.capacity - 1;
  handle.root.visible = false;
  handle.setCount(0);
  handle.setTransform(last, [5, 0, 0]);
  handle.play(last, 'jump', { phase: 0.5 });
  handle.setInstanceColor(last, 0.75, 1, 1);
  handle.commit();
  handle.setTransform(0, [2, 0, 0]);
  handle.commit();
  handle.setCount(handle.capacity);
  handle.root.visible = true;
  assert.deepEqual(mesh.instanceMatrix.updateRanges, [
    { start: 0, count: 16 },
    { start: last * 16, count: 16 },
  ]);
  for (const attr of [clip, state, color]) {
    assert.deepEqual(attr.updateRanges, [{ start: last * attr.itemSize, count: attr.itemSize }]);
  }
  assert.equal(clip.getX(last), 1);
  assert.equal(state.getX(last), -0.5);
  assert.equal(color.getX(last), 0.75);
  handle.setTransform(2, [2, 0, 0]);
  handle.setTransform(1, [2, 0, 0]);
  handle.commit();
  assert.deepEqual(mesh.instanceMatrix.updateRanges[0], { start: 0, count: 48 });
  for (let i = 4; i < 400; i += 2) handle.setTransform(i, [1, 0, 0]);
  handle.commit();
  const ranges = mesh.instanceMatrix.updateRanges;
  assert.ok(ranges.length <= 64);
  for (let i = 4; i < 400; i += 2)
    assert.ok(ranges.some((r) => r.start <= 16 * i && r.start + r.count >= 16 * (i + 1)));
}

function checkMotion(handle: AshfoxCrowdHandle, scene: THREE.Scene) {
  handle.setCount(1);
  handle.setTransform(0, [4, 0, 0]);
  handle.commit();
  const index = createPointCasterIndex();
  const camera = new THREE.PerspectiveCamera();
  let changes = 0;
  const collect = () => [...index.collect(scene, camera, () => changes++)];
  const original = collect();
  assert.equal(original.length, 3);
  changes = 0;
  handle.play(0, 'jump');
  handle.update(0);
  const moved = collect();
  assert.equal(changes, 3);
  const light = { position: [0, 0, 0] as const, radius: 20 };
  for (const { bounds } of moved) {
    assert.deepEqual(bounds, original[0]!.bounds);
    const mask = pointShadowFaceMask(light, bounds);
    assert.equal(mask, 5);
    const box = new THREE.Box3(new THREE.Vector3(...bounds.min), new THREE.Vector3(...bounds.max));
    for (const y of [0, 4, 8, 10, 12]) {
      const vertex: [number, number, number] = [4.5, y + 0.5, 0.5];
      assert.ok(box.containsPoint(new THREE.Vector3(...vertex)));
      const face = pointShadowFaceMask(light, { min: vertex, max: vertex });
      assert.equal(mask & face, face);
    }
  }
  changes = 0;
  handle.commit();
  handle.play(0, 'jump');
  handle.update(0);
  collect();
  assert.equal(changes, 0);
  handle.play(0, 'jump', { phase: 0.25 });
  handle.commit();
  collect();
  assert.equal(changes, 3);
}

function checkWet(handle: AshfoxCrowdHandle, other: AshfoxCrowdHandle) {
  const wet = (mesh: THREE.InstancedMesh) => mesh.geometry.getAttribute('aAshfoxWetExposure');
  const attr = wet(handle.meshes[0]!);
  const independent = wet(other.meshes[0]!);
  assert.notEqual(attr, independent);
  assert.equal(attr.array.byteLength, handle.capacity * 4);
  for (const n of [4, 2, 0, 0, 4]) {
    handle.setCount(n);
    if (n === 0) handle.setTransform(3, [9, 0, 0]);
    syncDynamicLifeWetExposure(handle.root, (x) => (x > 8 ? 0 : 1));
    for (const part of handle.meshes) assert.equal(wet(part), attr);
  }
  assert.equal(attr.getX(3), 0);
  handle.dispose();
  syncDynamicLifeWetExposure(other.root, () => 0.5);
  assert.equal(wet(other.meshes[0]!), independent);
  assert.equal(independent.getX(3), 0.5);
}

export function checkCrowdEdits(source: THREE.Mesh, meta: AshfoxCrowdMeta) {
  const template = { scene: new THREE.Group().add(source), animations: [] };
  const idle = { ...meta.clips.idle!, frameCount: 1 };
  const jump = { ...idle, id: 1, startRow: 1, frameCount: 2 };
  const clips = { idle, jump };
  const words = Uint16Array.from(
    [0, 8, 12, 80].flatMap((y) => [1, 0, 0, 0, 0, 1, 0, y, 0, 0, 1, 0]),
    (v) => THREE.DataUtils.toHalfFloat(v),
  );
  const scene = new THREE.Scene();
  const bind = (crowd: AshfoxCrowdMeta) =>
    createCrowdGroup('invalid', template, crowd, words, 1, scene);
  for (const width of [0, -3, NaN, 1.5, 4, 6]) {
    assert.throws(() => bind({ ...meta, width }), /invalid\.width/);
  }
  for (const scale of [-1, NaN, Infinity]) {
    assert.throws(() => bind({ ...meta, normalScale: [1, scale, 1] }), /invalid\.normalScale/);
  }
  assert.throws(() => bind({ ...meta, height: 5 }), /texture truncated/);
  const create = (n: number, entries: AshfoxCrowdMeta['clips']) =>
    createCrowdGroup('mixed', template, { ...meta, height: 4, clips: entries }, words, n, scene, {
      defaultClip: 'constructor',
    });
  assert.throws(() => create(4, { ...clips, broken: { ...jump, startRow: 3 } }), /clips\.broken/);
  assert.equal(scene.children.length, 0);
  const small = create(4, clips);
  assert.deepEqual(small.clipNames, ['idle', 'jump']);
  assert.equal(playbackBuffers(small).clip.getY(0), 1);
  checkPlayback(small);
  const large = create(10000, Object.assign(Object.create(null), clips, { constructor: idle }));
  checkSparse(large);
  assert.equal(large.play(1, 'constructor'), true);
  checkWet(small, large);
  large.dispose();
  const animated = create(4, clips);
  checkMotion(animated, scene);
  animated.dispose();
  const fixed = create(2, { idle });
  assert.equal(fixed.meshes[0]!.boundingBox!.max.y, 0.5);
  fixed.dispose();
}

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
