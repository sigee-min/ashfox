import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import { createWorldParticlesController } from '../../../../packages/library/sdk/three/adapters/v185';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { ALL_STD_PRESETS, cameraLookingAt } from '../support/worldparticles';

// 1. Priority budgeting + frustum culling contract.
{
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
  assert.equal(emberCount, 320);
  assert.equal(
    emberCount + count('ashfoxWorldParticles_cross_card_alpha'),
    LOOK_QUALITY_TIERS.mobile.ambientParticlesMax,
  );
  ctrl.update(0.016, 'noon', { x: 1, z: 0 }, undefined, cameraLookingAt([0, 4, 200], [0, 4, 260]));
  assert.equal(ctrl.getStats().visibleParticles, 0);
  ctrl.dispose();
}

// 2. Real Chrome WebGL2: mobile cap, upgrade to ultra, subpixel energy conservation & dispose.
registerTest(
  (async () => {
    const result = await runBrowserModule<
      {
        mobileInstances: number;
        mobileLit: number;
        geometriesAfterUpgrade: number;
        ultraInstances: number;
        ultraLit: number;
        nearPeak: number;
        farPeak: number;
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
        const readStats = () => {
          const px = new Uint8Array(64 * 64 * 4);
          gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
          let sum = 0, peak = 0;
          for (let i = 0; i < px.length; i += 4) {
            const l = px[i]! + px[i + 1]! + px[i + 2]!;
            sum += l; if (l > peak) peak = l;
          }
          return { sum, peak };
        };
        const ctrl = createWorldParticlesController(scene, emitters, { quality: 'mobile', presets });
        const instCount = () => ((ctrl.group.getObjectByName('ashfoxWorldParticles_voxel_cube_additive') as THREE.Mesh).geometry as THREE.InstancedBufferGeometry).instanceCount;
        try {
          ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
          const mobileInstances = instCount();
          renderer.render(scene, cam);
          const mobileLit = readStats().sum;
          ctrl.setQuality('ultra');
          const geometriesAfterUpgrade = renderer.info.memory.geometries;
          ctrl.update(0.016, 'noon', { x: 0, z: 0 }, undefined, cam);
          const ultraInstances = instCount();
          renderer.render(scene, cam);
          const ultraLit = readStats().sum;
          ctrl.dispose();
          const subScene = new THREE.Scene();
          const sub = createWorldParticlesController(subScene, [{
            preset: 'sun_dust', shape: 'point', position: [0, 0, 0], radius: 0.01, rateScale: 1, seed: 'sub', stageMask: 15,
          }], { quality: 'high', presets: { sun_dust: { ...presets.sun_dust, sizeStart: 0.2, sizeEnd: 0.2, alphaStart: 1, alphaEnd: 1, emissiveGain: 1, buoyancy: 0, curlStrength: 0, windCoupling: 0, lit: false } } });
          const mesh = sub.group.getObjectByName('ashfoxWorldParticles_puff_additive') as THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
          mesh.material.uniforms.uResolution!.value.set(64, 64);
          cam.position.set(0, 0, 6); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
          sub.update(0.2, 'noon', { x: 0, z: 0 }, undefined, cam);
          renderer.render(subScene, cam); const nearPeak = readStats().peak;
          cam.position.set(0, 0, 40); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
          sub.update(0.2, 'noon', { x: 0, z: 0 }, undefined, cam);
          renderer.render(subScene, cam); const farPeak = readStats().peak;
          sub.dispose();
          return {
            mobileInstances, mobileLit, geometriesAfterUpgrade, ultraInstances, ultraLit,
            nearPeak, farPeak,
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
    assert.ok(
      result.farPeak > 0 && result.farPeak * 2 < result.nearPeak,
      `expected subpixel footprint attenuation farPeak=${result.farPeak} nearPeak=${result.nearPeak}`,
    );
    assert.equal(result.geometriesAfterDispose, 0);
    assert.equal(result.texturesAfterDispose, 0);
    console.log('worldparticleview: culling + real WebGL2 instanced upgrade & dispose verified');
  })(),
);
