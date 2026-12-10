'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mock } from 'node:test';
import { BuildFailure, readSnapshot, type Snapshot } from '@ashfox/asset-build';
import {
  DEFAULT_ASHFOX_SETTINGS,
  SETTINGS_DESCRIPTORS,
  SettingsInputError,
  resolveSettings,
} from '@ashfox/engine-core';
import { createDiskCache } from '../../../../packages/asset-build/src/node/diskCache';
import { runBuildCommand } from '../../src/commands/build';
import { parseCliSettings, parseEnvSettings } from '../../src/settings/env';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(__dirname, '../../dist/ashfox.cjs');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-settings-cli-'));

const runCli = (args: readonly string[], extraEnv: Record<string, string> = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ...extraEnv },
  });

const assertSettingsFailure = (fn: () => unknown, pattern: RegExp): void => {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof BuildFailure &&
      error.code === 'cli.settings' &&
      error.exitCode === 2 &&
      pattern.test(error.message),
  );
};

const verifyDocumentedSettings = (): void => {
  const expected = SETTINGS_DESCRIPTORS.map(({ envVar, path, validate }) => {
    // The closed validator reports its canonical accepted domain on invalid input.
    try {
      validate(null, 'docs', path);
    } catch (error) {
      assert.ok(error instanceof SettingsInputError);
      return [envVar, path, error.expected];
    }
    assert.fail(`${path} must reject null`);
  }).sort();
  const guides = ['docs/guides/cli.md', 'docs/translations/ko/guides/cli.md'];
  const documents = guides.map((guide) => fs.readFileSync(path.join(root, guide), 'utf8'));
  for (const [index, markdown] of documents.entries()) {
    const documented = [
      ...markdown.matchAll(/^\| `(ASHFOX_[A-Z0-9_]+)` \| `([^`]+)` \| `([^`]+)` \|$/gm),
    ].map(([, envVar, key, values]) => [envVar, key, values!.replaceAll('\\|', '|')]);
    assert.deepEqual(documented.sort(), expected, `${guides[index]}: settings registry parity`);
  }

  const [english, korean] = documents;
  const blocks = english!.match(/^```[^\n]*\n[\s\S]*?^```$/gm) ?? [];
  const index = blocks.findIndex((block) => block.includes('ashfox build .ashfoxworkspace --set'));
  assert.ok(index >= 0, 'missing settings build example');
  assert.ok(korean!.includes(`{{source-code:${index}}}`), 'missing shared Korean settings example');
  const example = blocks[index]!.match(
    /^ASHFOX_WATER_CLARITY=(\S+) npx --no-install ashfox build \.ashfoxworkspace (.+)$/m,
  );
  assert.ok(example);
  const entries = [...example[2]!.matchAll(/--set (\S+)/g)].map(([, entry]) => entry!);
  const settings = parseCliSettings({ ASHFOX_WATER_CLARITY: example[1] }, entries);
  assert.equal(settings.world?.village?.dressing, 'high');
  assert.equal(settings.blocks?.tilePx, 128);
  assert.equal(settings.water?.clarity, 0.85);
};

const verifySinglePass = async (snapshot: Snapshot): Promise<void> => {
  const assetBuild = require('@ashfox/asset-build') as typeof import('@ashfox/asset-build');
  const engineCore = require('@ashfox/engine-core') as typeof import('@ashfox/engine-core');
  const validation = mock.fn(engineCore.validateSettingsLayer);
  const reads = mock.fn(() => {
    assert.deepEqual(
      validation.mock.calls.map((call) => call.arguments[1]),
      ['env', '--set'],
    );
    return snapshot;
  });
  const stop = new Error('stop at compile boundary');
  const compile = mock.fn(async (...args: Parameters<typeof assetBuild.compileNodeBundle>) => {
    assert.equal(args[0], snapshot);
    assert.deepEqual(args[3]?.settings, {
      audit: { maxTileNoiseRate: 0.55 },
      water: { clarity: 0.4 },
    });
    assert.deepEqual(
      validation.mock.calls.map((call) => call.arguments[1]),
      ['env', '--set'],
    );
    throw stop;
  });
  const spies = [
    mock.getter(engineCore, 'validateSettingsLayer', () => validation),
    mock.getter(assetBuild, 'readSnapshot', () => reads),
    mock.getter(assetBuild, 'compileNodeBundle', () => compile),
    mock.getter(
      assetBuild,
      'withOutputLocks',
      () =>
        async <T>(_snapshot: Snapshot, action: () => Promise<T>): Promise<T> =>
          action(),
    ),
  ];
  const oldClarity = process.env.ASHFOX_WATER_CLARITY;
  process.env.ASHFOX_WATER_CLARITY = '0.4';
  try {
    await assert.rejects(
      runBuildCommand(
        ['build', snapshot.input, '--set', 'audit.maxTileNoiseRate=0.55'],
        cli,
        new AbortController().signal,
      ),
      (error) => error === stop,
    );
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(compile.mock.callCount(), 1);
  } finally {
    if (oldClarity === undefined) delete process.env.ASHFOX_WATER_CLARITY;
    else process.env.ASHFOX_WATER_CLARITY = oldClarity;
    for (const spy of spies) spy.mock.restore();
  }
};

