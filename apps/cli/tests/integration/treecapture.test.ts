'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  foliage,
  frameStats,
  renderPng,
  showcasePath,
  type FrameStats,
} from './support/treeframes';

/*
 * #345 WebGL capture gates for catalog trees: standalone species renders keep their foliage and
 * species-true silhouettes, and the frostspire `alpine_slope_trees` showcase preview shows conifers
 * grounded up a steep slope. Every frame goes through the real CLI render path.
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-tree-capture-'));

/** Standalone Studio renders: foliage coverage and species-true silhouette proportions. */
const testStandaloneSpecies = async (): Promise<void> => {
  const species = ['english_oak', 'norway_spruce', 'weeping_willow', 'urban_street_tree'];
  const stats = new Map<string, FrameStats>();
  await Promise.all(
    species.map(async (id) => {
      const file = showcasePath(`structures/trees/${id}.ashfox`);
      stats.set(id, frameStats(await renderPng(temp, [file])));
    }),
  );
  for (const [id, s] of stats) {
    assert.ok(foliage(s) > 8000, `${id} renders its leaf canopy (${foliage(s)} foliage px)`);
  }
  const aspect = (id: string): number => stats.get(id)!.foliageRows / stats.get(id)!.foliageCols;
  assert.ok(stats.get('norway_spruce')!.counts.teal > 8000, 'norway_spruce keeps conifer needles');
  assert.ok(
    aspect('norway_spruce') > 1.6,
    `norway_spruce stands tall and narrow (${aspect('norway_spruce')})`,
  );
  assert.ok(
    aspect('weeping_willow') < 1.2,
    `weeping_willow spreads wide (${aspect('weeping_willow')})`,
  );
  assert.ok(
    aspect('norway_spruce') > aspect('weeping_willow') * 1.8,
    'spruce and willow silhouettes stay distinct',
  );
};

/** frostspire_basin `alpine_slope_trees`: catalog conifers grounded up a steep slope. */
const testAlpineSlope = async (): Promise<void> => {
  const png = await renderPng(temp, [
    showcasePath('worlds/frostspire_basin.ashfox'),
    '--view',
    'alpine_slope_trees',
  ]);
  const slope = frameStats(png);
  assert.ok(slope.counts.teal > 40_000, 'alpine_slope_trees shows grounded conifer stands');
  assert.ok(slope.counts.sky > 1000, 'alpine_slope_trees keeps the ridge sky line');
};

const main = async (): Promise<void> => {
  // The world render first, then the cheap species fan-out: on a saturated CI runner the
  // CPU-bound world compile must not share its unit's cores with four Chrome renders (#539).
  await testAlpineSlope();
  await testStandaloneSpecies();
  console.log('tree capture: standalone species silhouettes and alpine slope view passed');
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
