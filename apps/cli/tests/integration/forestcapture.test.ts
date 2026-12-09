'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foliage, frameStats, renderPng, writeTreeWorld } from './support/treeframes';

/*
 * #345 WebGL capture gate: a multi-species catalog canopy silhouetted against open sky, through
 * the real CLI render path. A dedicated 128u forest world importing the showcase species keeps
 * the render a few seconds instead of compiling the whole aethelgard open world (#539 CI kill).
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-forest-capture-'));
const SPECIES = ['english_oak', 'silver_birch', 'norway_spruce', 'blossom_maple'] as const;
const FOREST_BODY = `  outputs = [glb];
  preview forest_canopy { camera = perspective; stage = noon; position = (0, 14, 60); target = (0, 10, 0); fov = 60; width = 960; height = 600; }
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region wood { landform = continent; at = (0, 0); radius = 120; elevation = 4; climate = temperate; blend = 0; }
  scatter grove { asset = wild_tree; biome = any; density = 0.3; min_spacing = 7; avoid = []; }
  scatter maples { asset = blossom_maple; biome = any; density = 0.15; min_spacing = 9; avoid = []; }
`;

/** `forest_canopy`: a multi-species canopy silhouetted against open sky. */
const testForestCanopy = async (): Promise<void> => {
  const png = await renderPng(temp, [
    writeTreeWorld(temp, 'forest_canopy_probe', SPECIES, FOREST_BODY),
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
