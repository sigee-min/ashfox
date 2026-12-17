import assert from 'node:assert/strict';
import { GOLDEN, NIGHT, NOON, baseAtmosphere, testCamera } from '../support/worldatmo';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

interface LookProbe {
  readonly sunIntensity: number;
  readonly sunColor: readonly number[];
  readonly hemiGround: readonly number[];
  readonly exposure: number;
  readonly iblWarmth: number;
  readonly envPresent: boolean;
}

// Real Chrome WebGL2: look-driven sun, real GPU PMREM IBL readback (no prototype patches),
// exposure tracking, and golden_hour -> noon anchor switch.
const runWorldLookIblWebgl = async (): Promise<void> => {
  const result = await runBrowserModule<
    {
      readonly sunlit: LookProbe;
      readonly overcast: LookProbe;
      readonly golden: LookProbe;
      readonly detachRestoredExposure: boolean;
      readonly goldenSkySunB: number;
      readonly noonSkySunB: number;
      readonly switchExposure: number;
      readonly glErr: number;
    },
    unknown
  >(
    `
    import * as THREE from 'three';
    import { createAshfoxWorldAtmosphere } from './packages/library/sdk/three/adapters/v185';
    export async function run(p: any) {
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(16, 16, false);
      const gl = renderer.getContext();
      let detachRestoredExposure = true;
      const runLook = (atmosphere: any, stage: any, cameraSpawn: any) => {
        renderer.toneMappingExposure = 1;
        const scene = new THREE.Scene();
        const root = new THREE.Group();
        root.userData.worldMeta = {
          size: 256,
          worldState: { defaultStage: stage.stage, timeStages: [stage] },
          atmosphere,
          cameraSpawn,
        };
        const atmo = createAshfoxWorldAtmosphere(scene, renderer);
        atmo.attach(root, new THREE.PerspectiveCamera(46, 1.5, 0.25, 500));
        atmo.setEnabled(true);
        const sun = scene.getObjectByName('ashfoxWorldSunLight') as THREE.DirectionalLight;
        const hemi = scene.getObjectByName('ashfoxWorldSkyFill') as THREE.HemisphereLight;
        const envPresent = scene.environment instanceof THREE.Texture;

        // Measure actual baked PMREM ground hemisphere warmth via an isolated bottom-facing metallic sphere.
        const probeScene = new THREE.Scene();
        probeScene.environment = scene.environment;
        const sphere = new THREE.Mesh(
          new THREE.SphereGeometry(1, 16, 12),
          new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.25 }),
        );
        probeScene.add(sphere);
        const probeCam = new THREE.PerspectiveCamera(40, 1, 0.1, 20);
        probeCam.position.set(0, -3.5, 0.01);
        probeCam.lookAt(0, 0, 0);
        renderer.setClearColor(0x000000, 1);
        renderer.render(probeScene, probeCam);
        const px = new Uint8Array(16 * 16 * 4);
        gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const c = (8 * 16 + 8) * 4;
        const iblWarmth = (px[c]! + 1) / (px[c + 2]! + 1);
        sphere.geometry.dispose();
        sphere.material.dispose();

        const out = {
          sunIntensity: sun.intensity, sunColor: sun.color.toArray(), hemiGround: hemi.groundColor.toArray(),
          exposure: renderer.toneMappingExposure, iblWarmth, envPresent,
        };
        atmo.detach();
        if (renderer.toneMappingExposure !== 1) detachRestoredExposure = false;
        atmo.dispose();
        return out;
      };
      try {
        const sunlit = runLook(p.sunlit, p.NOON, p.cams[0]);
        const overcast = runLook(p.overcast, p.NOON, p.cams[1]);
        const golden = runLook(p.golden, p.GOLDEN, p.cams[2]);
        renderer.toneMappingExposure = 1;
        const switchScene = new THREE.Scene();
        const switchRoot = new THREE.Group();
        switchRoot.userData.worldMeta = {
          size: 256,
          worldState: { defaultStage: 'golden_hour', timeStages: [p.NOON, p.GOLDEN, p.NIGHT] },
          cameraSpawn: p.cams[3],
          atmosphere: p.sw,
        };
        const switchAtmo = createAshfoxWorldAtmosphere(switchScene, renderer);
        switchAtmo.attach(switchRoot, new THREE.PerspectiveCamera(46, 1.5, 0.25, 500));
        switchAtmo.setEnabled(true);
        const goldenSkySunB = switchAtmo.getSunColor().b;
        switchAtmo.setStage(p.NOON, { bake: true });
        const noonSkySunB = switchAtmo.getSunColor().b;
        const switchExposure = renderer.toneMappingExposure;
        switchAtmo.dispose();
        return {
          sunlit, overcast, golden, detachRestoredExposure,
          goldenSkySunB, noonSkySunB, switchExposure, glErr: gl.getError(),
        };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    {
      NOON,
      GOLDEN,
      NIGHT,
      sunlit: baseAtmosphere(),
      overcast: baseAtmosphere({
        preset: 'overcast_moody',
        sunKeyRgb: [0.72, 0.74, 0.78],
        skyBounceRgb: [0.34, 0.38, 0.46],
        groundBounceRgb: [94, 102, 88],
        exposureEv: 0.2,
      }),
      golden: baseAtmosphere({
        preset: 'golden_hour',
        sunElevationDeg: 22,
        sunKeyRgb: [1.08, 0.837, 0.449],
        groundBounceRgb: [180, 90, 40],
        exposureEv: -0.5,
      }),
      sw: baseAtmosphere({
        preset: 'golden_hour',
        sunElevationDeg: 16,
        sunKeyRgb: [1.08, 0.837, 0.449],
        groundBounceRgb: [138, 111, 79],
        exposureEv: -0.5,
      }),
      cams: [testCamera(0.1), testCamera(0.3), testCamera(-0.4), testCamera(-0.5)],
    },
  );
  assert.equal(result.glErr, 0, 'zero WebGL2 errors during real PMREM IBL baking');
  assert.equal(result.detachRestoredExposure, true);
  assert.ok(result.sunlit.envPresent && result.overcast.envPresent && result.golden.envPresent);
  assert.ok(result.sunlit.sunIntensity > result.overcast.sunIntensity);
  assert.ok(result.golden.sunColor[0]! > result.golden.sunColor[2]! * 1.4);
  assert.ok(result.overcast.sunColor[2]! >= result.overcast.sunColor[0]!);
  assert.ok(Math.abs(result.overcast.exposure - 2 ** 0.3) < 1e-6);
  assert.ok(Math.abs(result.golden.exposure - 2 ** -0.4) < 1e-6);
  assert.ok(result.golden.hemiGround[0]! > result.sunlit.hemiGround[0]!);
  assert.ok(result.golden.iblWarmth > result.sunlit.iblWarmth * 1.15);
  assert.ok(result.goldenSkySunB < 0.5 && result.noonSkySunB > 0.7);
  assert.ok(Math.abs(result.switchExposure - 2 ** -0.5) < 1e-6);
  console.log('worldlookibl: real WebGL2 sun, GPU PMREM IBL readback & exposure verified');
};

registerTest(runWorldLookIblWebgl());
