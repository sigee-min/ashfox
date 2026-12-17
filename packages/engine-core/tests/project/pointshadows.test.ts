import assert from 'node:assert/strict';
import path from 'node:path';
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
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: face-intersection vectors, schedule priority, fade ramp, and 100-frame starvation cap.
{
  const light = { position: [0, 0, 0] as const, radius: 10 };
  const box = (
    min: PointShadowBounds['min'],
    max: PointShadowBounds['max'],
  ): PointShadowBounds => ({
    min,
    max,
  });
  const x = box([2, -0.5, -0.5], [3, 0.5, 0.5]);
  const y = box([-0.5, 2, -0.5], [0.5, 3, 0.5]);
  const tuple = (values: readonly number[]): PointShadowBounds['min'] => {
    assert.equal(values.length, 3);
    return [values[0]!, values[1]!, values[2]!];
  };
  assert.deepEqual(vectors.faceOrder, ['+X', '-X', '+Y', '-Y', '+Z', '-Z']);
  assert.deepEqual(vectors.light, light);
  for (const { min, max, mask } of vectors.intersections) {
    assert.equal(pointShadowFaceMask(light, box(tuple(min), tuple(max))), mask);
  }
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
    assert.deepEqual(
      jobs.map(({ light: l, face }) => [l, face]),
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
  assert.deepEqual([schedule.dirtyMask(3), schedule.dirtyMask(4)], [5, 5]);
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
  assert.equal(schedule.plan(9, budget)[0]!.light, 3);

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
    assert.ok(
      dense.plan(frame, 12).every((job) => frame - job.dirtySince < POINT_SHADOW_MAX_AGE - 1),
    );
  }
}

