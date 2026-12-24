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
import {
  BuildFailure,
  narrowSnapshotToEntries,
  readSingleSnapshot,
  readSnapshot,
} from '@ashfox/asset-build';
import { readObservationFileSnapshot } from '../../src/observe/prepare';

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
  const renderErr = (file: string) => {
    const res = runCliBin(['render', file]);
    assert.equal(res.signal, null, res.stderr);
    return {
      status: res.status,
      error: (JSON.parse(res.stderr) as { error: { code: string; message: string; file?: string } })
        .error,
    };
  };
  const missingLocal = renderErr(path.join(diagDir, 'entry.ashfox'));
  assert.equal(missingLocal.status, 1);
  assert.equal(missingLocal.error.code, 'source.import');
  assert.equal(missingLocal.error.file, 'b.ashfox');

  // Package import resolves against enclosing workspace diagnostics before rendering.
  const pkgErrDir = path.join(temp, 'pkg-err');
  const pkgErrEntry = path.join(pkgErrDir, 'entry.ashfox');
  const pkgErrWs = path.join(pkgErrDir, '.ashfoxworkspace');
  writeFiles(pkgErrDir, {
    'entry.ashfox': 'ashfox 1\nmodel entry { import "other/library" as a; }\n',
    '.ashfoxworkspace': '{broken',
  });
  let expectedWsError: BuildFailure | undefined;
  try {
    readSnapshot(pkgErrEntry);
  } catch (error) {
    assert.ok(error instanceof BuildFailure);
    expectedWsError = error;
  }
  assert.ok(expectedWsError);
  assert.equal(expectedWsError.code, 'workspace.config');
  const brokenRender = renderErr(pkgErrEntry);
  assert.equal(brokenRender.status, expectedWsError.exitCode);
  assert.equal(brokenRender.error.code, expectedWsError.code);
  assert.equal(brokenRender.error.message, expectedWsError.message);
  assert.ok(brokenRender.error.message.startsWith(`${pkgErrWs}: `));

  // Without an enclosing workspace, a package import retains its standalone source.import error.
  fs.rmSync(pkgErrWs);
  const noWsRender = renderErr(pkgErrEntry);
  assert.equal(noWsRender.status, 1);
  assert.equal(noWsRender.error.code, 'source.import');

  // Valid workspace resolution narrows to the selected entry and includes the package module.
  const pkgOkDir = path.join(temp, 'pkg-ok');
  writeFiles(pkgOkDir, {
    'assets/other/library.ashfox': 'ashfox 1\nmodule library {}\n',
    'assets/main/entry.ashfox': 'ashfox 1\nmodel entry { import "other/library" as a; }\n',
  });
  writeWorkspace(pkgOkDir, {
    name: 'pkg-ok',
    packages: [
      pkgSpec({
        name: 'other',
        root: 'assets/other',
        modules: [{ subpath: './library', path: 'library.ashfox' }],
      }),
      pkgSpec({
        name: 'main',
        root: 'assets/main',
        entries: ['entry'],
        dependencies: ['other'],
      }),
    ],
  });
  const pkgOkEntry = path.join(pkgOkDir, 'assets/main/entry.ashfox');
  const expectedNarrowed = narrowSnapshotToEntries(readSnapshot(pkgOkEntry), [
    'assets/main/entry.ashfox',
  ]);
  assert.equal(readObservationFileSnapshot(pkgOkEntry).hash, expectedNarrowed.hash);

  // A std pack module that a one-file world imports may export structure files.
  const loneDir = path.join(temp, 'lone');
  writeFiles(loneDir, {
    'assets/worlds/lone.ashfox':
      'ashfox 1 world lone { import "std/world/prop/countryside" as plants; }',
  });
  readObservationFileSnapshot(path.join(loneDir, 'assets/worlds/lone.ashfox'));

  // 2. Real CLI build with layered settings precedence: workspace < env < --set + warm cache parity.
  const cfgDir = path.join(temp, 'cfg');
  const showcase = (rel: string) =>
    fs.readFileSync(path.join(REPO_ROOT, 'docs/showcase/assets', rel), 'utf8');
  const saltPanWorld = `ashfox 1
world salt_pan_fixture {
  terrain {
    seed = 417; size = 64u; chunk_size = 64u; chunk_quads = 8; streaming = true;
    sea_level = 0; ocean_floor = -9; edge = landlocked;
    hydrology { rivers = 0; lakes = false; }
  }
  region salt_pan {
    landform = basin; at = (0, 0); radius = 30; elevation = 9;
    climate = arid; blend = 8; ruggedness = 0.05;
  }
  region ridge {
    landform = ridged_spire; at = (-18, -14); radius = 14; elevation = 24;
    climate = tundra; blend = 8; ruggedness = 0.4;
  }
}
`;
  writeFiles(cfgDir, {
    'assets/sprites/moss_brick.ashfox': showcase('sprites/moss_brick.ashfox'),
    'assets/sprites/seed_pouch.ashfox': showcase('sprites/seed_pouch.ashfox'),
    'assets/worlds/salt_pan_fixture.ashfox': saltPanWorld,
  });
  const wsPath = path.join(cfgDir, '.ashfoxworkspace');
  const writeWs = (settings?: Record<string, unknown>) =>
    writeWorkspace(cfgDir, {
      name: 'settings-overrides',
      ...(settings ? { settings } : {}),
      packages: [
        pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['moss_brick', 'seed_pouch'] }),
        pkgSpec({
          name: 'worlds',
          root: 'assets/worlds',
          entries: ['salt_pan_fixture'],
        }),
      ],
      build: { directory: 'build' },
      exports: [
        exportSpec('moss_brick', 'sprites', 'moss_brick', 'png', 'dist/sprites/moss_brick'),
        exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites/seed_pouch'),
        exportSpec(
          'salt_pan_fixture',
          'worlds',
          'salt_pan_fixture',
          'glb',
          'dist/worlds/salt_pan_fixture',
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
