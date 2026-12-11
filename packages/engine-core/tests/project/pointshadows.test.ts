import assert from 'node:assert/strict';
import * as THREE from 'three';
import vectors from '../../../../library/sdk/spec/pointShadowVectors.json';
import { LOOK_QUALITY_TIERS } from '../../../../library/sdk/spec/look';
import {
  POINT_SHADOW_MAX_AGE,
  createPointShadowSchedule,
  pointShadowFaceMask,
  pointShadowChangeMask,
  type PointShadowBounds,
} from '../../../../library/sdk/spec/pointShadows';
import '../../../../library/sdk/three/adapters/v185';
import { createWorldPointShadows } from '../../../../library/sdk/three/core/worldPointShadows';
import { createPointShadowRenderer } from '../../../../library/sdk/three/adapters/v185/pointShadowFace';
import { mockRenderer, renderShadowDraws } from '../support/csmrenderer';

const light = { position: [0, 0, 0] as const, radius: 10 };
const box = (min: PointShadowBounds['min'], max: PointShadowBounds['max']): PointShadowBounds => ({
  min,
  max,
});
const x = box([2, -0.5, -0.5], [3, 0.5, 0.5]);
const y = box([-0.5, 2, -0.5], [0.5, 3, 0.5]);

// The engine-neutral JSON vectors also serve the staged native adopters.
const tuple = (values: readonly number[]): PointShadowBounds['min'] => {
  assert.equal(values.length, 3);
  return [values[0]!, values[1]!, values[2]!];
};
assert.deepEqual(vectors.faceOrder, ['+X', '-X', '+Y', '-Y', '+Z', '-Z']);
assert.deepEqual(vectors.light, light);
for (const { min, max, mask } of vectors.intersections)
  assert.equal(pointShadowFaceMask(light, box(tuple(min), tuple(max))), mask);
assert.equal(pointShadowFaceMask({ position: [20, 0, 0], radius: 10 }, x), 0);
assert.equal(pointShadowChangeMask(light, x, y), 5);
assert.equal(pointShadowChangeMask(light, x, undefined), 1);
assert.equal(pointShadowChangeMask(light, undefined, y), 4);

const schedule = createPointShadowSchedule();
const budget = LOOK_QUALITY_TIERS.high.pointShadowFacesPerFrame;
assert.equal(budget, vectors.initialActivation.budget);
for (const id of vectors.initialActivation.lights) assert.ok(schedule.activate(id, light, 0));
assert.equal(schedule.fade(3), 0);
for (const { frame, jobs: expected, fade } of vectors.initialActivation.frames) {
  const jobs = schedule.plan(frame, budget);
  assert.equal(jobs.length, budget);
  assert.deepEqual(
    jobs.map(({ light, face }) => [light, face]),
    expected,
  );
  for (const job of jobs) schedule.complete(job);
  assert.deepEqual(
    vectors.initialActivation.lights.map((id) => schedule.fade(id)),
    fade,
  );
}
assert.equal(schedule.fade(4), 1);
assert.equal(schedule.activate(3, light, 4), false);
assert.deepEqual(schedule.plan(4, budget), []);
schedule.invalidate(x, y, 4);
assert.equal(schedule.dirtyMask(3), 5);
assert.equal(schedule.dirtyMask(4), 5);
schedule.invalidate(undefined, box([15, 15, 15], [16, 16, 16]), 5);
assert.deepEqual(schedule.plan(5, budget), [
  { light: 3, face: 0, dirtySince: 4, staticDirty: true },
  { light: 3, face: 2, dirtySince: 4, staticDirty: true },
  { light: 4, face: 0, dirtySince: 4, staticDirty: true },
]);
for (const job of schedule.plan(5, budget)) schedule.complete(job);
assert.ok(schedule.activate(3, { ...light, radius: 11 }, 6));
assert.equal(schedule.fade(3), 0);
assert.equal(schedule.dirtyMask(3), 63);
// Activation priority spends only spare deadline capacity.
assert.equal(schedule.plan(6, budget)[0]!.light, 3);

