import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { settingsBuild } from './support/standalone';
import { withTempDir } from './support/observecheck';

void withTempDir('ashfox-standalone-cache-', async (temp) => {
  const { writeWs, cliBuild } = settingsBuild(temp);
  const terrainBase = (bundlePath: string): { path: string }[] => {
    const receipt = JSON.parse(fs.readFileSync(path.join(bundlePath, 'receipt.json'), 'utf8')) as {
      files: { path: string }[];
    };
    const rel = receipt.files.find((f) => f.path.endsWith('index.jsonl'))?.path;
    assert.ok(rel);
    const [header] = fs.readFileSync(path.join(bundlePath, rel), 'utf8').split('\n', 1);
    return JSON.parse(header!).arrays.terrain.base.files;
  };

  writeWs();
  const cold = cliBuild();
  assert.equal(cold.status, 0, JSON.stringify(cold.report));
  const warm = cliBuild();
  assert.equal(warm.report.result.bundleHash, cold.report.result.bundleHash);
  const defTerrain = terrainBase(cold.report.result.bundlePath);

  const max2 = cliBuild(['--set', 'blocks.maxColors=2']);
  assert.equal(max2.status, 0);
  const max2Terrain = terrainBase(max2.report.result.bundlePath);
  assert.ok(defTerrain.length);
  assert.notDeepEqual(max2Terrain, defTerrain);
});
