'use strict';
import { waterBuilds } from './support/configuration';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-config-water-'));
void (async () => {
  try {
    // What leaves a water world as it is: the same build again, and a setting outside water.
    const { built } = waterBuilds(temp);
    const [plain, again, coarse] = await Promise.all([
      built(['--no-cache']),
      built(['--no-cache']),
      built(['--set', 'blocks.maxColors=3']),
    ]);
    assert.equal(again.generation, plain.generation);
    assert.deepEqual(coarse.water, plain.water);
    console.log('water setting that changes nothing test ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
