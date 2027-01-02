import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { settingsBuild } from './support/standalone';
import { runCliBin, withTempDir } from './support/observecheck';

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

  const sprite = path.join(temp, 't.ashfox');
  fs.writeFileSync(
    sprite,
    'ashfox 1\nsprite t { resource i : material { ramp = [#211729, #493038, #81554b, #b57d5c, #edc784]; } profile = tile; canvas = (16px, 16px); fill b { material = i; tone = 1; outline = off; } }\n',
  );
  const has = (d: string) =>
    fs.existsSync(d) &&
    fs.readdirSync(d, { recursive: true, withFileTypes: true }).some((e) => e.isFile());
  const runCheck = (name: string, extra: NodeJS.ProcessEnv = {}) => {
    const t = path.join(temp, name);
    fs.mkdirSync(t, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: t, TEMP: t, TMP: t, ...extra };
    for (const k of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_V8_COVERAGE'])
      if (!(k in extra)) delete env[k];
    const r = runCliBin(['check', sprite], { env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    return path.join(t, 'ashfox-compile-cache');
  };
  assert.equal(has(runCheck('cc-def')), true);
  const exp = path.join(temp, 'cc-exp');
  assert.equal(has(runCheck('cc-ovr', { NODE_COMPILE_CACHE: exp })), false);
  assert.equal(has(exp), true);
  assert.equal(has(runCheck('cc-off', { NODE_DISABLE_COMPILE_CACHE: '1' })), false);
  assert.equal(has(runCheck('cc-cov', { NODE_V8_COVERAGE: path.join(temp, 'cov') })), false);
  fs.mkdirSync(path.join(temp, 'cc-blk'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'cc-blk', 'ashfox-compile-cache'), 'x');
  runCheck('cc-blk');
});
