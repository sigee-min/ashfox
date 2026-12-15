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
const structures = slices.find((s) => s.id === 'structures');
assert.ok(structures);
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-showcasecheck-'));
try {
  const products = checkShowcaseSlice(path.join(temp, 'structures'), structures.seeds);
  assert.equal(products.filter((p) => p.kind === 'structure').length, structures.seeds.length);
  checkShowcaseSlice(
    path.join(temp, 'other'),
    slices.filter((s) => s !== structures && !s.id.startsWith('world:')).flatMap((s) => s.seeds),
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
