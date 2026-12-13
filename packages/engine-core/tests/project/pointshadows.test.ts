import assert from 'node:assert/strict';
import * as THREE from 'three';
import vectors from '../../../../packages/library/sdk/spec/pointShadowVectors.json';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  POINT_SHADOW_FADE_FRAMES,
  POINT_SHADOW_MAX_AGE,
  createPointShadowSchedule,
  pointShadowFaceMask,
  pointShadowChangeMask,
  type PointShadowBounds,
} from '../../../../packages/library/sdk/spec/pointShadows';
import '../../../../packages/library/sdk/three/adapters/v185';
import { createWorldLighting } from '../../../../packages/library/sdk/three/core/worldLights';
import { createWorldPointShadows } from '../../../../packages/library/sdk/three/core/worldPointShadows';
import { createPointShadowRenderer } from '../../../../packages/library/sdk/three/adapters/v185/pointShadowFace';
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
assert.equal(schedule.fade(3, 0), 0);
for (const { frame, jobs: expected, fade } of vectors.initialActivation.frames) {
  const jobs = schedule.plan(frame, budget);
  assert.equal(jobs.length, expected.length);
  assert.deepEqual(
    jobs.map(({ light, face }) => [light, face]),
    expected,
  );
  for (const job of jobs) schedule.complete(job, frame);
  assert.deepEqual(
    vectors.initialActivation.lights.map((id) => schedule.fade(id, frame)),
    fade,
  );
}
assert.equal(schedule.fade(4, 6), 1);
assert.equal(schedule.activate(3, light, 7), false);
assert.deepEqual(schedule.plan(7, budget), []);
schedule.invalidate(x, y, 7);
assert.equal(schedule.fade(3, 7), 1, 'subsequent dirty faces keep a complete cube faded in');
assert.equal(schedule.dirtyMask(3), 5);
assert.equal(schedule.dirtyMask(4), 5);
schedule.invalidate(undefined, box([15, 15, 15], [16, 16, 16]), 8);
assert.deepEqual(schedule.plan(8, budget), [
  { light: 3, face: 0, dirtySince: 7, staticDirty: true },
  { light: 3, face: 2, dirtySince: 7, staticDirty: true },
  { light: 4, face: 0, dirtySince: 7, staticDirty: true },
]);
for (const job of schedule.plan(8, budget)) schedule.complete(job, 8);
assert.ok(schedule.activate(3, { ...light, radius: 11 }, 9));
assert.equal(schedule.fade(3, 9), 0);
assert.equal(schedule.dirtyMask(3), 63);
// Activation priority spends only spare deadline capacity.
assert.equal(schedule.plan(9, budget)[0]!.light, 3);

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
    dense.complete(job, frame);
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
    assert.equal(lamp.shadow.intensity, 0);
    assert.equal(lamp.intensity, 10);
    // Frame 1 (3 of 6 faces): incomplete cube keeps shadow off and never dims the lamp.
    step();
    assert.equal(lamp.shadow.intensity, 0);
    assert.equal(lamp.intensity, 10);
    // Frame 2 (6 of 6 faces populated): shadow fade begins; lamp output stays scheduled.
    step();
    assert.equal(lamp.shadow.intensity, 1 / POINT_SHADOW_FADE_FRAMES);
    assert.equal(lamp.intensity, 10);
    const map = lamp.shadow.map;
    assert.ok(map);
    assert.equal(pointDraws(), 1);
    cubeClears.length = 0;
    depthBlits.length = 0;
    for (let f = 2; f <= POINT_SHADOW_FADE_FRAMES; f++) {
      step();
      assert.equal(lamp.shadow.intensity, f / POINT_SHADOW_FADE_FRAMES);
      assert.equal(lamp.intensity, 10);
    }
    assert.equal(lamp.shadow.intensity, 1);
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
    assert.equal(lamp.shadow.intensity, 0, 'moved lamp hides shadow while cube is incomplete');
    assert.equal(lamp.intensity, 10, 'moved lamp keeps full scheduled output');
    step();
    assert.equal(lamp.shadow.intensity, 1 / POINT_SHADOW_FADE_FRAMES);
    assert.equal(lamp.intensity, 10);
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

function assertScheduledLampOutputAndPostCubeShadowFade(): void {
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  scene.add(root);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 2, 0);
  camera.lookAt(0, 2, 10);
  camera.updateMatrixWorld();
  const { renderer } = mockRenderer(scene);
  const lighting = createWorldLighting(
    root,
    {
      defaultStage: 'night',
      timeStages: [],
      weatherPresets: [],
      nightLights: [
        {
          id: 'lamp_a',
          sourceKind: 'poi',
          fixture: 'street_lamp',
          position: [-3, 3, 8],
          color: '#ffc27a',
          radius: 12,
          intensity: 45,
          shadow: true,
          flicker: 0,
        },
        {
          id: 'lamp_b',
          sourceKind: 'poi',
          fixture: 'street_lamp',
          position: [3, 3, 12],
          color: '#ffc27a',
          radius: 12,
          intensity: 45,
          shadow: true,
          flicker: 0,
        },
      ],
    },
    { quality: 'high' },
  );
  lighting.attachPointShadows(scene);
  try {
    // High tier (budget = 3 faces/frame, 2 shadowed lamps):
    // frame 0: lamp 0 renders 3/6 faces -> [0, 0]
    // frame 1: lamp 0 completes 6/6 faces -> [0.25, 0]
    // frame 2: lamp 1 renders 3/6 faces -> [0.5, 0]
    // frame 3: lamp 1 completes 6/6 faces -> [0.75, 0.25]
    // frames 4..6: clean fade completion -> [1, 0.5], [1, 0.75], [1, 1]
    const expectedFades: readonly (readonly [number, number])[] = [
      [0, 0],
      [0.25, 0],
      [0.5, 0],
      [0.75, 0.25],
      [1, 0.5],
      [1, 0.75],
      [1, 1],
    ];
    let scheduledIntensity = 0;
    for (let f = 0; f < expectedFades.length; f++) {
      lighting.update(camera, f === 0 ? 0.1 : 1 / 60);
      const lamps = root
        .getObjectByName('ashfoxWorldLights')!
        .children.filter(
          (c): c is THREE.PointLight => c instanceof THREE.PointLight && c.castShadow,
        );
      assert.equal(lamps.length, 2);
      const before = lamps.map((l) => l.intensity);
      if (f === 0) {
        scheduledIntensity = before[0]!;
        assert.ok(scheduledIntensity > 0, 'scheduled lamp output is positive from frame 0');
      }
      renderShadowDraws(renderer, scene, camera);
      assert.deepEqual(
        lamps.map((l) => l.intensity),
        before,
        `frame ${f}: point-shadow activation must not dim scheduled lamp intensity`,
      );
      assert.ok(
        lamps.every((l) => Math.abs(l.intensity - scheduledIntensity) < 1e-6),
        `frame ${f}: scheduled lamp output remains full across activation`,
      );
      assert.deepEqual(
        lamps.map((l) => l.shadow.intensity),
        [...expectedFades[f]!],
        `frame ${f}: shadow fades in only after all 6 cube faces are populated`,
      );
    }
  } finally {
    lighting.dispose();
  }
}
assertScheduledLampOutputAndPostCubeShadowFade();
