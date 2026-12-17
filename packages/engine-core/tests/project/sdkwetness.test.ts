import assert from 'node:assert/strict';
import { environment } from '../../src/compiler/world/weather';
import {
  DEFAULT_WETNESS_STATE,
  WetnessController,
  weatherRainTarget,
  weatherSnowTarget,
} from '../../../../packages/library/sdk/spec';
import { emitGlslCore, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: canonical WetnessController physics & weather target mapping (#362).
{
  assert.equal(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }), 0.72);
  assert.equal(weatherRainTarget({ precipKind: environment.profiles.rain.precipKind }), 1);
  assert.equal(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0 }), 0);
  assert.equal(
    weatherSnowTarget({
      ...environment.profiles.snowstorm,
      precipIntensity: 0.85,
    }),
    0.85,
  );
  assert.equal(
    weatherSnowTarget({
      precipKind: environment.profiles.snowstorm.precipKind,
    }),
    1,
  );
  assert.equal(
    weatherSnowTarget({
      ...environment.profiles.snowstorm,
      precipIntensity: 0,
    }),
    0,
  );
  const nonRain = [
    environment.profiles.clear,
    environment.profiles.snowstorm,
    environment.profiles.ashfall,
  ].map((p) => weatherRainTarget({ ...p, precipIntensity: 0.7 }));
  assert.deepEqual(nonRain, [0, 0, 0]);

  const ctrl = new WetnessController();
  assert.deepEqual(ctrl.getState(), DEFAULT_WETNESS_STATE);
  assert.equal(ctrl.getRippleTime(), 0);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }));
  const early = ctrl.update(12);
  assert.ok(early.rainIntensity > 0.65 && early.surfaceWetness > 0.25);
  assert.ok(ctrl.getRippleTime() > 0, 'ripple time advances in rain');
  const soaked = ctrl.update(240);
  assert.ok(soaked.surfaceWetness > 0.95 && soaked.puddleCoverage > 0.5);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.clear, precipIntensity: 0 }));
  const drying = ctrl.update(45);
  assert.ok(drying.rainIntensity < 0.01);
  assert.ok(drying.surfaceWetness < soaked.surfaceWetness && drying.surfaceWetness > 0.4);
  assert.ok(drying.puddleCoverage > 0.4, 'puddles drain slower than surface wetness');
  const cl = ctrl.setWetness({
    rainIntensity: 9,
    surfaceWetness: -4,
    puddleCoverage: NaN,
  });
  assert.deepEqual(
    [cl.rainIntensity, cl.surfaceWetness, cl.puddleCoverage],
    [1, 0, drying.puddleCoverage],
  );
}

// 2. Real Chrome WebGL2 execution of shipped wetness & waterOptics extinction GLSL kernels.
const runWetnessWebgl = async (): Promise<void> => {
  const glsl = emitGlslCore('noise', 'wetness', 'waterOptics');
  const probes = [
    `vec4(ashfoxWaterExtinction(vec3(0.8, 0.4, 0.2), vec3(0.2, 0.1, 0.05), 0.5, 0.0), 1.0)`,
    `vec4(ashfoxWaterExtinction(vec3(0.8, 0.4, 0.2), vec3(0.2, 0.1, 0.05), 0.5, 1.0), 1.0)`,
    `vec4(ashfoxWetSkyMask(1.0, 0.0, 0.02), ashfoxWetSkyMask(0.0, 1.0, 0.02), ashfoxWetSkyMask(2.0 / 7.0, 1.0, 0.02), ashfoxWetSkyMask(1.0, 1.0, 0.02))`,
    `vec4(ashfoxWetPuddleMask(0.0, 0.85, 0.9, 1.0), ashfoxWetPuddleMask(1.0, 0.85, 0.9, 0.0), ashfoxWetPuddleMask(1.0, 0.85, 0.9, 1.0), 0.0)`,
  ];
  const [rows] = await runWebgl2Probes([
    {
      label: 'wetness-core',
      glsl,
      main: probeSwitch(probes),
      count: probes.length,
    },
  ]);
  const baseA = [0.8, 0.4, 0.2];
  const baseB = [0.2, 0.1, 0.05];
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(rows![0]![c]! - (baseA[c]! + baseB[c]!) * 0.5 * 1.35) < 1e-5);
    assert.ok(Math.abs(rows![1]![c]! - (baseA[c]! + baseB[c]!) * 0.5 * 0.5) < 1e-5);
  }
  assert.equal(rows![2]![0], 0, 'dry mode yields zero wet mask');
  assert.equal(rows![2]![1], 0, 'indoor _SKY_EXPOSURE=0 stays dry');
  assert.ok(rows![2]![2] > 0 && rows![2]![2] < rows![2]![3], 'eave exposure damp gradient');
  assert.equal(rows![2]![3], 1, 'open sky fully wet');
  assert.equal(rows![3]![0], 0, 'dry puddle mask = 0');
  assert.equal(rows![3]![1], 0, 'vertical walls never pool puddles');
  assert.ok(rows![3]![2] > 0.9, 'flat open cavities pool puddles');
  console.log('sdkwetness: WetnessController physics + real WebGL2 wetness kernels verified');
};

registerTest(runWetnessWebgl());
