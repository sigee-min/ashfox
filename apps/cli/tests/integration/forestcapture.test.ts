'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foliage, frameStats, renderPng, showcasePath } from './support/treeframes';

/*
 * #345 WebGL capture gate: the aethelgard `forest_canopy` showcase preview shows a multi-species
 * catalog canopy silhouetted against open sky, through the real CLI render path.
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-forest-capture-'));

/** aethelgard_openworld `forest_canopy`: a multi-species canopy silhouetted against open sky. */
const testForestCanopy = async (): Promise<void> => {
  const png = await renderPng(temp, [
    showcasePath('worlds/aethelgard_openworld.ashfox'),
    '--view',
    'forest_canopy',
  ]);
  const forest = frameStats(png);
  const palette = (['green', 'teal', 'blossom', 'autumn'] as const).filter(
    (c) => forest.counts[c] > 1000,
  );
  assert.ok(palette.length >= 4, `forest_canopy mixes species palettes (${palette.join(', ')})`);
  assert.ok(forest.skyTopThird > 10_000, 'forest_canopy silhouettes the canopy against open sky');
  assert.ok(foliage(forest) > 60_000, 'forest_canopy is filled with stamped catalog trees');
};

const main = async (): Promise<void> => {
  await testForestCanopy();
  console.log('forest capture: multi-species canopy view passed');
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