// 2. Real Chrome WebGL2 execution: real hardware/SwiftShader depth-blit static/dynamic cubemap
//    composition parity, explicit dynamic promotion, multi-material group invalidation,
//    scheduled lamp activation fade, and error state restoration.
const BROWSER_POINT_SHADOWS = `
import * as THREE from 'three';
import '../../../../packages/library/sdk/three/adapters/v185';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { POINT_SHADOW_FADE_FRAMES } from '../../../../packages/library/sdk/spec/pointShadows';
import { createWorldLighting } from '../../../../packages/library/sdk/three/core/worldLights';
import { createWorldPointShadows } from '../../../../packages/library/sdk/three/core/worldPointShadows';
import { markPointCasterDynamic } from '../../../../packages/library/sdk/three/core/shadowCasters';
import { createPointShadowRenderer } from '../../../../packages/library/sdk/three/adapters/v185/pointShadowFace';

const SIZE = 48;

function renderRgba(renderer: THREE.WebGLRenderer, scene: THREE.Scene, cam: THREE.Camera): Uint8Array {
  renderer.setRenderTarget(null);
  renderer.render(scene, cam);
  const px = new Uint8Array(SIZE * SIZE * 4);
  const gl = renderer.getContext();
  gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return px;
}

function maxPixelDiff(a: Uint8Array, b: Uint8Array): number {
  let max = 0;
  for (let i = 0; i < a.length; i += 4) {
    max = Math.max(max, Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!), Math.abs(a[i + 2]! - b[i + 2]!));
  }
  return max;
}

function meanLuma(px: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!;
  return sum / (px.length / 4);
}

export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(SIZE, SIZE);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.BasicShadowMap;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
  const gl = renderer.getContext();
  const baseTextures = renderer.info.memory.textures;

  // A. Static + dynamic depth-blit composition produces identical rendered shadows to a fresh full bake.
  const parityDiffs: number[] = [];
  let shadowDarkensWall = false;
  {
    const cam = new THREE.PerspectiveCamera(75, 1, 0.1, 40);
    cam.position.set(6.0, 0, 0);
    cam.lookAt(9.0, 0, 0);

    const buildScene = () => {
      const s = new THREE.Scene();
      const wall = new THREE.Mesh(
        new THREE.PlaneGeometry(16, 16),
        new THREE.MeshLambertMaterial({ color: 0xffffff }),
      );
      wall.position.set(9.0, 0, 0);
      wall.rotation.y = -Math.PI / 2;
      wall.receiveShadow = true;
      const lamp = new THREE.PointLight(0xffffff, 120, 20, 1.5);
      lamp.castShadow = true;
      lamp.shadow.mapSize.set(128, 128);
      const wallNear = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.6, 0.6), new THREE.MeshLambertMaterial());
      wallNear.position.set(3.5, 0, -0.6);
      wallNear.castShadow = true;
      const wallFar = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.8, 0.8), new THREE.MeshLambertMaterial());
      wallFar.position.set(5.2, 0, 0.7);
      wallFar.castShadow = true;
      const mover = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.5, 0.5), new THREE.MeshLambertMaterial());
      mover.position.set(2.5, 0, 0);
      mover.castShadow = true;
      s.add(wall, lamp, wallNear, wallFar, mover);
      return { s, wall, lamp, wallNear, wallFar, mover };
    };

    const split = buildScene();
    markPointCasterDynamic(split.mover);
    const ctrl = createWorldPointShadows(6);
    ctrl.attach(split.s);
    ctrl.select(split.lamp, true);
    // Warm up fade to full shadow intensity.
    for (let f = 0; f <= POINT_SHADOW_FADE_FRAMES + 1; f++) {
      ctrl.advance();
      renderRgba(renderer, split.s, cam);
    }

    const ref = buildScene();
    for (const [x, y, z] of [
      [2.5, 0, 0],
      [4.5, 0, -0.5],
      [-4.0, 0, 0],
    ] as const) {
      split.mover.position.set(x, y, z);
      ref.mover.position.set(x, y, z);
      split.s.updateMatrixWorld(true);
      ref.s.updateMatrixWorld(true);
      ctrl.advance();
      const splitPx = renderRgba(renderer, split.s, cam);
      const refCtrl = createWorldPointShadows(6);
      refCtrl.attach(ref.s);
      refCtrl.select(ref.lamp, true);
      for (let f = 0; f <= POINT_SHADOW_FADE_FRAMES + 1; f++) {
        refCtrl.advance();
        renderRgba(renderer, ref.s, cam);
      }
      const refPx = renderRgba(renderer, ref.s, cam);
      parityDiffs.push(maxPixelDiff(splitPx, refPx));
      if (x === 2.5) {
        // Unshadowed bright pixel vs shadowed center pixel.
        const minLuma = Math.min(...Array.from({ length: SIZE * SIZE }, (_, i) => splitPx[i * 4]!));
        const maxLuma = Math.max(...Array.from({ length: SIZE * SIZE }, (_, i) => splitPx[i * 4]!));
        shadowDarkensWall = maxLuma - minLuma > 40;
      }
      refCtrl.dispose();
    }
    ctrl.dispose();
    for (const g of [split, ref]) {
      g.lamp.dispose();
      for (const m of [g.wall, g.wallNear, g.wallFar, g.mover]) { m.geometry.dispose(); m.material.dispose(); }
    }
  }

  // B. Explicit markPointCasterDynamic erases static footprint in WebGL2 cubemap + multi-material group invalidation.
  let promotionClearedShadow = false;
  let groupHideBrightened = false;
  let groupRestoreMatched = false;
  {
    const cam = new THREE.PerspectiveCamera(75, 1, 0.1, 40);
    cam.position.set(5.0, 0, 0);
    cam.lookAt(9.0, 0, 0);
    const scene = new THREE.Scene();
    const wall = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 16),
      new THREE.MeshLambertMaterial({ color: 0xffffff }),
    );
    wall.position.set(9.0, 0, 0);
    wall.rotation.y = -Math.PI / 2;
    wall.receiveShadow = true;
    const lamp = new THREE.PointLight(0xffffff, 120, 20, 1.5);
    lamp.castShadow = true;
    lamp.shadow.mapSize.set(128, 128);
    const caster = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.8, 0.8), new THREE.MeshLambertMaterial());
    caster.position.set(3.0, 0, 0);
    caster.castShadow = true;
    scene.add(wall, lamp, caster);

    const ctrl = createWorldPointShadows(6);
    ctrl.attach(scene);
    ctrl.select(lamp, true);
    for (let f = 0; f <= POINT_SHADOW_FADE_FRAMES + 1; f++) {
      ctrl.advance();
      renderRgba(renderer, scene, cam);
    }
    const shadowedLuma = meanLuma(renderRgba(renderer, scene, cam));
    // Promote static caster explicitly to dynamic, then move it out of +X face.
    markPointCasterDynamic(caster);
    ctrl.advance();
    renderRgba(renderer, scene, cam);
    caster.position.set(-4.0, 0, 0);
    ctrl.advance();
    const unshadowedLuma = meanLuma(renderRgba(renderer, scene, cam));
    promotionClearedShadow = unshadowedLuma > shadowedLuma + 15;
    scene.remove(caster);

    // Multi-material group visibility toggle & restore invalidates static face.
    const multiGeo = new THREE.BoxGeometry(0.8, 1.0, 1.0);
    for (let i = 0; i < multiGeo.groups.length; i++) multiGeo.groups[i]!.materialIndex = i < 3 ? 0 : 1;
    const matA = new THREE.MeshLambertMaterial();
    const matB = new THREE.MeshLambertMaterial();
    const multi = new THREE.Mesh(multiGeo, [matA, matB]);
    multi.position.set(3.2, 0, 0);
    multi.castShadow = true;
    scene.add(multi);
    ctrl.advance();
    const bothPx = renderRgba(renderer, scene, cam);
    matA.visible = false;
    matB.visible = false;
    ctrl.advance();
    const hiddenPx = renderRgba(renderer, scene, cam);
    groupHideBrightened = meanLuma(hiddenPx) > meanLuma(bothPx) + 15;
    matA.visible = true;
    matB.visible = true;
    ctrl.advance();
    const restoredPx = renderRgba(renderer, scene, cam);
    groupRestoreMatched = maxPixelDiff(bothPx, restoredPx) <= 1;

    ctrl.dispose();
    wall.geometry.dispose(); wall.material.dispose();
    caster.geometry.dispose(); caster.material.dispose();
    multiGeo.dispose(); matA.dispose(); matB.dispose();
    lamp.dispose();
  }

  // C. Scheduled lamp intensity stays constant while shadows fade in over 7 frames on real WebGL2.
  let scheduledFadeExact = true;
  let scheduledLampUnchanged = true;
  {
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    scene.add(root);
    const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 100);
    cam.position.set(0, 2, 0);
    cam.lookAt(0, 2, 10);
    cam.updateMatrixWorld();
    const lighting = createWorldLighting(
      root,
      {
        defaultStage: 'night',
        timeStages: [],
        weatherPresets: [],
        nightLights: [
          { id: 'lamp_a', sourceKind: 'poi', fixture: 'street_lamp', position: [-3, 3, 8], color: '#ffc27a', radius: 12, intensity: 45, shadow: true, flicker: 0 },
          { id: 'lamp_b', sourceKind: 'poi', fixture: 'street_lamp', position: [3, 3, 12], color: '#ffc27a', radius: 12, intensity: 45, shadow: true, flicker: 0 },
        ],
      },
      { quality: 'high' },
    );
    lighting.attachPointShadows(scene);
    const expected: readonly (readonly [number, number])[] = [
      [0, 0], [0.25, 0], [0.5, 0], [0.75, 0.25], [1, 0.5], [1, 0.75], [1, 1],
    ];
    let scheduledIntensity = 0;
    for (let f = 0; f < expected.length; f++) {
      lighting.update(cam, f === 0 ? 0.1 : 1 / 60);
      const lamps = root
        .getObjectByName('ashfoxWorldLights')!
        .children.filter((c): c is THREE.PointLight => c instanceof THREE.PointLight && c.castShadow);
      if (f === 0) scheduledIntensity = lamps[0]!.intensity;
      renderer.render(scene, cam);
      if (!lamps.every((l) => Math.abs(l.intensity - scheduledIntensity) < 1e-6 && scheduledIntensity > 0)) {
        scheduledLampUnchanged = false;
      }
      if (lamps[0]!.shadow.intensity !== expected[f]![0] || lamps[1]!.shadow.intensity !== expected[f]![1]) {
        scheduledFadeExact = false;
      }
    }
    lighting.dispose();
  }

  // D. Face renderer restores real WebGLRenderer state on draw error.
  let errorRestored = false;
  {
    const scene = new THREE.Scene();
    const faces = createPointShadowRenderer();
    const lamp = new THREE.PointLight(0xffffff, 10, 10);
    const cam = new THREE.PerspectiveCamera();
    const target = new THREE.WebGLCubeRenderTarget(32);
    const mat = new THREE.MeshStandardMaterial();
    const caster = new THREE.Mesh(new THREE.BoxGeometry(), mat);
    scene.add(caster);
    renderer.setRenderTarget(target, 4, 1);
    renderer.shadowMap.autoUpdate = true;
    renderer.shadowMap.needsUpdate = true;
    const origRender = renderer.render.bind(renderer);
    let sawSuppressed = true;
    renderer.render = () => {
      if (renderer.shadowMap.autoUpdate !== false || renderer.shadowMap.needsUpdate !== false) sawSuppressed = false;
      throw new Error('face draw failed');
    };
    try {
      faces.prepareCube(renderer, lamp);
      let threwStatic = false;
      let threwDyn = false;
      try { faces.renderStaticFace(renderer, lamp, 2, [caster], cam); } catch { threwStatic = true; }
      try { faces.renderDynamicFace(renderer, lamp, 2, [caster], cam, false); } catch { threwDyn = true; }
      errorRestored =
        threwStatic &&
        threwDyn &&
        sawSuppressed &&
        renderer.getRenderTarget() === target &&
        renderer.getActiveCubeFace() === 4 &&
        renderer.getActiveMipmapLevel() === 1 &&
        renderer.autoClear === true &&
        renderer.shadowMap.autoUpdate === true &&
        renderer.shadowMap.needsUpdate === true &&
        caster.material === mat &&
        caster.parent === scene;
    } finally {
      renderer.render = origRender;
      renderer.setRenderTarget(null);
      faces.releaseCube(lamp);
      faces.dispose();
      lamp.dispose();
      target.dispose();
      caster.geometry.dispose();
      mat.dispose();
    }
  }

  const glErr = gl.getError();
  const leakedTextures = renderer.info.memory.textures - baseTextures;
  renderer.dispose();
  return {
    parityDiffs,
    shadowDarkensWall,
    promotionClearedShadow,
    groupHideBrightened,
    groupRestoreMatched,
    scheduledFadeExact,
    scheduledLampUnchanged,
    errorRestored,
    glErr,
    leakedTextures,
  };
}
`;

