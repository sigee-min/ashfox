'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import {
  CLI_BIN,
  commandOutput,
  REPO_ROOT,
  runCliBin,
  withTempDir,
  writeFiles,
} from './support/observecheck';
import { decodePngBytesRgba, waitForMeshoptEncoder } from '@ashfox/engine-core';
import { readSingleSnapshot, readSnapshot, verifyCurrent } from '@ashfox/asset-build';
import {
  STD_INDEX,
  virtualLibraryLogicalPath,
} from '../../../../packages/engine-core/src/project/stdlib/resolve';

const implicitPaths = [STD_INDEX, 'std/core/camera/presets', 'std/core/look/presets'].map(
  virtualLibraryLogicalPath,
);
const diamondSources: Readonly<Record<string, string>> = {
  'entry.ashfox':
    'ashfox 1\nmodel entry { import "./modules/left.ashfox" as left; import "./modules/right.ashfox" as right; }\n',
  'modules/left.ashfox': 'ashfox 1\nmodule left { import "./shared.ashfox" as shared; }\n',
  'modules/right.ashfox':
    'ashfox 1\nmodule right { import "../modules/shared.ashfox" as shared; }\n',
  'modules/shared.ashfox': 'ashfox 1\nmodule shared {}\n',
};

const verifyDiamondAndDepth = (temp: string): void => {
  // 1. Diamond snapshot opens and inspects each canonical file exactly once.
  const dir = path.join(temp, 'diamond');
  writeFiles(dir, diamondSources);
  fs.mkdirSync(path.join(dir, '.git'));
  const entry = path.join(dir, 'entry.ashfox');
  const engine =
    require('@ashfox/engine-core/exports/nonWorld') as typeof import('@ashfox/engine-core/exports/nonWorld');
  const inspect = mock.fn(engine.inspectNativeSource);
  const inspectGetter = mock.getter(engine, 'inspectNativeSource', () => inspect);
  const open = mock.method(fs, 'openSync');
  const expected = Object.keys(diamondSources).sort();
  try {
    const before = readSnapshot(entry);
    assert.equal(before.hash, '27f236a59ceaa7723a38612b862f95408539717be587af44a25f17e52c8e4c9b');
    const opened = open.mock.calls
      .map((c) => c.arguments[0])
      .filter((f): f is string => typeof f === 'string' && f.startsWith(dir + path.sep))
      .map((f) => path.relative(dir, f).split(path.sep).join('/'))
      .sort();
    assert.deepEqual(opened, expected);
    assert.deepEqual(
      inspect.mock.calls.map((c) => c.arguments[1]).sort(),
      [...expected, ...implicitPaths].sort(),
    );
    assert.deepEqual(readSingleSnapshot(entry), before);
    fs.writeFileSync(path.join(dir, 'modules/shared.ashfox'), 'ashfox 1\nmodule shared { }\n');
    assert.notEqual(readSnapshot(entry).hash, before.hash);
  } finally {
    open.mock.restore();
    inspectGetter.mock.restore();
  }

  // 2. Cycle, missing import, and wrong-kind dependency diagnostics.
  const diagDir = path.join(temp, 'diag');
  writeFiles(diagDir, {
    ...diamondSources,
    'modules/shared.ashfox': 'ashfox 1\nmodule shared { import "./left.ashfox" as left; }\n',
  });
  const diagEntry = path.join(diagDir, 'entry.ashfox');
  assert.throws(() => readSingleSnapshot(diagEntry), {
    code: 'source.cycle',
    message: 'modules/left.ashfox',
    exitCode: 1,
  });
  writeFiles(diagDir, {
    'modules/shared.ashfox': diamondSources['modules/shared.ashfox'],
    'modules/right.ashfox': 'ashfox 1\nmodule right { import "./absent.ashfox" as s; }\n',
  });
  assert.throws(() => readSingleSnapshot(diagEntry), {
    code: 'source.import',
    exitCode: 1,
  });
  writeFiles(diagDir, {
    'entry.ashfox': diamondSources['entry.ashfox'].replace(
      '}',
      'import "./modules/shared.ashfox" as bad; }',
    ),
    'modules/right.ashfox': diamondSources['modules/right.ashfox'],
    'modules/shared.ashfox': 'ashfox 1\nmodel shared {}\n',
  });
  assert.throws(() => readSingleSnapshot(diagEntry), {
    code: 'source.import',
    message: 'Expected module: modules/shared.ashfox',
  });

  // 3. Cached shared module allowed at depth 32, rejected at depth 33.
  const depthDir = path.join(temp, 'depth');
  const depthFiles: Record<string, string> = {
    'entry.ashfox':
      'ashfox 1\nmodel entry { import "./shared.ashfox" as shared; import "./layer0.ashfox" as chain; }\n',
    'shared.ashfox': diamondSources['modules/shared.ashfox'],
  };
  for (let i = 0; i <= 31; i++)
    depthFiles[`layer${i}.ashfox`] =
      `ashfox 1\nmodule layer${i} { import "./${i >= 30 ? 'shared' : `layer${i + 1}`}.ashfox" as next; }\n`;
  writeFiles(depthDir, depthFiles);
  const depthEntry = path.join(depthDir, 'entry.ashfox');
  assert.equal(readSingleSnapshot(depthEntry).files.length, 33 + implicitPaths.length);
  fs.writeFileSync(
    path.join(depthDir, 'layer30.ashfox'),
    'ashfox 1\nmodule layer30 { import "./layer31.ashfox" as next; }\n',
  );
  assert.throws(() => readSingleSnapshot(depthEntry), {
    code: 'source.cycle',
    message: 'shared.ashfox',
  });
};

