import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { WORLD_AMBIENCE_TUNING } from '../../../../packages/library/sdk/spec/ambience';
import {
  readCameraOverrides,
  readResolvedCamera,
} from '../../../../packages/library/sdk/spec/camera';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { generateRuntimeSdk } from '../../src';
import { emitGlslCore, gf, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { testCamera } from '../support/worldatmo';

// 1. Pure data: camera schema precision/rejection bounds, tier DoF/meter budgets, ambience/stops parity.
{
  const runtime = generateRuntimeSdk('godot', []).find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  assert.deepEqual(
    JSON.parse(runtime.match(/^const WORLD_AMBIENCE_TUNING := (.*)$/m)![1]!),
    WORLD_AMBIENCE_TUNING,
  );
  assert.deepEqual(
    JSON.parse(runtime.match(/^const LOOK_QUALITY_TIERS := (.*)$/m)![1]!),
    LOOK_QUALITY_TIERS,
  );
  const probe = fs.readFileSync(path.resolve(__dirname, '../support/viewprobe.gd'), 'utf8');
  const browser = fs.readFileSync(path.resolve(__dirname, '../support/ambrender.js'), 'utf8');
  assert.deepEqual(
    JSON.parse(probe.match(/^const STOPS := (\[[^\]]+\])/m)![1]!),
    JSON.parse(browser.match(/^const stops = (.*);$/m)![1]!),
  );

  const { camera } = testCamera(0, { focus: 'distance', aperture: 2 });
  const max = new Float32Array(new Uint32Array([0x7f7fffff]).buffer)[0]!;
  for (const aperture of [2 ** -64, 2, max]) {
    assert.equal(readCameraOverrides({ aperture }).aperture, aperture);
    for (const distance of [2 ** -149, 4, max / 2, max]) {
      assert.equal(readCameraOverrides({ distance }).distance, distance);
      const lens = readResolvedCamera({ ...camera, distance, aperture });
      assert.ok(Number.isFinite(lens.distance) && Number.isFinite(lens.aperture));
    }
  }
  for (const [field, values] of Object.entries({
    aperture: [2 ** -150, 1e-38, 2 ** -65, max * (1 + Number.EPSILON), 1e40],
    distance: [2 ** -150, max * (1 + Number.EPSILON), 1e40],
    maxCocPx: [1e-50, 2 ** -149, 2 ** -116],
  })) {
    for (const value of values) {
      const patch = { [field === 'maxCocPx' ? 'max_coc_px' : field]: value };
      assert.throws(() => readResolvedCamera({ ...camera, [field]: value }), new RegExp(field));
      assert.throws(() => readCameraOverrides(patch), new RegExp(field));
    }
  }
  assert.throws(
    () =>
      readResolvedCamera({
        ...camera,
        exposure: {
          ...camera.exposure,
          targetEv: camera.exposure.targetEv + 1e-13,
        },
      }),
    /targetEv/,
  );
  for (const base of [1024, -122.26, 122.76]) {
    assert.throws(
      () =>
        testCamera(base, {
          preset: 'portrait_subject',
          ev_compensation: 0.25,
          exposure_mode: 'auto',
        }),
      /targetEv/,
    );
  }

  for (const tier of Object.values(LOOK_QUALITY_TIERS)) {
    for (const [w, h] of [
      [1920, 1080],
      [2560, 1440],
    ] as const) {
      const pixels =
        Math.max(1, Math.floor(w * tier.dofScale)) * Math.max(1, Math.floor(h * tier.dofScale));
      const groups = Math.ceil(
        (Math.floor(w * tier.exposureMeterScale) * Math.floor(h * tier.exposureMeterScale)) / 64,
      );
      assert.ok(pixels * 32 + 16 + 8 * groups <= 32 * 1024 ** 2);
      assert.ok(groups <= 225);
      assert.ok(pixels * tier.dofTaps <= 45_000_000);
    }
  }
}

// 2. Real Chrome WebGL2 execution: camera.core.glsl kernels.
const runCameraWebgl = async (): Promise<void> => {
  const portrait = testCamera(0, { preset: 'portrait_subject' }).camera;
  const focal = 0.024 / (2 * Math.tan(THREE.MathUtils.degToRad(portrait.fov) / 2));
  const ppm = 1080 / 0.024;
  const probes = [
    `vec4(ashfoxAdaptExposure(1.0, -1.0, 3.0, 2.0, 0.25), ashfoxAdaptExposure(-1.0, 1.0, 3.0, 2.0, 0.25), ashfoxMeterWeight(vec2(0.5, 0.5), 1.0), ashfoxMeterWeight(vec2(0.0, 1.0), 1.0))`,
    `vec4(ashfoxMeterWeight(vec2(0.25, 0.75), 0.0), ashfoxCircleOfConfusion(4.0, 2.0, 0.04, 2.0, 45000.0), ashfoxCircleOfConfusion(1.0, 2.0, 0.04, 2.0, 45000.0), ashfoxCircleOfConfusion(2.0, 2.0, 0.04, 2.0, 45000.0))`,
    `vec4(ashfoxCircleOfConfusion(4.0, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}), ashfoxCircleOfConfusion(0.25, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}), ashfoxCircleOfConfusion(60.0, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}), ashfoxCircleOfConfusion(4.3, 4.0, ${gf(focal)}, ${gf(portrait.aperture)}, ${gf(ppm)}))`,
    `vec4(ashfoxCircleOfConfusion(1.0, 4.0, 0.04, 2.0, 45000.0) * 2.0, ashfoxCircleOfConfusion(1.0, 1e30, 0.04, 2.0, 45000.0) * 2.0, ashfoxCircleOfConfusion(1.0, 1e38, 0.04, 2.0, 45000.0) * 2.0, 1.0)`,
  ];
  const [rows] = await runWebgl2Probes([
    {
      label: 'camera-core',
      glsl: emitGlslCore('camera'),
      main: probeSwitch(probes),
      count: probes.length,
    },
  ]);
  assert.ok(Math.abs(rows![0]![0] - 0.5) < 1e-4);
  assert.ok(Math.abs(rows![0]![1] + 0.25) < 1e-4);
  assert.equal(rows![0]![2], 1);
  assert.ok(Math.abs(rows![0]![3] - 0.25) < 1e-4);
  assert.equal(rows![1]![0], 1);
  assert.ok(Math.abs(rows![1]![1] - 4.5918367) < 1e-3);
  assert.ok(Math.abs(rows![1]![2] + 9.1836735) < 1e-3);
  assert.equal(rows![1]![3], 0);
  assert.equal(rows![2]![0], 0, 'in-focus CoC = 0');
  assert.ok(rows![2]![1] < 0, 'near CoC negative');
  assert.ok(rows![2]![2] > 0, 'far CoC positive');
  assert.ok(Math.abs(rows![2]![3]) < 0.5);
  assert.ok(Math.abs(rows![3]![0] + 108 / 3.96) < 1e-2);
  // focus = 1e30 exceeds sqrt(FLT_MAX) without underflowing Metal's reciprocal (1e-38 is subnormal).
  assert.ok(Number.isFinite(rows![3]![1]) && Math.abs(rows![3]![1] + 36) < 1e-2);
  assert.ok(Number.isFinite(rows![3]![2]), '1e38 focus stays finite on both Metal and SwiftShader');
  console.log('worldcamera: camera schema/budgets + real WebGL2 CoC & exposure kernels verified');
};

registerTest(runCameraWebgl());
