import assert from 'node:assert/strict';
import { testCamera } from '../../../sdk/tests/support/worldatmo';
import { regionalFixture, REGIONAL_PAGE } from '../../../sdk/tests/support/regionalworld';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { eqVec, CSM_PAGE, CSM_RENDERER, CSM_MOUNT } from '../../../sdk/tests/support/csm';

const exposure = async () => {
  const cameraSpawn = testCamera(126.75, { preset: 'fixed_exposure', ev_compensation: 0.25 });
  const res = await runBrowserModule<{
    stageExposures: number[];
    restoredExposure: number;
    standalone: number[];
    glErr: number;
  }>(
    `
${CSM_PAGE}
${REGIONAL_PAGE}
export async function run(arg: { fixture: any; cameraSpawn: any }) {
  const { fetchFn, transcoder } = await regionalPage(arg.fixture);
  ${CSM_RENDERER}
  ${CSM_MOUNT}
  const expScene = new THREE.Scene();
  const exposed = await mount(expScene, { cameraSpawn: arg.cameraSpawn });
  const world = exposed.world;
  world.attachAtmosphere(renderer, expCam);
  const stageExposures: number[] = [];
  for (const [stage, seconds] of [['golden_hour', 21600], ['noon', 86400], ['night', -43200]] as const) {
    const key = world.setWorldTime(seconds, 'noon');
    if (world.activeTimeStage !== stage) throw new Error('Expected active time key ' + stage);
    world.render(expCam);
    stageExposures.push(Math.log2(1.2 * renderer.toneMappingExposure) + key.photometry.ev100);
  }
  world.dispose();
  const restoredExposure = renderer.toneMappingExposure;
  exposed.rt.dispose();

  const c = await mount(new THREE.Scene(), {});
  const worldC = c.world;
  worldC.producers!.updateAtmosphere(null, new THREE.Vector3(0, 1, 0), new THREE.Color(1, 0.5, 0.25), 2.5, { altitudeM: 512, coverage: 0.4, density: 0.5, storm: 0.2, clockS: 9, windScaleX: 2, windScaleZ: 4, cloudLayers: 3 }, renderer);
  const uC = (worldC.producers!.sunVisibility as SunVisibilityPass).uniforms;
  const standalone = [...uC.uAshfoxCloudShadow.value.toArray(), ...uC.uAshfoxCloudWind.value.toArray(), ...uC.uAshfoxSunVisSunColor.value.toArray()];
  worldC.dispose(); c.rt.dispose();

  renderer.dispose();
  return { stageExposures, restoredExposure, standalone, glErr: gl.getError() };
}
`,
    { fixture: await regionalFixture(), cameraSpawn },
  );
  eqVec(res.stageExposures, [127, 127, 127], 'stage compensation');
  assert.equal(res.restoredExposure, 1);
  eqVec(res.standalone, [512, 0.4, 0.5, 9, 2, 4, 0.2, 3, 2.5, 1.25, 0.625], 'standalone');
  assert.equal(res.glErr, 0);
};
registerTest(exposure());
