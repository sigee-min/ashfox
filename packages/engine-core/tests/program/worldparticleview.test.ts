import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import { createWorldParticlesController } from '../../../../packages/library/sdk/three/adapters/v185';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { ALL_STD_PRESETS, cameraLookingAt } from '../support/worldparticles';

// 1. Pure data: priority budgeting — prop emitters keep 100% allocation before area volumes scale down.
const testPriorityPropBeforeArea = (): void => {
  const emitters: WorldAmbientEmitter[] = [
    ...Array.from({ length: 80 }, (_, i): WorldAmbientEmitter => ({
      preset: 'leaf_fall',
      shape: 'box',
      min: [-12, 0, -12],
      max: [12, 8, 12],
      rateScale: 4,
      seed: `vol_${i}`,
      stageMask: 15,
    })),
    ...Array.from({ length: 10 }, (_, i): WorldAmbientEmitter => ({
      preset: 'ember',
      shape: 'point',
      position: [i, 1, 0],
      rateScale: 3,
      seed: `prop_${i}`,
      stageMask: 15,
    })),
  ];
  const ctrl = createWorldParticlesController(new THREE.Group(), emitters, {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  ctrl.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z: 0 });
  const count = (name: string) =>
    ((ctrl.group.getObjectByName(name) as THREE.Mesh).geometry as THREE.InstancedBufferGeometry)
      .instanceCount;
  const emberCount = count('ashfoxWorldParticles_voxel_cube_additive');
  const leafCount = count('ashfoxWorldParticles_cross_card_alpha');
  assert.equal(emberCount, 320);
  assert.equal(emberCount + leafCount, LOOK_QUALITY_TIERS.mobile.ambientParticlesMax);
  ctrl.dispose();
};

// 2. Pure data: frustum culling, distance scaling, elevated/advected plume bounds & coordinate spaces.
const testFrustumDistancePlumeAndCoordSpace = (): void => {
  const chimney: WorldAmbientEmitter = {
    preset: 'chimney_smoke',
    shape: 'point',
    position: [0, 0, -20],
    rateScale: 1,
    seed: 'chimney_cull',
    radius: 0.4,
    stageMask: 15,
  };
  const forest: WorldAmbientEmitter = {
    preset: 'leaf_fall',
    shape: 'box',
    min: [-30, 0, -30],
    max: [30, 10, 30],
    rateScale: 1,
    seed: 'forest_box',
    stageMask: 15,
  };
  const ctrl = createWorldParticlesController(new THREE.Group(), [chimney, forest], {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, undefined, cameraLookingAt([0, 4, 0], [0, 4, -20]));
  assert.ok(ctrl.getStats().visibleParticles > 0 && ctrl.getStats().visibleEmitters === 2);
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, undefined, cameraLookingAt([0, 4, 200], [0, 4, 260]));
  assert.equal(ctrl.getStats().visibleParticles, 0);
  assert.equal(ctrl.getStats().drawCalls, 0);
  ctrl.dispose();

  const pt = createWorldParticlesController(new THREE.Group(), [chimney], {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  const at = (z: number) => {
    pt.update(0.016, 'noon', { x: 0, z: 0 }, { x: 0, z });
    return pt.getStats().visibleParticles;
  };
  const [near, mid, far] = [at(-20), at(18), at(32)];
  assert.ok(near > mid && mid > 0 && far === 0);

  pt.update(
    0.016,
    'noon',
    { x: 0, z: 0 },
    undefined,
    cameraLookingAt([0, 14, 0], [0, 16, -20], 30),
  );
  assert.ok(pt.getStats().visibleParticles > 0);
  pt.update(10, 'noon', { x: 6, z: 0 }, undefined, cameraLookingAt([16, 10, 0], [16, 10, -20], 25));
  assert.ok(pt.getStats().visibleParticles > 0);
  pt.update(
    0.016,
    'noon',
    { x: 6, z: 0 },
    undefined,
    cameraLookingAt([-18, 10, 0], [-18, 10, -20], 25),
  );
  assert.equal(pt.getStats().visibleParticles, 0);

  const unprimed = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 400);
  unprimed.position.set(0, 4, 0);
  unprimed.lookAt(0, 4, 100);
  unprimed.updateMatrixWorld(true);
  pt.update(0.016, 'noon', { x: 0, z: 0 }, undefined, unprimed);
  assert.equal(pt.getStats().visibleParticles, 0);
  unprimed.lookAt(0, 4, -20);
  pt.update(0.016, 'noon', { x: 0, z: 0 }, undefined, unprimed);
  assert.ok(pt.getStats().visibleParticles > 0);

  const rig = new THREE.Group();
  const rigCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 400);
  rig.add(rigCam);
  rig.position.set(0, 4, 200);
  pt.update(0.016, 'noon', { x: 0, z: 0 }, undefined, rigCam);
  assert.equal(pt.getStats().visibleParticles, 0);
  rig.position.set(0, 4, 0);
  pt.update(0.016, 'noon', { x: 0, z: 0 }, undefined, rigCam);
  assert.ok(pt.getStats().visibleParticles > 0);
  pt.dispose();

  const shiftedRoot = new THREE.Group();
  shiftedRoot.position.set(200, 0, 0);
  const shifted = createWorldParticlesController(shiftedRoot, [chimney], {
    quality: 'mobile',
    presets: ALL_STD_PRESETS,
  });
  const wCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 400);
  wCam.position.set(200, 4, 0);
  wCam.lookAt(200, 4, -20);
  for (const [x, visible] of [
    [200, true],
    [400, false],
    [200, true],
  ] as const) {
    shiftedRoot.position.x = x;
    shifted.update(0.016, 'noon', { x: 0, z: 0 }, undefined, wCam);
    assert.equal(shifted.getStats().visibleParticles > 0, visible);
  }
  shifted.dispose();

  const scaledParent = new THREE.Group();
  scaledParent.scale.setScalar(0.1);
  const scaledRoot = new THREE.Group();
  scaledParent.add(scaledRoot);
  const scaledPreset = {
    ...ALL_STD_PRESETS,
    sun_dust: {
      ...ALL_STD_PRESETS.sun_dust!,
      sizeStart: 2.5,
      sizeEnd: 2.5,
      curlStrength: 0,
      buoyancy: 0,
      windCoupling: 0,
      lifetime: 1,
    },
  };
  const sCam = new THREE.PerspectiveCamera(60, 1, 0.25, 400);
  sCam.lookAt(0, 0, -10);
  sCam.updateMatrixWorld(true);
  sCam.updateProjectionMatrix();
  for (const [x, seed, visible] of [
    [70, 'edge', true],
    [150, 'far', false],
  ] as const) {
    const c = createWorldParticlesController(
      scaledRoot,
      [
        {
          preset: 'sun_dust',
          shape: 'point',
          position: [x, 0, -100],
          rateScale: 1,
          seed,
          stageMask: 15,
        },
      ],
      { quality: 'mobile', presets: scaledPreset },
    );
    c.update(0.016, 'noon', { x: 0, z: 0 }, undefined, sCam);
    assert.equal(c.getStats().visibleParticles > 0, visible);
    c.dispose();
  }
};

