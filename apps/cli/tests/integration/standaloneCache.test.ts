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

  const src =
    'ashfox 1\nsprite t { resource i : material { ramp = [#111111, #444444, #888888, #cccccc]; } profile = tile; canvas = (8px, 8px); fill b { material = i; tone = 1; outline = off; } }\n';
  const uid = process.getuid?.();
  const dir = uid === undefined ? 'ashfox-compile-cache' : `ashfox-compile-cache-${uid}`;
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_V8_COVERAGE'])
    delete base[k];
  const has = (d: string) => fs.existsSync(d) && fs.readdirSync(d).length > 0;
  const run = (n: string, x: NodeJS.ProcessEnv = {}) => {
    const t = path.join(temp, n);
    fs.mkdirSync(t, { recursive: true });
    const env = { ...base, TMPDIR: t, TEMP: t, TMP: t, ...x };
    const r = runCliBin(['check', '--stdin'], { env, input: src });
    assert.equal(r.status === 0 && r.stderr === '', true, r.stderr);
    return path.join(t, dir);
  };
  const exp = path.join(temp, 'cc-exp');
  assert.equal(has(run('cc-def')), true);
  assert.equal(has(run('cc-ovr', { NODE_COMPILE_CACHE: exp })) || !has(exp), false);
  assert.equal(has(run('cc-off', { NODE_DISABLE_COMPILE_CACHE: '1' })), false);
  assert.equal(has(run('cc-cov', { NODE_V8_COVERAGE: path.join(temp, 'cov') })), false);
  fs.mkdirSync(path.join(temp, 'cc-blk'));
  fs.writeFileSync(path.join(temp, 'cc-blk', dir), 'x');
  run('cc-blk');
  if (uid !== undefined) {
    fs.mkdirSync(path.join(temp, 'cc-open', dir), { recursive: true });
    fs.chmodSync(path.join(temp, 'cc-open', dir), 0o777);
    assert.equal(has(run('cc-open')), false);
  }
});
