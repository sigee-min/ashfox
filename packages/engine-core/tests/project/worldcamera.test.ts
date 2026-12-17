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

  const { camera } = testCamera(0, { focus: 'distance' });
  const max = new Float32Array(new Uint32Array([0x7f7fffff]).buffer)[0]!;
  for (const distance of [2 ** -149, 4, max / 2, max]) {
    assert.equal(readCameraOverrides({ distance }).distance, distance);
    const lens = readResolvedCamera({ ...camera, distance });
    assert.ok(Number.isFinite(lens.distance));
  }
  for (const value of [2 ** -150, max * (1 + Number.EPSILON), 1e40]) {
    assert.throws(() => readResolvedCamera({ ...camera, distance: value }), /distance/);
    assert.throws(() => readCameraOverrides({ distance: value }), /distance/);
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
  for (const base of [1024, -127, 127]) {
    assert.throws(
      () =>
        testCamera(base, {
          preset: 'portrait_subject',
          ev_compensation: 0.25,
        }),
      /targetEv/,
    );
  }
}

console.log('worldcamera: camera schema & tier budgets verified');