// 3. Real Chrome WebGL2: render at mobile (4096 cap), upgrade to ultra (10800 draws, old GPU geometry
//    released without 4K VAO clamp), read back lit pixels, and verify zero GPU leaks on dispose.
const testQualityUpgradeWebGLRenderAndDispose = async (): Promise<void> => {
  const result = await runBrowserModule<
    {
      mobileInstances: number;
      mobileLit: number;
      geometriesAfterUpgrade: number;
      ultraInstances: number;
      ultraLit: number;
      geometriesAfterDispose: number;
      texturesAfterDispose: number;
      glErr: number;
    },
    unknown
  >(
    `
    import * as THREE from 'three';
    import type { WorldAmbientEmitter } from './packages/library/sdk/spec/worldManifest';
    import { createWorldParticlesController } from './packages/library/sdk/three/adapters/v185';
    export async function run(presets: any) {
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(64, 64, false); renderer.setClearColor(0x000000, 1);
      const gl = renderer.getContext();
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.25, 400);
      cam.position.set(0, 4, 20); cam.lookAt(0, 4, 0); cam.updateMatrixWorld(true);
      const emitters: WorldAmbientEmitter[] = Array.from({ length: 200 }, (_, i) => ({
        preset: 'ember', shape: 'point', position: [((i % 20) - 10) * 0.5, 4, (Math.floor(i / 20) - 5) * 0.5],
        rateScale: 5, seed: 'upgrade_' + i, stageMask: 15,
      }));
      const countLit = () => {
        const px = new Uint8Array(64 * 64 * 4);
        gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) sum += px[i]! + px[i + 1]! + px[i + 2]!;
        return sum;
      };
      const ctrl = createWorldParticlesController(scene, emitters, { quality: 'mobile', presets });
      const instCount = () => ((ctrl.group.getObjectByName('ashfoxWorldParticles_voxel_cube_additive') as THREE.Mesh).geometry as THREE.InstancedBufferGeometry).instanceCount;
      try {
        ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
        const mobileInstances = instCount();
        renderer.render(scene, cam);
        const mobileLit = countLit();
        ctrl.setQuality('ultra');
        const geometriesAfterUpgrade = renderer.info.memory.geometries;
        ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
        const ultraInstances = instCount();
        renderer.render(scene, cam);
        const ultraLit = countLit();
        ctrl.dispose();
        return {
          mobileInstances, mobileLit, geometriesAfterUpgrade, ultraInstances, ultraLit,
          geometriesAfterDispose: renderer.info.memory.geometries,
          texturesAfterDispose: renderer.info.memory.textures,
          glErr: gl.getError(),
        };
      } finally { renderer.dispose(); renderer.forceContextLoss(); }
    }
  `,
    ALL_STD_PRESETS,
  );
  assert.equal(result.glErr, 0);
  assert.equal(result.mobileInstances, LOOK_QUALITY_TIERS.mobile.ambientParticlesMax);
  assert.ok(result.mobileLit > 0);
  assert.equal(result.geometriesAfterUpgrade, 0);
  assert.equal(result.ultraInstances, 10800);
  assert.ok(result.ultraLit >= result.mobileLit);
  assert.equal(result.geometriesAfterDispose, 0);
  assert.equal(result.texturesAfterDispose, 0);
};

testPriorityPropBeforeArea();
testFrustumDistancePlumeAndCoordSpace();
registerTest(
  testQualityUpgradeWebGLRenderAndDispose().then(() => {
    console.log('worldparticleview: culling + real WebGL2 instanced upgrade & dispose verified');
  }),
);
