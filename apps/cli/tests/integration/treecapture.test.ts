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
  writeTreeWorld,
  type FrameStats,
} from './support/treeframes';

/*
 * #345 WebGL capture gates for catalog trees: standalone species renders keep their foliage and
 * species-true silhouettes, and an `alpine_slope_trees` view of a 128u tundra fixture shows the
 * frostspire conifers grounded up a slope. Every frame goes through the real CLI render path.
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

const SLOPE_SPECIES = ['norway_spruce', 'scots_pine', 'alpine_snag'] as const;
const SLOPE_BODY = `  outputs = [glb];
  preview alpine_slope_trees { camera = perspective; stage = noon; position = (-56, 14, 0); target = (20, 30, 0); fov = 60; width = 960; height = 600; }
  terrain { size = 128u; chunk_size = 64u; seed = 77; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region slope { landform = basin; at = (-40, 0); radius = 110; elevation = 36; climate = tundra; blend = 0; ruggedness = 0.3; }
  scatter alpine_spruces { asset = norway_spruce; biome = any; density = 0.35; min_spacing = 6; avoid = [cliffs]; }
  scatter alpine_pines { asset = wild_tree; biome = any; density = 0.2; min_spacing = 7; avoid = [cliffs]; }
`;

/** A steep tundra slope: conifer stands stay grounded up the ridge under the sky line. */
const testAlpineSlope = async (): Promise<void> => {
  const world = writeTreeWorld(temp, 'alpine_slope_probe', SLOPE_SPECIES, SLOPE_BODY);
  const png = await renderPng(temp, [world, '--view', 'alpine_slope_trees']);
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
