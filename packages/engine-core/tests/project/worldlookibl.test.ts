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
  const defaultLook = resolveLook(
    {
      preset: { kind: 'std' },
      span: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } },
    },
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
      readonly rainCycle: {
        readonly noon: readonly {
          readonly w: number;
          readonly fog: number;
          readonly aerialFog: number;
          readonly cloudChroma: number;
          readonly horizonChroma: number;
          readonly sunMax: number;
        }[];
        readonly night: readonly {
          readonly w: number;
          readonly fog: number;
          readonly aerialFog: number;
          readonly cloudChroma: number;
          readonly horizonChroma: number;
          readonly sunMax: number;
        }[];
        readonly dryRecovered: boolean;
      };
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
        const sunlit = runLook(p.sunlit, p.defaultNoon, p.cams[0]);
        const overcast = runLook(p.overcast, p.NOON, p.cams[1]);
        const golden = runLook(p.golden, p.GOLDEN, p.cams[2]);
        // Exercise dry -> overcast -> heavy rain -> dry at noon and night on implicit default look.
        const measureRainCycle = (stage: any) => {
          const s = new THREE.Scene(), r = new THREE.Group();
          r.userData.worldMeta = { size: 256, worldState: { defaultStage: p.defaultNoon.stage, timeStages: [p.defaultNoon, p.defaultNight] }, atmosphere: p.sunlit, cameraSpawn: p.cams[0] };
          const a = createAshfoxWorldAtmosphere(s, renderer), cam = new THREE.PerspectiveCamera(48, 1, 0.25, 600);
          a.attach(r, cam); a.setEnabled(true); cam.position.set(0, 4, 0);
          const sampleSky = (tx: number, ty: number, tz: number) => {
            cam.lookAt(tx, ty, tz); cam.updateMatrixWorld(true); a.updateStill(cam); renderer.render(s, cam);
            const px = new Uint8Array(1024); gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, px);
            const c = 544, r0 = px[c]!, g0 = px[c + 1]!, b0 = px[c + 2]!;
            return { chroma: Math.max(r0, g0, b0) - Math.min(r0, g0, b0), max: Math.max(r0, g0, b0) };
          };
          const seq = [1, 1.25, 1.8, 1].map((w) => {
            const rain = w > 1 ? Math.min(1, (w - 1) / 0.8) : 0;
            a.setStage(stage, { weatherMultiplier: w, bake: true });
            a.setWetness({ rainIntensity: rain, surfaceWetness: rain });
            const sd = a.getSunDirection(), upper = sampleSky(0, 40, -60), horiz = sampleSky(0, 6, -60), env = a.getWaterEnv();
            return { w, fog: (s.fog as THREE.FogExp2).density, aerialFog: env.aerial?.uAerialFogDensity.value ?? -1, cloudChroma: upper.chroma, horizonChroma: horiz.chroma, sunMax: sampleSky(sd.x * 60, Math.max(10, sd.y * 60), sd.z * 60).max };
          });
          a.dispose();
          return seq;
        };
        const rainNoon = measureRainCycle(p.defaultNoon), rainNight = measureRainCycle(p.defaultNight);
        const dryRecovered = Math.abs(rainNoon[0]!.fog - rainNoon[3]!.fog) < 1e-6 && Math.abs(rainNight[0]!.fog - rainNight[3]!.fog) < 1e-6 && rainNoon[0]!.cloudChroma === rainNoon[3]!.cloudChroma && rainNight[0]!.cloudChroma === rainNight[3]!.cloudChroma;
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
          goldenSkySunB, noonSkySunB, switchExposure,
          rainCycle: { noon: rainNoon, night: rainNight, dryRecovered },
          glErr: gl.getError(),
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
  // N2: dry -> overcast -> heavy rain -> dry at noon and night; single extinction & contrast curve.
  const { noon, night, dryRecovered } = result.rainCycle;
  assert.equal(dryRecovered, true, 'rain cycle recovers identically on dry');
  for (const [label, seq] of [
    ['noon', noon],
    ['night', night],
  ] as const) {
    for (const s of seq) assert.equal(s.fog, s.aerialFog, `${label} single fog density w=${s.w}`);
    assert.ok(
      seq[2]!.cloudChroma <= seq[0]!.cloudChroma,
      `${label} overcast clouds stay low chroma`,
    );
    assert.ok(
      seq[2]!.horizonChroma <= seq[0]!.horizonChroma,
      `${label} rain horizon stays low chroma`,
    );
    const dRho = seq[2]!.fog - seq[0]!.fog;
    const c = [5, 15, 30, 60].map((d) => Math.exp(-dRho * d));
    assert.ok(
      c[0]! > 0.8 && c[1]! > 0.35 && c[2]! < 0.6 && c[3]! < 0.35,
      `${label} contrast=${c.map((v) => v.toFixed(2)).join('/')}`,
    );
  }
  assert.ok(noon[2]!.sunMax <= noon[0]!.sunMax, 'heavy rain bounds solar clipping');
  // Explicit zero density and stage precedence survive heavy rain.
  const zeroStage = resolveWorldAtmoStage(
    { defaultStage: 'noon', timeStages: [{ ...defaultNoon, fogDensity: 0 }] },
    'noon',
    undefined,
    defaultAtmo,
  );
  assert.equal(computeWorldStageParams(zeroStage, 1.8, false).fogDensity, 0, 'zero fog preserved');
  const stageOver = resolveWorldAtmoStage(
    {
      defaultStage: 'noon',
      timeStages: [{ ...defaultNoon, skyColor: '#112233', fogDensity: 0.005 }],
    },
    'noon',
    undefined,
    defaultAtmo,
  );
  assert.equal(stageOver.skyColor, '#112233', 'explicit stage sky precedence');
  assert.equal(stageOver.fogDensity, 0.005, 'explicit stage fog precedence');
  console.log('worldlookibl: real WebGL2 sun, GPU PMREM IBL, rain cycle & zero-fog verified');
};

registerTest(runWorldLookIblWebgl());
