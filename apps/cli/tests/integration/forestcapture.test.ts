'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foliage, frameStats, renderPng, writeGrove } from './support/treeframes';

/*
 * #345 WebGL capture gate: the `canopy` fixture preview shows a multi-species
 * catalog canopy silhouetted against open sky, through the real CLI render path.
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-forest-capture-'));

/** `canopy`: a multi-species canopy silhouetted against open sky. */
const testForestCanopy = async (): Promise<void> => {
  const png = await renderPng(temp, [writeGrove(temp, false), '--view', 'canopy']);
  const forest = frameStats(png);
  const palette = (['green', 'teal', 'blossom', 'autumn'] as const).filter(
    (c) => forest.counts[c] > 1000,
  );
  assert.ok(palette.length >= 4, `canopy mixes species palettes (${palette.join(', ')})`);
  assert.ok(forest.skyTopThird > 10_000, 'tree crowns stand out against open sky');
  assert.ok(foliage(forest) > 60_000, 'canopy is filled with stamped catalog trees');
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
