import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { WorldAtmosphereWire } from '../../../../packages/library/sdk/spec/worldManifest';
import { createAshfoxWorldAtmosphere } from '../../../../packages/library/sdk/three/adapters/v185';
import type { AshfoxWorldTimeStage } from '../../../../packages/library/sdk/three/core/worldTypes';
import { GOLDEN, NIGHT, NOON, baseAtmosphere, testCamera } from '../support/worldatmo';

const assertLookDrivenSunIblExposure = (): void => {
  const origFromCubemap = THREE.PMREMGenerator.prototype.fromCubemap;
  const origCubeUpdate = THREE.CubeCamera.prototype.update;
  const bakedZeniths: THREE.Color[] = [];
  const bakedGrounds: THREE.Color[] = [];
  THREE.CubeCamera.prototype.update = (_renderer, envScene) => {
    const sky = envScene.children[0] as THREE.Mesh;
    const mat = sky.material as THREE.ShaderMaterial;
    bakedZeniths.push((mat.uniforms.uZenith!.value as THREE.Color).clone());
    bakedGrounds.push((mat.uniforms.uGround!.value as THREE.Color).clone());
  };
  THREE.PMREMGenerator.prototype.fromCubemap = () => new THREE.WebGLRenderTarget(1, 1);
  const makeRenderer = () =>
    ({
      shadowMap: { enabled: false },
      toneMappingExposure: 1,
      setClearColor: () => undefined,
    }) as unknown as THREE.WebGLRenderer;
  try {
    const runLook = (atmoSpec: WorldAtmosphereWire, stage: AshfoxWorldTimeStage) => {
      const scene = new THREE.Scene();
      const root = new THREE.Group();
      root.userData.worldMeta = {
        size: 256,
        worldState: { defaultStage: stage.stage, timeStages: [stage] },
        atmosphere: atmoSpec,
        cameraSpawn: testCamera(atmoSpec.exposureEv + 0.1),
      };
      const renderer = makeRenderer();
      const atmo = createAshfoxWorldAtmosphere(scene, renderer);
      const cam = new THREE.PerspectiveCamera(46, 1.5, 0.25, 500);
      atmo.attach(root, cam);
      atmo.setEnabled(true);
      const sun = scene.getObjectByName('ashfoxWorldSunLight') as THREE.DirectionalLight;
      const hemi = scene.getObjectByName('ashfoxWorldSkyFill') as THREE.HemisphereLight;
      const out = {
        sunColor: sun.color.clone(),
        sunIntensity: sun.intensity,
        hemiColor: hemi.color.clone(),
        hemiGround: hemi.groundColor.clone(),
        exposure: renderer.toneMappingExposure,
      };
      atmo.detach();
      assert.equal(renderer.toneMappingExposure, 1, 'detach restores saved exposure');
      atmo.dispose();
      return out;
    };

    const sunlit = runLook(baseAtmosphere(), NOON);
    const overcast = runLook(
      baseAtmosphere({
        preset: 'overcast_moody',
        sunKeyRgb: [0.72, 0.74, 0.78],
        skyBounceRgb: [0.34, 0.38, 0.46],
        groundBounceRgb: [94, 102, 88],
        exposureEv: 0.2,
      }),
      NOON,
    );
    const golden = runLook(
      baseAtmosphere({
        preset: 'golden_hour',
        sunElevationDeg: 22,
        sunKeyRgb: [1.08, 0.837, 0.449],
        groundBounceRgb: [180, 90, 40],
        exposureEv: -0.5,
      }),
      GOLDEN,
    );
    assert.ok(sunlit.sunIntensity > overcast.sunIntensity, 'sun intensity tracks look sunKeyRgb');
    assert.ok(golden.sunColor.r > golden.sunColor.b * 1.4, 'golden sun color tracks warm look');
    assert.ok(overcast.sunColor.b >= overcast.sunColor.r, 'overcast sun color tracks cool look');
    assert.ok(
      Math.abs(overcast.exposure - 2 ** 0.3) < 1e-6,
      'exposure follows the resolved camera at +0.3 EV',
    );
    assert.ok(
      Math.abs(golden.exposure - 2 ** -0.4) < 1e-6,
      'exposure follows the resolved camera at -0.4 EV',
    );
    assert.ok(
      golden.hemiGround.r > sunlit.hemiGround.r,
      'hemisphere ground color follows look groundBounceRgb',
    );
    assert.equal(bakedZeniths.length, 3, 'PMREM baked for each look');
    assert.ok(
      bakedGrounds[2]!.r > bakedGrounds[0]!.r,
      'PMREM sky IBL ground hemisphere tinted by look groundBounceRgb',
    );
    // Switching a golden_hour look to non-anchor noon restores canonical daylight sun
    // so the physical Rayleigh sky stays blue rather than orange-tinted.
    const switchScene = new THREE.Scene();
    const switchRoot = new THREE.Group();
    switchRoot.userData.worldMeta = {
      size: 256,
      worldState: { defaultStage: 'golden_hour', timeStages: [NOON, GOLDEN, NIGHT] },
      cameraSpawn: testCamera(-0.5),
      atmosphere: baseAtmosphere({
        preset: 'golden_hour',
        sunElevationDeg: 16,
        sunKeyRgb: [1.08, 0.837, 0.449],
        groundBounceRgb: [138, 111, 79],
        exposureEv: -0.5,
      }),
    };
    const switchRenderer = makeRenderer();
    const switchAtmo = createAshfoxWorldAtmosphere(switchScene, switchRenderer);
    switchAtmo.attach(switchRoot, new THREE.PerspectiveCamera(46, 1.5, 0.25, 500));
    switchAtmo.setEnabled(true);
    const goldenSkySun = switchAtmo.getSunColor().clone();
    switchAtmo.setStage(NOON, { bake: true });
    const noonSkySun = switchAtmo.getSunColor().clone();
    assert.ok(goldenSkySun.b < 0.5, 'anchor golden_hour keeps warm orange sun');
    assert.ok(noonSkySun.b > 0.7, 'non-anchor noon restores neutral daylight sun for blue sky');
    assert.ok(
      Math.abs(switchRenderer.toneMappingExposure - 2 ** -0.5) < 1e-6,
      'stage changes preserve the resolved camera exposure',
    );
    switchAtmo.dispose();
  } finally {
    THREE.CubeCamera.prototype.update = origCubeUpdate;
    THREE.PMREMGenerator.prototype.fromCubemap = origFromCubemap;
  }
};

assertLookDrivenSunIblExposure();
console.log('world look-driven sun, IBL & exposure tests ok');
