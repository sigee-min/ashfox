import assert from 'node:assert/strict';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import { baseAtmosphere, testCamera } from '../support/worldatmo';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { CSM_PAGE, CSM_RENDERER, worldState } from '../support/csm';
const atmosphere = baseAtmosphere({
  preset: 'golden_hour',
  sunElevationDeg: 16,
  sunKeyRgb: [1.08, 0.837, 0.449],
  groundBounceRgb: [138, 111, 79],
  exposureEv: -0.5,
});

const BROWSER_CSM_STREAM = `
${CSM_PAGE}
${REGIONAL_PAGE}
export async function run(arg: { fixture: any; worldState: any; atmosphere: any; cameraSpawn: any }) {
  const { fetchFn, transcoder } = await regionalPage(arg.fixture);
  ${CSM_RENDERER}
  const expScene = new THREE.Scene();
  // A world of its own runtime, its root meta overridden before the atmosphere reads it.
  const mount = async (scene: THREE.Scene, over: Record<string, unknown>, device = renderer) => {
    const rt = createAshfoxRuntime({ scene, camera: expCam, fetchFn });
    const world = await rt.loadWorld('current.json', { renderer: device, transcoder, enableAtmosphere: false, lighting: { maxLights: 2, shadowLights: 0 } });
    await world.streamAround(expCam);
    Object.assign(world.root.userData.worldMeta, over);
    return { rt, world };
  };
  // The uniforms a compiled material of the world holds for its sun visibility.
  const mirrorOf = (world: { root: THREE.Object3D }, device = renderer) => {
    let found: Record<string, { value: any }> | null = null;
    world.root.traverse((o) => {
      const material = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (!material?.isMeshStandardMaterial || !o.visible) return;
      const uniforms = (device.properties.get(material) as any).uniforms;
      if (uniforms?.uAshfoxSunVisDir) found ??= uniforms;
    });
    return found as Record<string, { value: any }> | null;
  };
  const exposed = await mount(expScene, { cameraSpawn: arg.cameraSpawn });
  const world = exposed.world;
  world.attachAtmosphere(renderer, expCam);
  const stageExposures: number[] = [];
  for (const stage of ['golden_hour', 'noon', 'night'] as const) {
    world.setTimeStage(stage);
    world.render(expCam);
    stageExposures.push(renderer.toneMappingExposure);
  }
  world.dispose();
  const restoredExposure = renderer.toneMappingExposure;
  exposed.rt.dispose();

  const readSun = (s: THREE.Scene, p: SunVisibilityPass, m: Record<string, { value: any }> | null, wind: number) => {
    const skyU = (s.getObjectByName('ashfoxWorldSky') as THREE.Mesh & { material: THREE.ShaderMaterial }).material.uniforms;
    const dl = s.getObjectByName('ashfoxWorldAtmosphere')!.children.find((o): o is THREE.DirectionalLight => o instanceof THREE.DirectionalLight)!;
    const c = dl.color.clone().multiplyScalar(dl.intensity);
    const pack = (u: Record<string, { value: any }>) => [
      ...u.uAshfoxCloudShadow!.value.toArray(), ...u.uAshfoxCloudWind!.value.toArray(),
      ...u.uAshfoxSunVisDir!.value.toArray().slice(0, 3), ...u.uAshfoxSunVisSunColor!.value.toArray(),
    ];
    return {
      pass: pack(p.uniforms), mirror: m ? pack(m) : null,
      sky: [
        skyU.uCloudAltitude!.value, skyU.uCloudCover!.value, skyU.uCloudDensity!.value, skyU.uTime!.value,
        wind, wind, skyU.uRainHaze!.value, p.tierSpec.cloudLayers, ...skyU.uSunDir!.value.toArray(), c.r, c.g, c.b,
      ],
    };
  };
  const atmo = arg.atmosphere, ws = arg.worldState;
  const sceneA = new THREE.Scene(), sceneB = new THREE.Scene(), sceneC = new THREE.Scene();
  const a = await mount(sceneA, {
    worldState: { ...ws, weatherPresets: [{ preset: 'rain', fogMultiplier: 2, precipKind: 'rain', precipIntensity: 0.35, windSpeed: 4 }] },
    atmosphere: { ...atmo, clouds: { altitude: 420, coverage: 0.6 } },
  });
  const worldA = a.world;
  worldA.attachAtmosphere(renderer, expCam);
  worldA.setWeather('rain'); worldA.setWetness({ rainIntensity: 1, surfaceWetness: 0.5 });
  worldA.update(0.75, expCam); worldA.updateFlora(3.5); worldA.update(0.5, expCam); renderer.render(sceneA, expCam);
  const passA = worldA.producers!.sunVisibility as SunVisibilityPass;
  const afterUpdate = readSun(sceneA, passA, mirrorOf(worldA), 3);
  worldA.updateStill(expCam, 2.25);
  const afterStill = readSun(sceneA, passA, mirrorOf(worldA), 3);
  worldA.setQuality('high'); worldA.update(0.25, expCam); renderer.render(sceneA, expCam);
  const passA2 = worldA.producers!.sunVisibility as SunVisibilityPass;
  const afterTier = { ...readSun(sceneA, passA2, mirrorOf(worldA), 3), swapped: passA2 !== passA };
  const b = await mount(sceneB, {
    worldState: { ...ws, defaultStage: 'noon' },
    atmosphere: { ...atmo, clouds: { altitude: 310, coverage: 0.25 } },
  });
  const worldB = b.world;
  worldB.setTimeStage('noon');
  worldB.attachAtmosphere(renderer, expCam); renderer.render(sceneB, expCam);
  const passB = worldB.producers!.sunVisibility as SunVisibilityPass;
  const lateAttach = readSun(sceneB, passB, mirrorOf(worldB), 1);
  worldA.update(0.25, expCam);
  const worldBAfterA = readSun(sceneB, passB, mirrorOf(worldB), 1);
  worldA.dispose();
  const disposedCleared = getWorldSunVisibilityPass(worldA.root) === undefined && passA2.isDisposed();
  worldB.dispose(); a.rt.dispose(); b.rt.dispose();
  const c = await mount(sceneC, {});
  const worldC = c.world;
  worldC.producers!.updateAtmosphere(null, new THREE.Vector3(0, 1, 0), new THREE.Color(1, 0.5, 0.25), 2.5, { altitudeM: 512, coverage: 0.4, density: 0.5, storm: 0.2, clockS: 9, windScaleX: 2, windScaleZ: 4, cloudLayers: 3 }, renderer);
  const uC = (worldC.producers!.sunVisibility as SunVisibilityPass).uniforms;
  const standalone = [...uC.uAshfoxCloudShadow.value.toArray(), ...uC.uAshfoxCloudWind.value.toArray(), ...uC.uAshfoxSunVisSunColor.value.toArray()];
  worldC.dispose(); c.rt.dispose();

  renderer.dispose();
  return {
    stageExposures,
    restoredExposure,
    atmoSync: { afterUpdate, afterStill, afterTier, lateAttach, worldBAfterA, disposedCleared, standalone },
    glErr: gl.getError(),
  };
}
`;