const verifyWorkspaceOverlap = (noisyTile: string, sprite: string): Snapshot => {
  const workspace = path.join(temp, 'overlap');
  const assets = path.join(workspace, 'assets/sprites');
  fs.mkdirSync(assets, { recursive: true });
  fs.copyFileSync(noisyTile, path.join(assets, 'noisy_tile.ashfox'));
  fs.copyFileSync(sprite, path.join(assets, 'iron_sword.ashfox'));
  const config = path.join(workspace, '.ashfoxworkspace');
  const names = ['noisy_tile', 'iron_sword'];
  fs.writeFileSync(
    config,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'settings-overlap',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: names.map((name) => ({ name, path: `${name}.ashfox` })),
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: names.map((name) => ({
        name,
        entry: { packageName: 'sprites', entryName: name },
        format: 'png',
        directory: `dist/${name}`,
      })),
      settings: { audit: { maxTileNoiseRate: 0.55 }, water: { clarity: 0.4, waveHeight: 1.4 } },
    }),
  );
  const args = ['build', config, '--json'];
  const cache = path.join(workspace, '.ashfox-cache');
  const baseline = runCli(args, { ASHFOX_NO_CACHE: '0' });
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  const expected = JSON.parse(baseline.stdout).result;
  const cacheFiles = fs.readdirSync(cache).sort();
  const binaryFiles = cacheFiles.filter((file) => file.endsWith('.bin'));
  assert.ok(binaryFiles.length >= 2);
  const cacheInodes = () => binaryFiles.map((file) => fs.statSync(path.join(cache, file)).ino);
  const initialInodes = cacheInodes();
  const flagsWin = runCli([...args, '--set', 'audit.maxTileNoiseRate=0.55'], {
    ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0',
    ASHFOX_NO_CACHE: '0',
  });
  assert.equal(flagsWin.status, 0, flagsWin.stdout + flagsWin.stderr);
  assert.deepEqual(JSON.parse(flagsWin.stdout).result, expected);
  assert.deepEqual(fs.readdirSync(cache).sort(), cacheFiles);
  assert.deepEqual(cacheInodes(), initialInodes);
  const cold = runCli([...args, '--no-cache'], { ASHFOX_WATER_CLARITY: '0.4' });
  assert.equal(cold.status, 0, cold.stdout + cold.stderr);
  assert.deepEqual(JSON.parse(cold.stdout).result, expected);
  const envWins = runCli(args, { ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0' });
  assert.equal(envWins.status, 3, envWins.stdout + envWins.stderr);
  assert.equal(JSON.parse(envWins.stdout).diagnostics[0].code, 'quality.gate');
  return readSnapshot(config);
};

const verifyIntegration = (): Snapshot => {
  // 1. Env parsing covers all mapped prefixes and ignores unrelated ASHFOX_* variables.
  const parsedEnv = parseEnvSettings({
    ASHFOX_BLOCKS_TILE_PX: '64',
    ASHFOX_BLOCKS_MAX_COLORS: '8',
    ASHFOX_BLOCKS_NOISE_STRENGTH: '0.1',
    ASHFOX_BLOCKS_GROUND_CONTRAST_MAX: '0.2',
    ASHFOX_BLOCKS_NORMAL_STRENGTH: '0.5',
    ASHFOX_BLOCKS_SEAM_NORMAL_STRENGTH: '0.8',
    ASHFOX_WATER_FLOW_SPEED: '1.5',
    ASHFOX_WATER_CLARITY: '0.4',
    ASHFOX_WATER_WAVE_HEIGHT: '1.6',
    ASHFOX_WATER_REFRACTION: '0.8',
    ASHFOX_WATER_FOAM_STRENGTH: '0.9',
    ASHFOX_WATER_CAUSTICS_STRENGTH: '0.2',
    ASHFOX_WATER_GOD_RAY_STRENGTH: '0.7',
    ASHFOX_WATER_UNDERWATER_CLARITY: '0.6',
    ASHFOX_AUDIT_MAX_BLOCK_COLORS: '10',
    ASHFOX_AUDIT_MAX_CONFETTI_RATIO: '0.08',
    ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.0',
    ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0.25',
    ASHFOX_TEST_SHARD: '1/4',
    ASHFOX_STD_LIBRARY: '/tmp/std',
    ASHFOX_DOCS: '/tmp/docs',
    ASHFOX_TEST_JOBS: '2',
    ASHFOX_UNSET: undefined,
  });
  assert.deepEqual(parsedEnv, {
    blocks: {
      tilePx: 64,
      maxColors: 8,
      noiseStrength: 0.1,
      groundContrastMax: 0.2,
      normalStrength: 0.5,
      seamNormalStrength: 0.8,
    },
    water: {
      flowSpeed: 1.5,
      clarity: 0.4,
      waveHeight: 1.6,
      refraction: 0.8,
      foamStrength: 0.9,
      causticsStrength: 0.2,
      godRayStrength: 0.7,
      underwaterClarity: 0.6,
    },
    audit: {
      maxBlockColors: 10,
      maxConfettiRatio: 0.08,
      maxGroundLuminanceSpread: 2.0,
      maxTileNoiseRate: 0.25,
    },
  });

  // 2. Unknown prefixed env vars and invalid values fail fast with exit 2.
  for (const tilePx of [16, 32, 64, 128]) {
    assert.equal(
      parseEnvSettings({ ASHFOX_BLOCKS_TILE_PX: String(tilePx) }).blocks?.tilePx,
      tilePx,
    );
    assert.equal(parseCliSettings({}, [`blocks.tilePx=${tilePx}`]).blocks?.tilePx, tilePx);
  }
  assertSettingsFailure(() => parseEnvSettings({ ASHFOX_BLOCKS_TILE_PX: '24' }), /tilePx/);
  assertSettingsFailure(() => parseCliSettings({}, ['blocks.tilePx=129']), /tilePx/);
  assertSettingsFailure(() => parseEnvSettings({ ASHFOX_WORLD_BOGUS: '1' }), /ASHFOX_WORLD_BOGUS/);
  assertSettingsFailure(() => parseCliSettings({}, ['world.village.dressing=extreme']), /dressing/);
  assertSettingsFailure(
    () => parseEnvSettings({ ASHFOX_WATER_STYLE: 'voxel_block' }),
    /ASHFOX_WATER_STYLE/,
  );
  assertSettingsFailure(() => parseEnvSettings({ ASHFOX_WATER_BOGUS: '1' }), /ASHFOX_WATER_BOGUS/);
  assertSettingsFailure(
    () => parseEnvSettings({ ASHFOX_BLOCKS_BOGUS: '1' }),
    /ASHFOX_BLOCKS_BOGUS/,
  );
  assertSettingsFailure(() => parseEnvSettings({ ASHFOX_AUDIT_BOGUS: '1' }), /ASHFOX_AUDIT_BOGUS/);

  // 3. --set parsing & fail-fast validation.
  const parsedSet = parseCliSettings({}, [
    'water.waveHeight=1.4',
    'blocks.normalStrength=0.2',
    'audit.maxBlockColors=12',
  ]);
  assert.deepEqual(parsedSet, {
    water: { waveHeight: 1.4 },
    blocks: { normalStrength: 0.2 },
    audit: { maxBlockColors: 12 },
  });
  assertSettingsFailure(() => parseCliSettings({}, ['blocks.maxColors=99']), /maxColors/);
  assertSettingsFailure(() => parseCliSettings({}, ['badformat']), /section\.key=value/);
  assertSettingsFailure(() => parseCliSettings({}, ['foo=bar']), /section\.key/);
  assertSettingsFailure(() => parseCliSettings({}, ['a.b.c=1']), /section\.key/);

  // 4. Precedence: --set > ASHFOX_* env > workspace settings > defaults.
  const merged = parseCliSettings(
    { ASHFOX_BLOCKS_TILE_PX: '64', ASHFOX_WATER_WAVE_HEIGHT: '1.8' },
    ['blocks.tilePx=16', 'blocks.normalStrength=0.7'],
  );
  assert.deepEqual(merged, {
    blocks: { tilePx: 16, normalStrength: 0.7 },
    water: { waveHeight: 1.8 },
  });
  const effective = resolveSettings(
    { blocks: { tilePx: 32, maxColors: 12 }, water: { clarity: 0.5 } },
    merged,
  );
  assert.equal(effective.blocks.tilePx, 16);
  assert.equal(effective.blocks.maxColors, 12);
  assert.equal(effective.blocks.normalStrength, 0.7);
  assert.equal(effective.water.waveHeight, 1.8);
  assert.equal(effective.water.clarity, 0.5);
  assert.equal(effective.audit.maxBlockColors, DEFAULT_ASHFOX_SETTINGS.audit.maxBlockColors);

  const worldCliMerged = parseCliSettings(
    {
      ASHFOX_WORLD_FLORA_DENSITY: '1.5',
      ASHFOX_WORLD_AO_STRENGTH: '0.4',
      ASHFOX_WORLD_VILLAGE_DRESSING: 'medium',
    },
    ['world.floraDensity=0', 'world.village.dressing=high', 'world.village.dressing=low'],
  );
  assert.deepEqual(worldCliMerged.world, {
    village: { dressing: 'low' },
    floraDensity: 0,
    aoStrength: 0.4,
  });

  // 5. Disk cache fingerprint stays invariant when empty and changes when settings are set.
  const cacheDir = path.join(temp, 'cache');
  const fpDefault = createDiskCache(temp, 'tc', { cacheDir }).fingerprint;
  const fpEmpty = createDiskCache(temp, 'tc', { cacheDir, settings: {} }).fingerprint;
  const fpWave = createDiskCache(temp, 'tc', {
    cacheDir,
    settings: { water: { waveHeight: 1.4 } },
  }).fingerprint;
  const fpFlora = createDiskCache(temp, 'tc', {
    cacheDir,
    settings: { world: { floraDensity: 0 } },
  }).fingerprint;
  const fpAo = createDiskCache(temp, 'tc', {
    cacheDir,
    settings: { world: { aoStrength: 0 } },
  }).fingerprint;
  assert.equal(fpDefault, fpEmpty);
  assert.notEqual(fpDefault, fpWave);
  assert.notEqual(fpDefault, fpFlora);
  assert.notEqual(fpDefault, fpAo);
  assert.notEqual(fpFlora, fpAo);

  // 6. CLI `check` & `build` integration tests against compiled dist/ashfox.cjs.
  const project = path.join(temp, 'project');
  fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
  fs.copyFileSync(
    path.join(root, 'showcase/assets/sprites/iron_sword.ashfox'),
    path.join(project, 'assets/sprites/iron_sword.ashfox'),
  );
  const sprite = path.join(project, 'assets/sprites/iron_sword.ashfox');

  const checkOk = runCli(['check', sprite, '--json'], {
    ASHFOX_BLOCKS_TILE_PX: '64',
    ASHFOX_TEST_SHARD: '1/2',
    ASHFOX_TEST_JOBS: '1',
  });
  assert.equal(checkOk.status, 0, checkOk.stdout + checkOk.stderr);

  const checkBadVal = runCli(['check', sprite, '--json'], { ASHFOX_BLOCKS_TILE_PX: '24' });
  assert.equal(checkBadVal.status, 2);
  assert.equal(JSON.parse(checkBadVal.stdout).diagnostics[0].code, 'cli.settings');

  const checkBadKey = runCli(['check', sprite, '--json'], { ASHFOX_WATER_BOGUS: '1' });
  assert.equal(checkBadKey.status, 2);
  assert.equal(JSON.parse(checkBadKey.stdout).diagnostics[0].code, 'cli.settings');

  const buildOk = runCli(
    [
      'build',
      sprite,
      '--json',
      '--set',
      'water.waveHeight=1.4',
      '--set',
      'blocks.normalStrength=0.2',
      '--set',
      'world.village.dressing=high',
    ],
    { ASHFOX_BLOCKS_TILE_PX: '128' },
  );
  assert.equal(buildOk.status, 0, buildOk.stdout + buildOk.stderr);
  assert.equal(JSON.parse(buildOk.stdout).ok, true);

  const buildBadEnv = runCli(['build', sprite, '--json'], { ASHFOX_BLOCKS_TILE_PX: '24' });
  assert.equal(buildBadEnv.status, 2);
  assert.equal(JSON.parse(buildBadEnv.stdout).diagnostics[0].code, 'cli.settings');

  const buildBadEnvKey = runCli(['build', sprite, '--json'], { ASHFOX_WATER_BOGUS: '1' });
  assert.equal(buildBadEnvKey.status, 2);
  assert.equal(JSON.parse(buildBadEnvKey.stdout).diagnostics[0].code, 'cli.settings');

  const buildBadSet = runCli(['build', sprite, '--json', '--set', 'blocks.maxColors=99']);
  assert.equal(buildBadSet.status, 2);
  assert.equal(JSON.parse(buildBadSet.stdout).diagnostics[0].code, 'cli.settings');

  const unreadable = path.join(temp, 'missing', '.ashfoxworkspace');
  const invalidEnvFirst = runCli(['build', unreadable, '--json', '--set', 'blocks.maxColors=99'], {
    ASHFOX_BLOCKS_TILE_PX: '24',
  });
  assert.equal(invalidEnvFirst.status, 2);
  const [envDiagnostic] = JSON.parse(invalidEnvFirst.stdout).diagnostics;
  assert.equal(envDiagnostic.code, 'cli.settings');
  assert.match(envDiagnostic.message, /env.*\/blocks\/tilePx/);
  const invalidSetFirst = runCli(['build', unreadable, '--json', '--set', 'blocks.maxColors=99']);
  assert.equal(invalidSetFirst.status, 2);
  const [setDiagnostic] = JSON.parse(invalidSetFirst.stdout).diagnostics;
  assert.equal(setDiagnostic.code, 'cli.settings');
  assert.match(setDiagnostic.message, /--set.*\/blocks\/maxColors/);

  const branch = 'world.village=low';
  const leaf = 'world.village.dressing=high';
  for (const [first, second, offendingKey] of [
    [branch, leaf, 'world.village'],
    [leaf, branch, 'world.village'],
    ['blocks.maxColors=99', 'blocks.maxColors=8', '/blocks/maxColors'],
  ] as const) {
    const result = runCli([
      'build',
      path.join(temp, 'missing.ashfox'),
      '--json',
      '--set',
      first,
      '--set',
      second,
    ]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    const [diagnostic] = JSON.parse(result.stdout).diagnostics;
    assert.equal(diagnostic.code, 'cli.settings');
    assert.ok(diagnostic.message.includes(offendingKey), diagnostic.message);
  }

  const buildMissingSet = runCli(['build', sprite, '--json', '--set']);
  assert.equal(buildMissingSet.status, 2);
  assert.equal(JSON.parse(buildMissingSet.stdout).diagnostics[0].code, 'cli.arguments');

  // 7. Forwarded audit overrides take effect at sprite delivery gate.
  const noisyTile = path.join(project, 'assets/sprites/noisy_tile.ashfox');
  fs.writeFileSync(
    noisyTile,
    `ashfox 1
sprite noisy_tile {
  export material stone { ramp { mode = auto; base = #727982; preset = stone; } }
  export material mortar { ramp { mode = auto; base = #50565f; preset = stone; } }
  export material bright_moss { ramp { mode = auto; base = #7ab855; preset = organic; } }
  profile = tile;
  canvas = (64px, 64px);
  fill blocks {
    material = stone;
    pattern brick { width = 32px; height = 16px; mortar = 2px; stagger = 16px; seed = 42; mortar_material = mortar; }
    grain clustered { amount = 1; seed = 19; }
  }
  pattern lichen {
    material = stone;
    pattern dither { mode = bayer; density = 0.16; seed = 88; to_material = bright_moss; }
    clip = canvas;
  }
}
`,
  );
  const noisyDefaultFail = runCli(['build', noisyTile, '--json']);
  assert.notEqual(noisyDefaultFail.status, 0);
  const noisyAllowed = runCli([
    'build',
    noisyTile,
    '--json',
    '--set',
    'audit.maxTileNoiseRate=0.55',
  ]);
  assert.equal(noisyAllowed.status, 0, noisyAllowed.stdout + noisyAllowed.stderr);

  return verifyWorkspaceOverlap(noisyTile, sprite);
};

const main = async (): Promise<void> => {
  try {
    verifyDocumentedSettings();
    await verifySinglePass(verifyIntegration());
    console.log('CLI settings integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

void main();
