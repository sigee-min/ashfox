import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle } from '@ashfox/asset-build';
import {
  copyFixture,
  inspectWorldNpcs,
  readWorldOnlySnapshot,
  replaceText,
  trimToVehicle,
} from './support/worldshot';

const verifyNoCacheWorldNpcs = async (): Promise<void> => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-npc-')));
  try {
    const localCfg = copyFixture(path.join(dir, 'local'), trimToVehicle);
    const localInfo = inspectWorldNpcs(
      await compileNodeBundle(readWorldOnlySnapshot(localCfg), 'worldshot-npc', undefined, {
        noCache: true,
      }),
    );
    assert.ok(localInfo.bindings.some((b) => b.id === 'dock_skiff'));
    assert.ok(!localInfo.bindings.some((b) => b.id === 'barrel'));

    const noNpcCfg = copyFixture(path.join(dir, 'none'), (root) => {
      trimToVehicle(root);
      replaceText(
        path.join(root, 'assets/module/port/colony.ashfox'),
        'vehicles = [skiff_cart];',
        '',
      );
      replaceText(
        path.join(root, 'assets/worlds/beacon_cove.ashfox'),
        'import "../models/dock_skiff.ashfox" as dock_skiff;\n',
        '',
      );
    });
    const noNpcInfo = inspectWorldNpcs(
      await compileNodeBundle(readWorldOnlySnapshot(noNpcCfg), 'worldshot-npc', undefined, {
        noCache: true,
      }),
    );
    assert.deepEqual(noNpcInfo.actual, []);
    assert.deepEqual(noNpcInfo.bindings, []);

    const missingCfg = copyFixture(path.join(dir, 'missing'), (root) => {
      trimToVehicle(root);
      replaceText(
        path.join(root, 'assets/worlds/beacon_cove.ashfox'),
        'import "../models/dock_skiff.ashfox" as dock_skiff;\n',
        '',
      );
    });
    await assert.rejects(
      () =>
        compileNodeBundle(readWorldOnlySnapshot(missingCfg), 'worldshot-npc', undefined, {
          noCache: true,
        }),
      /missing dock_skiff/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

verifyNoCacheWorldNpcs().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