registerTest(
  (async () => {
    const cameraSpawn = testCamera(126.75, { preset: 'fixed_exposure', ev_compensation: 0.25 });
    const res = await runBrowserModule<{
      stageExposures: number[];
      restoredExposure: number;
      atmoSync: {
        afterUpdate: { pass: number[]; mirror: number[] | null; sky: number[] };
        afterStill: { pass: number[]; mirror: number[] | null; sky: number[] };
        afterTier: { pass: number[]; mirror: number[] | null; sky: number[]; swapped: boolean };
        lateAttach: { pass: number[]; mirror: number[] | null; sky: number[] };
        worldBAfterA: { pass: number[]; mirror: number[] | null; sky: number[] };
        disposedCleared: boolean;
        standalone: number[];
      };
      glErr: number;
    }>(BROWSER_CSM_STREAM, {
      fixture: await regionalFixture(),
      worldState,
      atmosphere,
      cameraSpawn,
    });
    assert.deepEqual(res.stageExposures, [2 ** 127, 2 ** 127, 2 ** 127]);
    assert.equal(res.restoredExposure, 1);
    const { atmoSync: a } = res;
    const eqVec = (got: number[] | null, exp: number[], label: string) => {
      assert.ok(got && got.length === exp.length, `${label} missing`);
      for (let i = 0; i < exp.length; i++)
        assert.ok(Math.abs(got[i]! - exp[i]!) < 1e-4, `${label}[${i}]: ${got[i]} vs ${exp[i]}`);
    };
    for (const [k, s] of [
      ['afterUpdate', a.afterUpdate],
      ['afterStill', a.afterStill],
      ['afterTier', a.afterTier],
      ['lateAttach', a.lateAttach],
      ['worldBAfterA', a.worldBAfterA],
    ] as const) {
      eqVec(s.pass, s.sky, `${k}.pass`);
      eqVec(s.mirror, s.sky, `${k}.mirror`);
    }
    assert.equal(a.afterUpdate.sky[0], 420);
    assert.equal(a.afterUpdate.sky[4], 3);
    assert.equal(a.afterStill.sky[3], a.afterUpdate.sky[3]);
    assert.equal(a.afterTier.swapped, true);
    assert.equal(a.afterTier.sky[7], LOOK_QUALITY_TIERS.high.cloudLayers);
    assert.equal(a.lateAttach.sky[0], 310);
    assert.deepEqual(a.worldBAfterA.pass, a.lateAttach.pass);
    assert.equal(a.disposedCleared, true);
    eqVec(a.standalone, [512, 0.4, 0.5, 9, 2, 4, 0.2, 3, 2.5, 1.25, 0.625], 'standalone');
    assert.equal(res.glErr, 0);
  })(),
);
