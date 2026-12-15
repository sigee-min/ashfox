import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {
  assertSlicesPartitionShowcase,
  showcaseCheckSlices,
  checkShowcaseSlice,
} from './support/showcaseslice';
const slices = showcaseCheckSlices();
assertSlicesPartitionShowcase(slices);
const worlds = slices.filter((s) => s.id.startsWith('world:'));
assert.ok(worlds.length >= 5);
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-showcaseworlds-'));
void (async () => {
  try {
    for (const world of worlds)
      await checkShowcaseSlice(path.join(temp, world.id.replace(':', '-')), world.seeds);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
