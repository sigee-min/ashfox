import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WORLD_AMBIENCE_TUNING } from '../../../../packages/library/sdk/spec/ambience';
import {
  readCameraOverrides,
  readResolvedCamera,
} from '../../../../packages/library/sdk/spec/camera';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { generateRuntimeSdk } from '../../src';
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

console.log('worldcamera: camera schema & tier budgets verified');
