import assert from 'node:assert/strict';
import { GOLDEN, NIGHT, NOON, baseAtmosphere, testCamera } from '../support/worldatmo';
import { repoSource } from '../support/look';
import { resolveLook } from '../../src/compiler/look/resolve';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { atmosphereFromLook } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import {
  computeWorldStageParams,
  resolveWorldAtmoStage,
} from '../../../../packages/library/sdk/three/core/worldAtmoMath';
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
  const span = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };
  const defaultLook = resolveLook(
    { preset: { kind: 'std' }, span },
    'world.ashfox',
    repoSource(),
  ).look;
  const defaultStages = deriveTimeStages(defaultLook);
  const defaultNoon = defaultStages.find((s) => s.stage === 'noon')!;
  const defaultNight = defaultStages.find((s) => s.stage === 'night')!;
  const defaultAtmo = atmosphereFromLook(defaultLook);
  const result = await runBrowserModule<
    {
      readonly sunlit: LookProbe;
      readonly overcast: LookProbe;
      readonly golden: LookProbe;
      readonly detachRestoredExposure: boolean;
      readonly goldenSkySunB: number;
      readonly noonSkySunB: number;
      readonly switchExposure: number;
      readonly rainCycle: readonly [string, number, number, number, number, number, number][];
      readonly rainEnvReused: boolean;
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
      let rainEnvReused = true;
      const rainCycle: [string, number, number, number, number, number, number][] = [];
      const runLook = (atmosphere: any, stage: any, cameraSpawn: any, weights?: number[]) => {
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
        const cam = new THREE.PerspectiveCamera(48, 1, 0.25, 600);
        atmo.attach(root, cam);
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
        if (weights) {
          cam.position.set(0, 4, 0);
          const sample = (tx: number, ty: number, tz: number) => {
            cam.lookAt(tx, ty, tz); cam.updateMatrixWorld(true); atmo.updateStill(cam); renderer.render(scene, cam);
            gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, px);
            return [Math.max(px[544]!, px[545]!, px[546]!) - Math.min(px[544]!, px[545]!, px[546]!), Math.max(px[544]!, px[545]!, px[546]!)] as const;
          };
          const env0 = scene.environment;
          for (const w of weights) {
            const rain = w > 1 ? Math.min(1, (w - 1) / 0.8) : 0;
            atmo.setStage(stage, { weatherMultiplier: w, bake: true });
            if (scene.environment !== env0) rainEnvReused = false;
            atmo.setWetness({ rainIntensity: rain, surfaceWetness: rain });
            const sd = atmo.getSunDirection();
            rainCycle.push([stage.stage, w, (scene.fog as THREE.FogExp2).density, atmo.getWaterEnv().aerial?.uAerialFogDensity.value ?? -1, sample(0, 40, -60)[0], sample(0, 6, -60)[0], sample(sd.x * 60, Math.max(10, sd.y * 60), sd.z * 60)[1]]);
          }
        }
        atmo.detach();
        if (renderer.toneMappingExposure !== 1) detachRestoredExposure = false;
        atmo.dispose();
        return out;
      };
      try {
        const sunlit = runLook(p.sunlit, p.defaultNoon, p.cams[0], [1, 1.25, 1.8, 1]);
        const overcast = runLook(p.overcast, p.NOON, p.cams[1]);
        const golden = runLook(p.golden, p.GOLDEN, p.cams[2]);
        runLook(p.sunlit, p.defaultNight, p.cams[0], [1, 1.25, 1.8, 1]);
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
          goldenSkySunB, noonSkySunB, switchExposure, rainCycle, rainEnvReused, glErr: gl.getError(),
        };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    {
      NOON,
      defaultNoon,
      defaultNight,
      GOLDEN,
      NIGHT,
      sunlit: defaultAtmo,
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
  assert.ok(result.sunlit.sunColor[2]! >= result.sunlit.sunColor[0]!, 'neutral cool default sun');
  assert.ok(result.golden.sunColor[0]! > result.golden.sunColor[2]! * 1.4);
  assert.ok(result.overcast.sunColor[2]! >= result.overcast.sunColor[0]!);
  assert.ok(Math.abs(result.overcast.exposure - 2 ** 0.3) < 1e-6);
  assert.ok(Math.abs(result.golden.exposure - 2 ** -0.4) < 1e-6);
  assert.ok(result.golden.hemiGround[0]! > result.sunlit.hemiGround[0]!);
  assert.ok(result.golden.iblWarmth > result.sunlit.iblWarmth * 1.15);
  assert.ok(result.goldenSkySunB < 0.5 && result.noonSkySunB > 0.7);
  assert.ok(Math.abs(result.switchExposure - 2 ** -0.5) < 1e-6);
  assert.equal(result.rainEnvReused, true, 'weatherMultiplier reuses scene.environment');
  // N2: dry -> overcast -> heavy rain -> dry at noon and night; single extinction & contrast curve.
  for (const label of ['noon', 'night'] as const) {
    const seq = result.rainCycle.filter((r) => r[0] === label);
    for (const r of seq) assert.equal(r[2], r[3], `${label} single fog density w=${r[1]}`);
    const [dry, , heavy, rec] = seq;
    assert.ok(Math.abs(dry![2] - rec![2]) < 1e-6 && dry![4] === rec![4], `${label} dry recovered`);
    assert.ok(heavy![4] <= dry![4] && heavy![5] <= dry![5], `${label} low chroma under rain`);
    const c = [5, 15, 30, 60].map((d) => Math.exp(-(heavy![2] - dry![2]) * d));
    assert.ok(c[0]! > 0.8 && c[1]! > 0.35 && c[2]! < 0.6 && c[3]! < 0.35, `${label} contrast=${c}`);
    if (label === 'noon') assert.ok(heavy![6] <= dry![6], 'heavy rain bounds solar clipping');
  }
  // Explicit zero density and stage precedence survive heavy rain.
  for (const [patch, fog, sky] of [
    [{ fogDensity: 0 }, 0, defaultNoon.skyColor],
    [{ skyColor: '#112233', fogDensity: 0.005 }, 0.005, '#112233'],
  ] as const) {
    const st = resolveWorldAtmoStage(
      { defaultStage: 'noon', timeStages: [{ ...defaultNoon, ...patch }] },
      'noon',
      undefined,
      defaultAtmo,
    );
    assert.equal(computeWorldStageParams(st, 1.8, false).fogDensity === 0, fog === 0, `fog ${fog}`);
    assert.equal(st.skyColor, sky);
    assert.equal(st.fogDensity, fog);
  }
  console.log('worldlookibl: real WebGL2 sun, GPU PMREM IBL, rain cycle & zero-fog verified');
};

registerTest(runWorldLookIblWebgl());
