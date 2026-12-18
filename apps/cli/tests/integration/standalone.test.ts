'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  exportSpec,
  pkgSpec,
  REPO_ROOT,
  runCliBin,
  withTempDir,
  writeFiles,
  writeWorkspace,
} from './support/observecheck';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { readSingleSnapshot } from '@ashfox/asset-build';

withTempDir('ashfox-standalone-', async (temp) => {
  // 1. Cycle and missing import fail closed on standalone snapshot.
  const diagDir = path.join(temp, 'diag');
  writeFiles(diagDir, {
    'entry.ashfox': 'ashfox 1\nmodel entry { import "./a.ashfox" as a; }\n',
    'a.ashfox': 'ashfox 1\nmodule a { import "./b.ashfox" as b; }\n',
    'b.ashfox': 'ashfox 1\nmodule b { import "./a.ashfox" as a; }\n',
  });
  assert.throws(() => readSingleSnapshot(path.join(diagDir, 'entry.ashfox')), {
    code: 'source.cycle',
  });
  writeFiles(diagDir, { 'b.ashfox': 'ashfox 1\nmodule b { import "./missing.ashfox" as m; }\n' });
  assert.throws(() => readSingleSnapshot(path.join(diagDir, 'entry.ashfox')), {
    code: 'source.import',
  });

  // 2. Real CLI build with layered settings precedence: workspace < env < --set + warm cache parity.
  const cfgDir = path.join(temp, 'cfg');
  const showcase = (rel: string) =>
    fs.readFileSync(path.join(REPO_ROOT, 'docs/showcase/assets', rel), 'utf8');
  writeFiles(cfgDir, {
    'assets/sprites/moss_brick.ashfox': showcase('sprites/moss_brick.ashfox'),
    'assets/sprites/seed_pouch.ashfox': showcase('sprites/seed_pouch.ashfox'),
    'assets/structures/nature/evaporite.ashfox': showcase('structures/nature/evaporite.ashfox'),
    'assets/worlds/dawn_salt_flats.ashfox': showcase('worlds/dawn_salt_flats.ashfox'),
  });
  const wsPath = path.join(cfgDir, '.ashfoxworkspace');
  const writeWs = (settings?: Record<string, unknown>) =>
    writeWorkspace(cfgDir, {
      name: 'settings-overrides',
      ...(settings ? { settings } : {}),
      packages: [
        pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['moss_brick', 'seed_pouch'] }),
        pkgSpec({
          name: 'structures',
          root: 'assets/structures',
          entries: [{ name: 'natural_boulder', path: 'nature/evaporite.ashfox' }],
        }),
        pkgSpec({
          name: 'worlds',
          root: 'assets/worlds',
          entries: ['dawn_salt_flats'],
          dependencies: ['structures'],
        }),
      ],
      build: { directory: 'build' },
      exports: [
        exportSpec('moss_brick', 'sprites', 'moss_brick', 'png', 'dist/sprites/moss_brick'),
        exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites/seed_pouch'),
        exportSpec(
          'dawn_salt_flats',
          'worlds',
          'dawn_salt_flats',
          'glb',
          'dist/worlds/dawn_salt_flats',
        ),
      ],
    });
  const cliBuild = (extraArgs: readonly string[] = [], extraEnv: Record<string, string> = {}) => {
    const res = runCliBin(['build', wsPath, '--json', ...extraArgs], {
      env: { ...process.env, ...extraEnv },
    });
    assert.equal(res.signal, null, res.stderr);
    return { status: res.status, report: JSON.parse(res.stdout) };
  };
  const readTerrainBase = (bundlePath: string) => {
    const receipt = JSON.parse(fs.readFileSync(path.join(bundlePath, 'receipt.json'), 'utf8')) as {
      files: { path: string }[];
    };
    const rel = receipt.files.find((f) => f.path.endsWith('terrain_base.png'))?.path;
    assert.ok(rel);
    const bytes = fs.readFileSync(path.join(bundlePath, rel));
    const decoded = decodePngBytesRgba(bytes)!;
    const colors = new Set<number>();
    for (let i = 0; i < decoded.rgba.length; i += 4)
      colors.add((decoded.rgba[i]! << 16) | (decoded.rgba[i + 1]! << 8) | decoded.rgba[i + 2]!);
    return { bytes, exactColors: colors.size };
  };

  writeWs();
  const cold = cliBuild();
  assert.equal(cold.status, 0, JSON.stringify(cold.report));
  const warm = cliBuild();
  assert.equal(warm.report.result.bundleHash, cold.report.result.bundleHash);
  const defTerrain = readTerrainBase(cold.report.result.bundlePath);

  const max2 = cliBuild(['--set', 'blocks.maxColors=2']);
  assert.equal(max2.status, 0);
  const max2Terrain = readTerrainBase(max2.report.result.bundlePath);
  assert.notEqual(Buffer.compare(defTerrain.bytes, max2Terrain.bytes), 0);
  assert.ok(max2Terrain.exactColors < defTerrain.exactColors);

  // Layered audit precedence: workspace (fail) < env (pass) < --set (fail).
  writeWs({ audit: { maxGroundLuminanceSpread: 1.8 } });
  assert.equal(cliBuild().status, 3);
  assert.equal(cliBuild([], { ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5' }).status, 0);
  assert.equal(
    cliBuild(['--set', 'audit.maxConfettiRatio=0'], {
      ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5',
    }).status,
    3,
  );
  console.log('standalone: import boundary, cold/warm build & policy precedence ok');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
