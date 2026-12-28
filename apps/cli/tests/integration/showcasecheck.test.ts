import assert from 'node:assert/strict';
import path from 'node:path';
import { withTempDir } from './support/observecheck';
import {
  assertSlicesPartitionShowcase,
  checkShowcaseSlice,
  showcaseCheckSlices,
} from './support/showcaseslice';

const slices = showcaseCheckSlices();
assertSlicesPartitionShowcase(slices);
const structures = slices.find((s) => s.id === 'structures');
const worlds = slices.filter((s) => s.id.startsWith('world:'));
assert.ok(structures);
assert.deepEqual(
  worlds.map((slice) => slice.id),
  ['world:fantasy_harbor', 'world:watershed_frontier'],
);

void withTempDir('ashfox-showcasecheck-', async (temp) => {
  const products = await checkShowcaseSlice(path.join(temp, 'structures'), structures.seeds);
  assert.equal(products.filter((p) => p.kind === 'structure').length, structures.seeds.length);
  await checkShowcaseSlice(
    path.join(temp, 'other'),
    slices.filter((s) => s !== structures && !s.id.startsWith('world:')).flatMap((s) => s.seeds),
  );
  for (const world of worlds) {
    await checkShowcaseSlice(path.join(temp, world.id.replace(':', '-')), world.seeds);
  }
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
