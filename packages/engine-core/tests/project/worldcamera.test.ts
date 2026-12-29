import assert from 'node:assert/strict';
import {
  readCameraOverrides,
  readResolvedCamera,
} from '../../../../packages/library/sdk/spec/camera';
import { testCamera } from '../../../sdk/tests/support/worldatmo';

// 1. Pure data: camera schema precision/rejection bounds and tier DoF/meter budgets.
{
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
