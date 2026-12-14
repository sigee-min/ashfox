import assert from 'node:assert/strict';
import { DEFAULT_ASHFOX_SETTINGS } from '@ashfox/engine-core';
import { resolveBuildOptions } from '../../../../packages/asset-build/src/node/planLayout';
import { compare, high, low, withIdentity } from './support/worldidentity';

withIdentity((fixture) => {
  const snapshot = fixture(true);
  assert.deepEqual(compare(snapshot), compare(snapshot, DEFAULT_ASHFOX_SETTINGS));
  const configured = fixture(true, low);
  const reset = compare(configured, DEFAULT_ASHFOX_SETTINGS);
  const dispatch = resolveBuildOptions(configured, { settings: DEFAULT_ASHFOX_SETTINGS });
  assert.equal(dispatch.settings?.world.village.dressing, reset.dressing);
  assert.equal(reset.dressing, DEFAULT_ASHFOX_SETTINGS.world.village.dressing);
  assert.notEqual(reset.buildKey, compare(configured).buildKey);
  const invalid = { world: { aoStrength: 2 } };
  assert.throws(() => resolveBuildOptions(snapshot, { settings: invalid }), {
    code: 'settings.invalid',
  });
  const structures = fixture(false);
  assert.deepEqual(compare(structures, low), compare(structures, high));
});
