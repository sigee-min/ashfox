'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifiedBuild, writeWorldWorkspace } from './support/requestkey';

const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-reqkey-'));

const verifyEnvAndFlagEquivalence = async (): Promise<void> => {
  const workspaceDir = path.join(temp, 'env-flag-equiv');
  const configPath = writeWorldWorkspace(workspaceDir);
  const cacheDir = path.join(workspaceDir, '.ashfox-cache');

  const coldEnv = await verifiedBuild(configPath, [], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const cacheEntriesAfterCold = fs.readdirSync(cacheDir).sort();
  assert.ok(cacheEntriesAfterCold.length > 0, 'cold build should populate disk cache');

  const warmFlag = await verifiedBuild(configPath, ['--set', 'world.aoStrength=0.25'], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: undefined,
  });
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), cacheEntriesAfterCold);

  const noCacheEnv = await verifiedBuild(configPath, ['--no-cache'], {
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const noCacheFlag = await verifiedBuild(
    configPath,
    ['--no-cache', '--set', 'world.aoStrength=0.25'],
    {
      ASHFOX_WORLD_AO_STRENGTH: undefined,
    },
  );

  for (const variant of [warmFlag, noCacheEnv, noCacheFlag]) {
    assert.equal(variant.receipt.sourceHash, coldEnv.receipt.sourceHash);
    assert.equal(variant.requestKey, coldEnv.requestKey);
    assert.equal(variant.bundleHash, coldEnv.bundleHash);
  }
};

void (async () => {
  try {
    await verifyEnvAndFlagEquivalence();
    console.log('CLI request key cache equivalence tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