void withTempDir('ashfox-standalone-', async (temp) => {
  verifyDiamondAndDepth(temp);
  await waitForMeshoptEncoder();

  const run = (command: string, input: string) => {
    const res = runCliBin([command, input, '--json']);
    assert.equal(res.signal, null, res.stderr);
    return JSON.parse(res.stdout);
  };
  const compare = async (...args: string[]) => {
    const { status, stdout, stderr } = runCliBin(args);
    const res = await commandOutput(args, { executable: CLI_BIN });
    assert.deepEqual(
      { status: res.status, stdout: res.stdout, stderr: res.stderr },
      { status, stdout, stderr },
    );
    return res;
  };

  const baseDir = path.join(temp, 'assets');
  fs.cpSync(path.join(REPO_ROOT, 'docs/showcase/assets'), baseDir, {
    recursive: true,
  });
  const hashes = new Map<string, string>();
  for (const [file, kind] of [
    ['sprites/seed_pouch.ashfox', 'sprite'],
    ['models/tideline_heron.ashfox', 'model'],
    ['sounds/leaf_steps.ashfox', 'sound'],
  ] as const) {
    const input = path.join(baseDir, file);
    const unrelated = path.join(path.dirname(input), 'unrelated.ashfox');
    fs.writeFileSync(unrelated, 'invalid unrelated file');
    const check = JSON.parse((await compare('check', input, '--json')).stdout);
    assert.deepEqual(
      check.result.products.map((p: { kind: string }) => p.kind),
      [kind],
    );
    const build = run('build', input);
    assert.equal(build.ok, true);
    const id = check.result.products[0].entry.entryName;
    assert.equal(
      verifyCurrent(path.join(baseDir, 'dist', id, 'build')).bundleHash,
      build.result.bundleHash,
    );
    hashes.set(kind, build.result.bundleHash);
    fs.unlinkSync(unrelated);
  }

  // Import boundary, missing relative import (no host path leak), BOM rejection, CRLF parity, case-sensitivity & invalid ancestor.
  const pouch = path.join(baseDir, 'sprites/seed_pouch.ashfox');
  const orig = fs.readFileSync(pouch, 'utf8');
  const pointer = fs.readFileSync(path.join(baseDir, 'dist/seed_pouch/build/current.json'));
  fs.writeFileSync(
    pouch,
    orig.replace('sprite seed_pouch {', 'sprite seed_pouch { import "../../outside.ashfox" as o;'),
  );
  assert.equal(run('build', pouch).ok, false);
  assert.deepEqual(
    fs.readFileSync(path.join(baseDir, 'dist/seed_pouch/build/current.json')),
    pointer,
  );

  fs.writeFileSync(
    pouch,
    orig.replace(
      'sprite seed_pouch {',
      'sprite seed_pouch { import "./missing_blade.ashfox" as m;',
    ),
  );
  const missing = await compare('check', pouch, '--json');
  assert.equal(missing.status, 1);
  const diag = JSON.parse(missing.stdout).diagnostics[0];
  assert.equal(diag.code, 'source.import');
  assert.equal(diag.message.includes(temp), false);

  fs.writeFileSync(pouch, '\uFEFF' + orig);
  assert.equal(run('check', pouch).ok, false);
  fs.writeFileSync(pouch, orig.replace(/\n/g, '\r\n'));
  assert.equal(run('build', pouch).result.bundleHash, hashes.get('sprite'));
  fs.writeFileSync(pouch, orig);
  assert.equal(run('check', path.join(baseDir, 'module/quay/quay.ashfox')).ok, false);

  const gate = path.join(baseDir, 'structures/kiln_hall.ashfox');
  const gateSrc = fs.readFileSync(gate, 'utf8');
  fs.writeFileSync(gate, gateSrc.replace('../module/quay/quay', '../module/quay/Quay'));
  assert.equal(run('check', gate).ok, false);
  fs.writeFileSync(gate, gateSrc);
  assert.equal(run('check', gate).ok, true);

  fs.writeFileSync(path.join(temp, '.ashfoxworkspace'), '{}');
  assert.equal(run('check', pouch).ok, false);

  // Real CLI layered settings (workspace < ASHFOX_* env < --set), valid zeroes, decoded PNGs & cold/warm cache.
  const cfgDir = path.join(temp, 'settings-overrides');
  const mossSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/showcase/assets/sprites/moss_brick.ashfox'),
    'utf8',
  );
  const worldSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/showcase/assets/worlds/dawn_salt_flats.ashfox'),
    'utf8',
  );
  const boulderSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/showcase/assets/structures/nature/evaporite.ashfox'),
    'utf8',
  );
  writeFiles(cfgDir, {
    'assets/sprites/moss_brick.ashfox': mossSrc,
    'assets/sprites/seed_pouch.ashfox': orig,
    'assets/structures/nature/evaporite.ashfox': boulderSrc,
    'assets/worlds/dawn_salt_flats.ashfox': worldSrc,
  });
  const wsPath = path.join(cfgDir, '.ashfoxworkspace');
  const writeWs = (settings?: Record<string, unknown>) =>
    fs.writeFileSync(
      wsPath,
      JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'settings-overrides',
        ...(settings ? { settings } : {}),
        packages: [
          {
            name: 'sprites',
            root: 'assets/sprites',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              dependencies: [],
              entries: [
                { name: 'moss_brick', path: 'moss_brick.ashfox' },
                { name: 'seed_pouch', path: 'seed_pouch.ashfox' },
              ],
              modules: [],
            },
          },
          {
            name: 'structures',
            root: 'assets/structures',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              dependencies: [],
              entries: [{ name: 'natural_boulder', path: 'nature/evaporite.ashfox' }],
              modules: [],
            },
          },
          {
            name: 'worlds',
            root: 'assets/worlds',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              dependencies: [{ name: 'structures' }],
              entries: [{ name: 'dawn_salt_flats', path: 'dawn_salt_flats.ashfox' }],
              modules: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'build' },
        exports: [
          {
            name: 'moss_brick',
            entry: { packageName: 'sprites', entryName: 'moss_brick' },
            format: 'png',
            directory: 'dist/sprites/moss_brick',
          },
          {
            name: 'seed_pouch',
            entry: { packageName: 'sprites', entryName: 'seed_pouch' },
            format: 'png',
            directory: 'dist/sprites/seed_pouch',
          },
          {
            name: 'dawn_salt_flats',
            entry: { packageName: 'worlds', entryName: 'dawn_salt_flats' },
            format: 'glb',
            directory: 'dist/worlds/dawn_salt_flats',
          },
        ],
      }),
    );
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
    assert.ok(
      rel,
      `terrain_base.png missing from ${JSON.stringify(receipt.files.map((f) => f.path))}`,
    );
    const bytes = fs.readFileSync(path.join(bundlePath, rel));
    const decoded = decodePngBytesRgba(bytes);
    assert.ok(decoded);
    const colors = new Set<number>();
    for (let i = 0; i < decoded.rgba.length; i += 4) {
      colors.add((decoded.rgba[i]! << 16) | (decoded.rgba[i + 1]! << 8) | decoded.rgba[i + 2]!);
    }
    return { bytes, exactColors: colors.size };
  };

  writeWs();
  const coldDefault = cliBuild();
  assert.equal(coldDefault.status, 0, JSON.stringify(coldDefault.report));
  const warmDefault = cliBuild();
  assert.equal(warmDefault.status, 0);
  assert.equal(warmDefault.report.result.bundleHash, coldDefault.report.result.bundleHash);
  const defTerrain = readTerrainBase(coldDefault.report.result.bundlePath);
  assert.equal(
    Buffer.compare(defTerrain.bytes, readTerrainBase(warmDefault.report.result.bundlePath).bytes),
    0,
  );
  // Explicit default override remains byte-identical to no-override default.
  const explicitDefault = cliBuild(['--set', 'blocks.maxColors=6']);
  assert.equal(explicitDefault.status, 0);
  assert.equal(
    Buffer.compare(
      defTerrain.bytes,
      readTerrainBase(explicitDefault.report.result.bundlePath).bytes,
    ),
    0,
  );

  // Decoded terrain atlas changes under blocks.{maxColors,noiseStrength=0,groundContrastMax} + warm cache reuse.
  const coldMax2 = cliBuild(['--set', 'blocks.maxColors=2']);
  assert.equal(coldMax2.status, 0);
  const warmMax2 = cliBuild(['--set', 'blocks.maxColors=2']);
  assert.equal(warmMax2.status, 0);
  assert.equal(warmMax2.report.result.bundleHash, coldMax2.report.result.bundleHash);
  const max2Terrain = readTerrainBase(coldMax2.report.result.bundlePath);
  assert.notEqual(Buffer.compare(defTerrain.bytes, max2Terrain.bytes), 0);
  assert.ok(max2Terrain.exactColors < defTerrain.exactColors);

  const zeroNoise = cliBuild([], { ASHFOX_BLOCKS_NOISE_STRENGTH: '0' });
  assert.equal(zeroNoise.status, 0);
  assert.notEqual(
    Buffer.compare(defTerrain.bytes, readTerrainBase(zeroNoise.report.result.bundlePath).bytes),
    0,
  );
  const lowContrast = cliBuild(['--set', 'blocks.groundContrastMax=0.02']);
  assert.equal(lowContrast.status, 0);
  assert.notEqual(
    Buffer.compare(defTerrain.bytes, readTerrainBase(lowContrast.report.result.bundlePath).bytes),
    0,
  );

  // Layered audit precedence: workspace (fail) < env (pass) < --set valid zero (fail).
  writeWs({ audit: { maxGroundLuminanceSpread: 1.8 } });
  const wsFail = cliBuild();
  assert.equal(wsFail.status, 3);
  assert.match(JSON.stringify(wsFail.report), /tile_luminance_spread/);

  const envPass = cliBuild([], { ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5' });
  assert.equal(envPass.status, 0);

  const flagZeroFail = cliBuild(['--set', 'audit.maxConfettiRatio=0'], {
    ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5',
  });
  assert.equal(flagZeroFail.status, 3);
  assert.match(JSON.stringify(flagZeroFail.report), /tile_confetti_ratio/);

  const blockColorFail = cliBuild([], {
    ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5',
    ASHFOX_AUDIT_MAX_BLOCK_COLORS: '10',
  });
  assert.equal(blockColorFail.status, 3);
  assert.match(JSON.stringify(blockColorFail.report), /tile_block_colors/);

  const flagResetPass = cliBuild(['--set', 'audit.maxBlockColors=6'], {
    ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5',
    ASHFOX_AUDIT_MAX_BLOCK_COLORS: '10',
  });
  assert.equal(flagResetPass.status, 0);

  console.log(
    'standalone native model/sprite/sound: deterministic build, import boundary & policy precedence ok',
  );
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