const runPointShadows = async (): Promise<void> => {
  const res = await runBrowserModule<{
    parityDiffs: number[];
    shadowDarkensWall: boolean;
    promotionClearedShadow: boolean;
    groupHideBrightened: boolean;
    groupRestoreMatched: boolean;
    scheduledFadeExact: boolean;
    scheduledLampUnchanged: boolean;
    errorRestored: boolean;
    glErr: number;
    leakedTextures: number;
  }>(BROWSER_POINT_SHADOWS, undefined, path.resolve(__dirname, '../support'));
  assert.equal(res.glErr, 0, 'zero WebGL2 errors across point-shadow tests');
  assert.equal(res.shadowDarkensWall, true, 'real point shadow darkens receiver behind occluders');
  for (const [i, diff] of res.parityDiffs.entries()) {
    assert.ok(
      diff <= 2,
      `position ${i}: static+dynamic depth blit matches fresh bake (diff=${diff})`,
    );
  }
  assert.equal(
    res.promotionClearedShadow,
    true,
    'explicit dynamic promotion erased static footprint',
  );
  assert.equal(res.groupHideBrightened, true, 'hiding multi-material groups updates shadow pixels');
  assert.equal(
    res.groupRestoreMatched,
    true,
    'restoring multi-material groups restores shadow pixels',
  );
  assert.equal(
    res.scheduledFadeExact,
    true,
    'shadow fades in cleanly after all 6 cube faces render',
  );
  assert.equal(
    res.scheduledLampUnchanged,
    true,
    'scheduled lamp output stays full across activation',
  );
  assert.equal(res.errorRestored, true, 'renderer & caster state restored on face draw error');
  assert.equal(res.leakedTextures, 0, 'zero leaked GPU textures after disposal');
  console.log('pointshadows: schedule vectors + real WebGL2 depth-blit cubemap shadows verified');
};

registerTest(runPointShadows());