// The high tier's entire metro-night capacity (two cubes, twelve faces) can
// be dirty continuously, including repeated reactivations. No surviving job
// may age beyond the four-frame deadline.
const dense = createPointShadowSchedule();
dense.activate(0, light, 0);
for (let frame = 0; frame < 100; frame++) {
  dense.deactivate(1);
  dense.activate(1, light, frame);
  dense.invalidate(undefined, box([-1, -1, -1], [1, 1, 1]), frame);
  const jobs = dense.plan(frame, budget);
  assert.equal(jobs.length, budget);
  for (const job of jobs) {
    assert.ok(frame - job.dirtySince < POINT_SHADOW_MAX_AGE);
    dense.complete(job);
  }
  // Check the remaining queue, not only rendered jobs (starvation would otherwise pass).
  assert.ok(
    dense.plan(frame, 12).every((job) => frame - job.dirtySince < POINT_SHADOW_MAX_AGE - 1),
  );
}

function assertAdapterInvalidation(): void {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const { renderer, cubeClears, depthBlits, pointDraws } = mockRenderer(scene);
  const controller = createWorldPointShadows(budget);
  controller.attach(scene);
  const lamp = new THREE.PointLight(0xffffff, 10, 10);
  lamp.shadow.mapSize.set(256, 256);
  scene.add(lamp);
  const caster = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshStandardMaterial(),
  );
  caster.position.x = 3;
  caster.castShadow = true;
  scene.add(caster);
  const step = () => {
    controller.advance();
    renderShadowDraws(renderer, scene, camera);
  };
  try {
    controller.replaceSource(lamp);
    controller.select(lamp, true);
    step();
    assert.equal(lamp.shadow.intensity, 0.5);
    assert.equal(lamp.intensity, 5);
    step();
    assert.equal(lamp.shadow.intensity, 1);
    assert.equal(lamp.intensity, 10);
    const map = lamp.shadow.map;
    assert.ok(map);
    assert.equal(pointDraws(), 1);
    cubeClears.length = 0;
    depthBlits.length = 0;
    step();
    step();
    assert.deepEqual(cubeClears, []);
    assert.deepEqual(depthBlits, []);
    // Plain caster moves: promoted to dynamic (erases static face 0 once, draws dynamic face 2).
    caster.position.set(0, 3, 0);
    step();
    assert.deepEqual(
      cubeClears.map(({ face }) => face),
      [0],
    );
    assert.deepEqual(
      depthBlits.map(({ face }) => face),
      [0, 2],
    );
    assert.equal(pointDraws(), 2);
    assert.equal(lamp.shadow.map, map);
    cubeClears.length = 0;
    depthBlits.length = 0;
    caster.visible = false; // dynamic hide -> blit-only erase on face 2, no static clear
    step();
    assert.deepEqual(cubeClears, []);
    assert.deepEqual(
      depthBlits.map(({ face }) => face),
      [2],
    );
    caster.visible = true;
    caster.position.set(0, 0, -3);
    cubeClears.length = 0;
    depthBlits.length = 0;
    step();
    assert.deepEqual(cubeClears, []);
    assert.deepEqual(
      depthBlits.map(({ face }) => face),
      [5],
    );
    cubeClears.length = 0;
    depthBlits.length = 0;
    scene.remove(caster);
    step();
    assert.deepEqual(cubeClears, []);
    assert.deepEqual(
      depthBlits.map(({ face }) => face),
      [5],
    );
    caster.position.set(0, 0, -20);
    scene.add(caster);
    cubeClears.length = 0;
    depthBlits.length = 0;
    step();
    assert.deepEqual(cubeClears, []);
    assert.deepEqual(depthBlits, []);
    lamp.position.x = 1;
    step();
    assert.notEqual(lamp.shadow.map, map);
    assert.equal(lamp.shadow.intensity, 0.5);
    controller.select(lamp, false);
    assert.equal(lamp.shadow.map, null);
  } finally {
    controller.dispose();
    caster.geometry.dispose();
    caster.material.dispose();
    lamp.dispose();
  }
}
assertAdapterInvalidation();

