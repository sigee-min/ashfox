import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSlicesPartitionShowcase,
  checkShowcaseSlice,
  showcaseCheckSlices,
} from './support/showcaseslice';

// Split from structure.test.ts by package: every showcase check slice that is neither the
// structures slice (structcheck<k>.test.ts) nor a world (showcaseworld<k>.test.ts), in one
// check.
// It also proves the slices partition the showcase, so every entry is checked exactly once.
const main = (): void => {
  const slices = showcaseCheckSlices();
  assertSlicesPartitionShowcase(slices);
  const seeds = slices
    .filter((slice) => slice.id !== 'structures' && !slice.id.startsWith('world:'))
    .flatMap((slice) => slice.seeds);
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-showcasecheck-'));
  try {
    checkShowcaseSlice(path.join(temp, 'showcase'), seeds);
    console.log(`ashfox showcase check ok (${seeds.length} entries)`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
