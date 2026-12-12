'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCliBuild, writeWorldWorkspace } from './support/requestkey';

const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-reqkey-'));

const verifyEnvAndFlagEquivalence = (): void => {
  const workspaceDir = path.join(temp, 'env-flag-equiv');
  const configPath = writeWorldWorkspace(workspaceDir);
  const cacheDir = path.join(workspaceDir, '.ashfox-cache');

  const coldEnv = runCliBuild(configPath, [], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const cacheEntriesAfterCold = fs.readdirSync(cacheDir).sort();
  assert.ok(cacheEntriesAfterCold.length > 0, 'cold build should populate disk cache');

  const warmFlag = runCliBuild(configPath, ['--set', 'world.aoStrength=0.25'], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: undefined,
  });
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), cacheEntriesAfterCold);

  const noCacheEnv = runCliBuild(configPath, ['--no-cache'], {
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const noCacheFlag = runCliBuild(configPath, ['--no-cache', '--set', 'world.aoStrength=0.25'], {
    ASHFOX_WORLD_AO_STRENGTH: undefined,
  });

  for (const variant of [warmFlag, noCacheEnv, noCacheFlag]) {
    assert.equal(variant.receipt.sourceHash, coldEnv.receipt.sourceHash);
    assert.equal(variant.requestKey, coldEnv.requestKey);
    assert.equal(variant.bundleHash, coldEnv.bundleHash);
  }
};

try {
  verifyEnvAndFlagEquivalence();
  console.log('CLI build requestKey environment and flag equivalence ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
