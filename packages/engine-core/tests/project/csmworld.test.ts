import assert from 'node:assert/strict';
import { STOCK_QUALITY } from '../../../library/sdk/spec/look';
import { baseAtmosphere, testCamera } from '../../../sdk/tests/support/worldatmo';
import { regionalFixture, REGIONAL_PAGE } from '../../../sdk/tests/support/regionalworld';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import {
  eqVec,
  CSM_PAGE,
  CSM_RENDERER,
  CSM_MOUNT,
  worldState,
} from '../../../sdk/tests/support/csm';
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
  // Every program costs seconds in software GL. The prewarm and the draws of both worlds keep to one lit material.
  const compile = renderer.compile.bind(renderer);
  const surface = (o: THREE.Object3D) => ((o as THREE.Mesh).material as THREE.Material | undefined)?.name ?? '';
  const lit = ['kiln_hall_pane'];
  renderer.compile = (part, camera, scene) => {
    const own = new Set<THREE.Material>();
    for (const o of part.getObjectsByProperty('isMesh', true)) if (lit.includes(surface(o))) for (const m of compile(o, camera, scene ?? part)) own.add(m);
    return own;
  };
  const draw = (scene: THREE.Scene) => {
    for (const o of scene.getObjectsByProperty('isMesh', true)) o.layers.mask = lit.includes(surface(o)) ? 1 : 0;
    renderer.render(scene, expCam);
  };
  ${CSM_MOUNT}
  // The uniforms this material of a world was last compiled with.
  const uniformsOf = (world: { root: THREE.Object3D }) => {
    const mesh = world.root.getObjectsByProperty('isMesh', true).find((o) => o.visible && surface(o) === lit[0]) as THREE.Mesh;
    return (renderer.properties.get(mesh.material) as any).uniforms as Record<string, { value: any }> | undefined;
  };
  // Those which hold its sun visibility, once an atmosphere is attached.
  const mirrorOf = (world: { root: THREE.Object3D }) => {
    const uniforms = uniformsOf(world);
    return uniforms?.uAshfoxSunVisDir ? uniforms : null;
  };
  const prewarmed = (world: { root: THREE.Object3D }) => !!uniformsOf(world) && !mirrorOf(world);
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
  const sceneA = new THREE.Scene(), sceneB = new THREE.Scene();
  const a = await mount(sceneA, {
    worldState: { ...ws, weatherPresets: [{ preset: 'rain', fogMultiplier: 2, precipKind: 'rain', precipIntensity: 0.35, windSpeed: 4 }] },
    atmosphere: { ...atmo, clouds: { altitude: 420, coverage: 0.6 } },
  });
  const worldA = a.world;
  const warm = [prewarmed(worldA)];
  worldA.attachAtmosphere(renderer, expCam);
  worldA.setWeather('rain'); worldA.setWetness({ rainIntensity: 1, surfaceWetness: 0.5 });
  worldA.update(0.75, expCam); worldA.updateFlora(3.5); worldA.update(0.5, expCam); draw(sceneA);
  // The compiled uniforms follow without another draw.
  worldA.update(0.25, expCam);
  const passA = worldA.producers!.sunVisibility as SunVisibilityPass;
  const mirrorDir = mirrorOf(worldA)!.uAshfoxSunVisDir!.value;
  const afterUpdate = readSun(sceneA, passA, mirrorOf(worldA), 3);
  await worldA.updateStill(expCam, 2.25);
  const reusedDirection = mirrorDir === mirrorOf(worldA)!.uAshfoxSunVisDir!.value;
  const afterStill = readSun(sceneA, passA, mirrorOf(worldA), 3);
  const b = await mount(sceneB, {
    atmosphere: { ...atmo, clouds: { altitude: 310, coverage: 0.25 } },
    cameraSpawn: arg.cameraSpawn,
  });
  const worldB = b.world;
  // Without an atmosphere the host hands its own clouds and sun to the pass.
  worldB.producers!.updateAtmosphere(null, new THREE.Vector3(0, 1, 0), new THREE.Color(1, 0.5, 0.25), 2.5, { altitudeM: 512, coverage: 0.4, density: 0.5, storm: 0.2, clockS: 9, windScaleX: 2, windScaleZ: 4, cloudLayers: 3 }, renderer);
  const alone = (worldB.producers!.sunVisibility as SunVisibilityPass).uniforms;
  const standalone = [...alone.uAshfoxCloudShadow.value.toArray(), ...alone.uAshfoxCloudWind.value.toArray(), ...alone.uAshfoxSunVisSunColor.value.toArray()];
  worldB.setTimeStage('noon');
  warm.push(prewarmed(worldB));
  worldB.attachAtmosphere(renderer, expCam); draw(sceneB);
  const passB = worldB.producers!.sunVisibility as SunVisibilityPass;
  const lateAttach = readSun(sceneB, passB, mirrorOf(worldB), 1);
  const worldAAfterB = readSun(sceneA, passA, mirrorOf(worldA), 3);
  const stageExposures = ([['golden_hour', 21600], ['night', -43200], ['noon', 86400]] as const).map(([stage, seconds]) => {
    const key = worldB.setWorldTime(seconds, 'noon');
    if (worldB.activeTimeStage !== stage) throw new Error('Expected active time key ' + stage);
    return Math.log2(1.2 * renderer.toneMappingExposure) + key.photometry.ev100;
  });
  // Last, so that the links of the new tier do not hold up the mount of the other world.
  // The new tier also links and draws the shell of the hall.
  lit.push('kiln_hall_opaque');
  worldA.setQuality('high'); worldA.update(0.25, expCam); draw(sceneA);
  const passA2 = worldA.producers!.sunVisibility as SunVisibilityPass;
  const afterTier = { ...readSun(sceneA, passA2, mirrorOf(worldA), 3), swapped: passA2 !== passA };
  const worldBAfterA = readSun(sceneB, passB, mirrorOf(worldB), 1);
  worldA.dispose();
  const disposedCleared = getWorldSunVisibilityPass(worldA.root) === undefined && passA2.isDisposed();
  worldB.dispose(); a.rt.dispose(); b.rt.dispose();
  renderer.dispose();
  return {
    atmoSync: { reusedDirection, afterUpdate, afterStill, afterTier, lateAttach, worldAAfterB, worldBAfterA, disposedCleared },
    warm, stageExposures, standalone,
    glErr: gl.getError(),
  };
}
`;

registerTest(
  (async () => {
    const res = await runBrowserModule<{
      atmoSync: {
        reusedDirection: boolean;
        afterUpdate: { pass: number[]; mirror: number[] | null; sky: number[] };
        afterStill: { pass: number[]; mirror: number[] | null; sky: number[] };
        afterTier: { pass: number[]; mirror: number[] | null; sky: number[]; swapped: boolean };
        lateAttach: { pass: number[]; mirror: number[] | null; sky: number[] };
        worldAAfterB: { pass: number[]; mirror: number[] | null; sky: number[] };
        worldBAfterA: { pass: number[]; mirror: number[] | null; sky: number[] };
        disposedCleared: boolean;
      };
      warm: boolean[];
      stageExposures: number[];
      standalone: number[];
      glErr: number;
    }>(BROWSER_CSM_STREAM, {
      fixture: await regionalFixture(),
      worldState,
      atmosphere,
      cameraSpawn: testCamera(126.75, { preset: 'fixed_exposure', ev_compensation: 0.25 }),
    });
    const { atmoSync: a } = res;
    assert.deepEqual(res.warm, [true, true], 'both worlds prewarm without an atmosphere');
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
    assert.equal(a.reusedDirection, true);
    assert.equal(a.afterUpdate.sky[0], 420);
    assert.equal(a.afterUpdate.sky[4], 3);
    assert.equal(a.afterStill.sky[3], a.afterUpdate.sky[3]);
    assert.equal(a.afterTier.swapped, true);
    assert.equal(a.afterTier.sky[7], STOCK_QUALITY.high.cloudLayers);
    assert.equal(a.lateAttach.sky[0], 310);
    assert.deepEqual(a.worldAAfterB, a.afterStill);
    assert.deepEqual(a.worldBAfterA.pass, a.lateAttach.pass);
    assert.equal(a.disposedCleared, true);
    eqVec(res.stageExposures, [127, 127, 127], 'stage compensation');
    eqVec(res.standalone, [512, 0.4, 0.5, 9, 2, 4, 0.2, 3, 2.5, 1.25, 0.625], 'standalone');
    assert.equal(res.glErr, 0);
  })(),
);
