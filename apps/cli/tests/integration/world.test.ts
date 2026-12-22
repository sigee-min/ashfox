import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isPngBytes, writeGreenvaleWorkspace } from './support/greenvale';
import { commandOutput, REPO_ROOT, runJson, withTempDir, writeFiles } from './support/observecheck';
import { assertWorldPng } from './support/worldframe';

const runTests = (): Promise<void> =>
  withTempDir('ashfox-world-cli-', async (temp) => {
    const docsRes = await runJson('docs', 'world', '--json');
    assert.equal(docsRes.ok, true);
    assert.equal(docsRes.result.topic, 'world');

    const fixDir = path.join(temp, 'implicit-fixtures');
    const fixWs = path.join(fixDir, '.ashfoxworkspace');
    const std = (rel: string) =>
      fs.readFileSync(path.join(REPO_ROOT, 'packages/library/std', rel), 'utf8');
    const cfg =
      '{"format":"ashfox-workspace","version":1,"name":"fx","packages":[{"name":"w","root":"assets/worlds","manifest":{"format":"ashfox-package","version":1,"dependencies":[],"modules":[],"entries":[{"name":"p","path":"p.ashfox"}]}}],"include":["assets/**/*.ashfox"],"ignore":[],"build":{"directory":"dist"},"exports":[]}';
    const worldSrc =
      'ashfox 1\nworld p {\nterrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }\nregion flat { landform = continent; at = (0, 0); radius = 48; elevation = 12; climate = temperate; blend = 0; }\npoi l { asset = modern_streetlight; at = (0.5, 0.5); }\npoi b { asset = modern_bench; at = (4, 0.5); }\nscatter s { asset = modern_bollard; biome = any; density = 0.25; min_spacing = 3; avoid = []; }\n}\n';
    writeFiles(fixDir, { '.ashfoxworkspace': cfg, 'assets/worlds/p.ashfox': worldSrc });
    const buildFix = async (...flags: string[]) => runJson('build', fixWs, '--json', ...flags);
    const coldFix = await buildFix();
    assert.equal(coldFix.ok, true);
    writeFiles(fixDir, {
      'library/std/asset/furniture/oak_chair.ashfox': `${std('asset/furniture/oak_chair.ashfox')}\n// x`,
    });
    const unusedFix = await buildFix();
    assert.deepEqual(
      [unusedFix.result.requestKey, unusedFix.result.bundleHash],
      [coldFix.result.requestKey, coldFix.result.bundleHash],
    );
    const bollardPath = path.join(fixDir, 'library/std/asset/street/modern_bollard.ashfox');
    writeFiles(fixDir, {
      'library/std/asset/street/modern_bollard.ashfox': 'ashfox 1\nmodel modern_bollard { bad',
    });
    const badOverride = await commandOutput(['build', fixWs, '--json', '--no-cache'], {
      timeout: 300000,
    });
    assert.notEqual(badOverride.status, 0);
    assert.match(badOverride.stdout + badOverride.stderr, /modern_bollard/);
    const bollard = std('asset/street/modern_bollard.ashfox');
    fs.writeFileSync(bollardPath, bollard.replace('height = 1.6u;', 'height = 9.6u;'));
    const ovFix = await buildFix();
    assert.notEqual(ovFix.result.bundleHash, coldFix.result.bundleHash);

    const worldPath = writeGreenvaleWorkspace(temp);
    const checkRes = await runJson('check', worldPath, '--json', '--no-cache');
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.result.kind, 'world');
    assert.equal(checkRes.result.stats.chunks, 4);
    assert.equal(checkRes.result.audit.passed, true);

    const frame = async (
      args: readonly string[],
      label: string,
      width?: number,
      height?: number,
    ) => {
      const out = path.join(temp, `${label}.png`);
      const res = await commandOutput(['render', worldPath, ...args, '--output', out], {
        timeout: 300000,
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const bytes = fs.readFileSync(out);
      assert.ok(isPngBytes(bytes));
      const w = width ?? bytes.readUInt32BE(16);
      const h = height ?? bytes.readUInt32BE(20);
      assertWorldPng(bytes, w, h, label);
      if (width !== undefined && height !== undefined) {
        assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height], label);
      }
      return bytes;
    };

    await frame([], 'top');
    await frame(['--view', 'top_wide'], 'top_wide', 320, 200);
    for (const [a, b, w, h] of [
      ['perspective', 'rear', 320, 200],
      ['front_view', 'back_view', 160, 100],
    ] as const) {
      const [left, right] = await Promise.all([
        frame(['--view', a], a, w, h),
        frame(['--view', b], b, w, h),
      ]);
      assert.ok(!left.equals(right), `${a} and ${b} must render distinct frames`);
    }
    await frame(['--view', 'trans_view'], 'trans_view', 160, 100);

    for (const [name, preview, diagnostic] of [
      ['gif', 'anim { kind = gif; camera = perspective; }', /gif/i],
      ['cam', 'under { camera = bottom; }', /bottom/i],
      ['bg', 'chk { background = checker; }', /checker/i],
      ['wet', 'soaked { weather = rain; wetness = 1.5; }', /wetness out of range/],
    ] as const) {
      const file = path.join(temp, 'assets/worlds', `bad-${name}.ashfox`);
      fs.writeFileSync(
        file,
        `ashfox 1\nworld bad_${name} { terrain { size = 64u; chunk_size = 64u; seed = 1; } preview ${preview} region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; } }`,
      );
      const bad = await commandOutput(['check', file, '--json', '--no-cache'], { timeout: 300000 });
      assert.notEqual(bad.status, 0);
      assert.match(bad.stdout + bad.stderr, diagnostic);
    }

    const badWaterFile = path.join(temp, 'assets/worlds', 'bad-water-override.ashfox');
    fs.writeFileSync(
      badWaterFile,
      'ashfox 1\nworld bad_water {\n  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }\n  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 48; climate = tundra; blend = 6; }\n  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }\n  water ocean { preset = deep_ocean; clarity = 0.2; foam_strength = 0.95; }\n}\n',
    );
    const badWater = await commandOutput(['build', badWaterFile, '--json', '--no-cache'], {
      timeout: 300000,
    });
    assert.notEqual(badWater.status, 0);
    assert.match(badWater.stdout + badWater.stderr, /expected water body id; got ocean/);
  });

runTests()
  .then(() => console.log('world cli tests ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
