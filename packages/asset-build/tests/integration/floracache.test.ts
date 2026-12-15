import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-flora-cache-'));
const world = path.join(root, 'assets/worlds/peak.ashfox');
const sprite = path.resolve(
  __dirname,
  '../../../../packages/engine-core/assets/sprites/flora/short_grass.ashfox',
);
const copy = path.join(root, 'short_grass.ashfox');
const cache = path.join(root, 'cache');
const build = (cacheDir: string) =>
  execFileSync(
    process.execPath,
    [require.resolve('./support/floracache.js'), sprite, copy, world, cacheDir],
    {
      encoding: 'utf8',
      env: { ...process.env, ASHFOX_NO_CACHE: '0' },
    },
  );

try {
  fs.mkdirSync(path.dirname(world), { recursive: true });
  fs.writeFileSync(
    world,
    `ashfox 1
world peak {
  terrain { size = 64u; chunk_size = 64u; seed = 5; }
  region core { landform = continent; at = (0, 0); radius = 32; elevation = 18; climate = temperate; }
}`,
  );
  const source = fs.readFileSync(sprite, 'utf8');
  fs.writeFileSync(copy, source);
  const original = build(cache);
  assert.ok(fs.readdirSync(cache).some((name) => name.endsWith('.bin')));
  fs.writeFileSync(copy, source.replace(/flora\.biome_leaf\b/g, 'flora.flower_stem'));
  const warm = build(cache);
  const clean = build(path.join(root, 'clean'));
  assert.notEqual(clean, original);
  assert.equal(warm, clean);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