function assertIsolatedCascadeSubmissions(): void {
  for (const spec of Object.values(LOOK_QUALITY_TIERS)) {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const { renderer, pointDraws } = mockRenderer(scene);
    const controller = createWorldPointShadows(spec.pointShadowFacesPerFrame);
    const caster = new THREE.Mesh(
      new THREE.BoxGeometry(12, 12, 12),
      new THREE.MeshStandardMaterial(),
    );
    caster.castShadow = true;
    scene.add(caster);
    const counts = Array<number>(spec.csmCascades).fill(0);
    const cascades = counts.map((_, i) => {
      const sun = new THREE.DirectionalLight();
      sun.castShadow = true;
      const update = sun.shadow.updateMatrices.bind(sun.shadow);
      sun.shadow.updateMatrices = (light) => {
        counts[i]!++;
        update(light);
      };
      scene.add(sun);
      return sun;
    });
    const lamps = Array.from({ length: spec.shadowedPointLights }, () => {
      const lamp = new THREE.PointLight(0xffffff, 10, 10);
      scene.add(lamp);
      controller.select(lamp, true);
      return lamp;
    });
    // Model r185's nested renderer.render -> WebGLShadowMap.render, not just its
    // final caster draws: the face call must enter with native updates suppressed.
    const render = renderer.render.bind(renderer);
    renderer.render = (pass, view) => {
      assert.equal(renderer.shadowMap.autoUpdate, false);
      assert.equal(renderer.shadowMap.needsUpdate, false);
      renderShadowDraws(renderer, pass as THREE.Scene, view);
      render(pass, view);
    };
    controller.attach(scene);
    try {
      for (const autoUpdate of [true, false]) {
        controller.advance();
        caster.position.x += 0.25; // All faces remain dirty in both frames.
        renderer.shadowMap.autoUpdate = autoUpdate;
        renderer.shadowMap.needsUpdate = !autoUpdate;
        counts.fill(0);
        const before = pointDraws();
        renderShadowDraws(renderer, scene, camera);
        assert.equal(pointDraws() - before, spec.pointShadowFacesPerFrame);
        assert.deepEqual(
          counts,
          counts.map(() => 1),
          'one render per scheduled CSM cascade',
        );
        assert.equal(renderer.shadowMap.autoUpdate, autoUpdate);
        assert.equal(renderer.shadowMap.needsUpdate, false, 'main pass consumes requested update');
      }
    } finally {
      controller.dispose();
      for (const light of [...cascades, ...lamps]) light.dispose();
      caster.geometry.dispose();
      caster.material.dispose();
    }
  }
}
assertIsolatedCascadeSubmissions();

function assertFaceStateRestoredOnError(): void {
  const scene = new THREE.Scene();
  const { renderer } = mockRenderer(scene);
  const faces = createPointShadowRenderer();
  const lamp = new THREE.PointLight(0xffffff, 10, 10);
  const camera = new THREE.PerspectiveCamera();
  const target = new THREE.WebGLCubeRenderTarget(64);
  const material = new THREE.MeshStandardMaterial();
  const caster = new THREE.Mesh(new THREE.BoxGeometry(), material);
  scene.add(caster);
  renderer.setRenderTarget(target, 4, 1);
  renderer.shadowMap.autoUpdate = true;
  renderer.shadowMap.needsUpdate = true;
  renderer.render = () => {
    assert.equal(renderer.shadowMap.autoUpdate, false);
    assert.equal(renderer.shadowMap.needsUpdate, false);
    throw new Error('face draw failed');
  };
  try {
    faces.prepareCube(renderer, lamp);
    assert.throws(
      () => faces.renderStaticFace(renderer, lamp, 2, [caster], camera),
      /face draw failed/,
    );
    assert.throws(
      () => faces.renderDynamicFace(renderer, lamp, 2, [caster], camera, false),
      /face draw failed/,
    );
    assert.equal(renderer.getRenderTarget(), target);
    assert.equal(renderer.getActiveCubeFace(), 4);
    assert.equal(renderer.getActiveMipmapLevel(), 1);
    assert.equal(renderer.autoClear, true);
    assert.equal(renderer.shadowMap.autoUpdate, true);
    assert.equal(renderer.shadowMap.needsUpdate, true);
    assert.equal(caster.material, material);
    assert.equal(caster.parent, scene);
  } finally {
    faces.releaseCube(lamp);
    faces.dispose();
    lamp.dispose();
    target.dispose();
    caster.geometry.dispose();
    material.dispose();
  }
}
assertFaceStateRestoredOnError();
