'use strict';
import {
  commandOutput,
  exportSpec,
  pkgSpec,
  REPO_ROOT,
  showcaseSource,
  writeWorkspace,
} from './support/observecheck';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BuildFailure, readSnapshot, type Snapshot } from '@ashfox/asset-build';
import type { Receipt } from '../../../../packages/asset-build/src/bundle/contract';
import { verifyBundle } from '../../../../packages/asset-build/src/node/verify';
import {
  DEFAULT_ASHFOX_SETTINGS,
  SETTINGS_DESCRIPTORS,
  SettingsInputError,
  resolveSettings,
} from '@ashfox/engine-core';
import { parseCliSettings, parseEnvSettings } from '../../src/settings/env';

const root = REPO_ROOT;
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-settings-cli-'));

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
  assert.equal(settings.world?.village?.prop_density, 2);
  assert.equal(settings.blocks?.tilePx, 128);
  assert.equal(settings.water?.clarity, 0.85);
};

const verifyWorkspaceOverlap = async (noisyTile: string, sprite: string): Promise<Snapshot> => {
  const workspace = path.join(temp, 'overlap');
  const names = ['noisy_tile', 'seed_pouch'];
  const config = writeWorkspace(workspace, {
    name: 'settings-overlap',
    packages: [pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: names })],
    exports: names.map((name) => exportSpec(name, 'sprites', name, 'png', `dist/${name}`)),
    settings: { audit: { maxTileNoiseRate: 0.55 }, water: { clarity: 0.4, waveHeight: 1.4 } },
    files: {
      'assets/sprites/noisy_tile.ashfox': fs.readFileSync(noisyTile, 'utf8'),
      'assets/sprites/seed_pouch.ashfox': fs.readFileSync(sprite, 'utf8'),
    },
  });
  const args = ['build', config, '--json'];
  const cache = path.join(workspace, '.ashfox-cache');
  const baseline = await commandOutput(args, {
    env: { ...process.env, ASHFOX_NO_CACHE: '0' },
  });
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  const expected = JSON.parse(baseline.stdout).result;
  const cacheFiles = fs.readdirSync(cache).sort();
  const binaryFiles = cacheFiles.filter((file) => file.endsWith('.bin'));
  assert.ok(binaryFiles.length >= 2);
  const cacheInodes = () => binaryFiles.map((file) => fs.statSync(path.join(cache, file)).ino);
  const initialInodes = cacheInodes();
  const flagsWin = await commandOutput([...args, '--set', 'audit.maxTileNoiseRate=0.55'], {
    env: {
      ...process.env,
      ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0',
      ASHFOX_NO_CACHE: '0',
    },
  });
  assert.equal(flagsWin.status, 0, flagsWin.stdout + flagsWin.stderr);
  assert.deepEqual(JSON.parse(flagsWin.stdout).result, expected);
  assert.deepEqual(fs.readdirSync(cache).sort(), cacheFiles);
  assert.deepEqual(cacheInodes(), initialInodes);
  const cold = await commandOutput([...args, '--no-cache'], {
    env: { ...process.env, ASHFOX_WATER_CLARITY: '0.4' },
  });
  assert.equal(cold.status, 0, cold.stdout + cold.stderr);
  assert.deepEqual(JSON.parse(cold.stdout).result, expected);
  const envWins = await commandOutput(args, {
    env: { ...process.env, ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0' },
  });
  assert.equal(envWins.status, 3, envWins.stdout + envWins.stderr);
  assert.equal(JSON.parse(envWins.stdout).diagnostics[0].code, 'quality.gate');
  return readSnapshot(config);
};

const verifyIntegration = async (): Promise<Snapshot> => {
  // 1. Env parsing covers all mapped prefixes and ignores unrelated ASHFOX_* variables.
  const parsedEnv = parseEnvSettings({
    ASHFOX_BLOCKS_TILE_PX: '64',
    ASHFOX_BLOCKS_MAX_COLORS: '8',
    ASHFOX_BLOCKS_NOISE_STRENGTH: '0.1',
    ASHFOX_BLOCKS_GROUND_CONTRAST_MAX: '0.2',
    ASHFOX_BLOCKS_NORMAL_STRENGTH: '0.5',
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
  assertSettingsFailure(
    () => parseCliSettings({}, ['world.village.prop_density=extreme']),
    /prop_density/,
  );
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
      ASHFOX_WORLD_VILLAGE_PROP_DENSITY: '1',
    },
    ['world.floraDensity=0', 'world.village.prop_density=2', 'world.village.prop_density=0'],
  );
  assert.deepEqual(worldCliMerged.world, {
    village: { prop_density: 0 },
    floraDensity: 0,
    aoStrength: 0.4,
  });

  // 5. CLI `check` & `build` integration tests.
  const project = path.join(temp, 'project');
  fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
  fs.copyFileSync(
    path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'),
    path.join(project, 'assets/sprites/seed_pouch.ashfox'),
  );
  const sprite = path.join(project, 'assets/sprites/seed_pouch.ashfox');

  const checkOk = await commandOutput(['check', sprite, '--json'], {
    env: {
      ...process.env,
      ASHFOX_BLOCKS_TILE_PX: '64',
      ASHFOX_TEST_SHARD: '1/2',
      ASHFOX_TEST_JOBS: '1',
    },
  });
  assert.equal(checkOk.status, 0, checkOk.stdout + checkOk.stderr);

  for (const verb of ['check', 'build']) {
    for (const invalid of [{ ASHFOX_BLOCKS_TILE_PX: '24' }, { ASHFOX_WATER_BOGUS: '1' }]) {
      const bad = await commandOutput([verb, sprite, '--json'], {
        env: { ...process.env, ...invalid },
      });
      assert.equal(bad.status, 2);
      assert.equal(JSON.parse(bad.stdout).diagnostics[0].code, 'cli.settings');
    }
  }

  const buildOk = await commandOutput(
    [
      'build',
      sprite,
      '--json',
      '--set',
      'water.waveHeight=1.4',
      '--set',
      'blocks.normalStrength=0.2',
      '--set',
      'world.village.prop_density=2',
    ],
    { env: { ...process.env, ASHFOX_BLOCKS_TILE_PX: '128' } },
  );
  assert.equal(buildOk.status, 0, buildOk.stdout + buildOk.stderr);
  assert.equal(JSON.parse(buildOk.stdout).ok, true);

  const buildBadSet = await commandOutput([
    'build',
    sprite,
    '--json',
    '--set',
    'blocks.maxColors=99',
  ]);
  assert.equal(buildBadSet.status, 2);
  assert.equal(JSON.parse(buildBadSet.stdout).diagnostics[0].code, 'cli.settings');

  const unreadable = path.join(temp, 'missing', '.ashfoxworkspace');
  const invalidEnvFirst = await commandOutput(
    ['build', unreadable, '--json', '--set', 'blocks.maxColors=99'],
    {
      env: {
        ...process.env,
        ASHFOX_BLOCKS_TILE_PX: '24',
      },
    },
  );
  assert.equal(invalidEnvFirst.status, 2);
  const [envDiagnostic] = JSON.parse(invalidEnvFirst.stdout).diagnostics;
  assert.equal(envDiagnostic.code, 'cli.settings');
  assert.match(envDiagnostic.message, /env.*\/blocks\/tilePx/);
  const invalidSetFirst = await commandOutput([
    'build',
    unreadable,
    '--json',
    '--set',
    'blocks.maxColors=99',
  ]);
  assert.equal(invalidSetFirst.status, 2);
  const [setDiagnostic] = JSON.parse(invalidSetFirst.stdout).diagnostics;
  assert.equal(setDiagnostic.code, 'cli.settings');
  assert.match(setDiagnostic.message, /--set.*\/blocks\/maxColors/);

  const branch = 'world.village=low';
  const leaf = 'world.village.prop_density=2';
  for (const [first, second, offendingKey] of [
    [branch, leaf, 'world.village'],
    [leaf, branch, 'world.village'],
    ['blocks.maxColors=99', 'blocks.maxColors=8', '/blocks/maxColors'],
  ] as const) {
    const result = await commandOutput([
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

  const buildMissingSet = await commandOutput(['build', sprite, '--json', '--set']);
  assert.equal(buildMissingSet.status, 2);
  assert.equal(JSON.parse(buildMissingSet.stdout).diagnostics[0].code, 'cli.arguments');

  // 7. Forwarded audit overrides take effect at sprite delivery gate.
  const noisyTile = path.join(project, 'assets/sprites/noisy_tile.ashfox');
  fs.writeFileSync(
    noisyTile,
    `ashfox 1
sprite noisy_tile {
  export resource stone : material { ramp { mode = auto; base = #727982; preset = stone; } }
  export resource mortar : material { ramp { mode = auto; base = #50565f; preset = stone; } }
  export resource bright_moss : material { ramp { mode = auto; base = #7ab855; preset = organic; } }
  profile = tile;
  canvas = (64px, 64px);
  fill blocks {
    material = stone;
    pattern brick { size = (32px, 16px); mortar = 2px; stagger = 16px; seed = 42; mortar_material = mortar; }
    grain clustered { amount = 1; seed = 19; }
  }
  pattern lichen {
    material = stone;
    pattern dither { mode = bayer; density = 0.16; to_material = bright_moss; }
    clip = canvas;
  }
}
`,
  );
  const noisyDefaultFail = await commandOutput(['build', noisyTile, '--json']);
  assert.notEqual(noisyDefaultFail.status, 0);
  const noisyAllowed = await commandOutput([
    'build',
    noisyTile,
    '--json',
    '--set',
    'audit.maxTileNoiseRate=0.55',
  ]);
  assert.equal(noisyAllowed.status, 0, noisyAllowed.stdout + noisyAllowed.stderr);

  return verifyWorkspaceOverlap(noisyTile, sprite);
};

const WORLD_PROBE_SOURCE = `ashfox 1
world probe {
  terrain {
    size = 64u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 23;
    erosion { hydraulic = 0.4; thermal = 0.25; }
    hydrology { rivers = 1; lakes = false; }
  }
  look { preset = golden_hour; sun_elevation = 18deg; sun_azimuth = 220deg; }
  region meadow { landform = basin; at = (-8, 6); radius = 32; elevation = 20; climate = temperate; blend = 8; }
}
`;

interface CliBuildResult {
  readonly requestKey: string;
  readonly bundleHash: string;
  readonly bundlePath: string;
  readonly receipt: Receipt;
}

const verifiedBuild = async (
  configPath: string,
  extraArgs: readonly string[] = [],
  extraEnv: Record<string, string | undefined> = {},
): Promise<CliBuildResult> => {
  const env: NodeJS.ProcessEnv = { ...process.env, ASHFOX_JOBS: '1' };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const child = await commandOutput(['build', configPath, '--json', ...extraArgs], { env });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const parsed = JSON.parse(child.stdout) as {
    readonly ok: boolean;
    readonly result: {
      readonly requestKey: string;
      readonly bundleHash: string;
      readonly bundlePath: string;
    };
  };
  assert.equal(parsed.ok, true);
  const verified = verifyBundle(parsed.result.bundlePath, parsed.result.bundleHash);
  assert.equal(verified.receipt.requestKey, parsed.result.requestKey);
  return { ...parsed.result, receipt: verified.receipt };
};

const writeProbeWorld = (dir: string): string =>
  writeWorkspace(dir, {
    name: 'request-key-probe',
    packages: [pkgSpec({ name: 'worlds', root: 'assets/worlds', entries: ['probe'] })],
    exports: [
      {
        name: 'probe',
        entry: { packageName: 'worlds', entryName: 'probe' },
        format: 'glb',
        directory: 'dist/probe',
      },
    ],
    files: { 'assets/worlds/probe.ashfox': WORLD_PROBE_SOURCE },
  });

const verifyRequestKeyAndCacheEquivalence = async (): Promise<void> => {
  const eqDir = path.join(temp, 'env-flag-equiv');
  const eqCfg = writeProbeWorld(eqDir);
  const cacheDir = path.join(eqDir, '.ashfox-cache');
  const coldEnv = await verifiedBuild(eqCfg, [], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const cacheAfterCold = fs.readdirSync(cacheDir).sort();
  assert.ok(cacheAfterCold.length > 0, 'cold build should populate disk cache');
  const warmFlag = await verifiedBuild(eqCfg, ['--set', 'world.aoStrength=0.25'], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: undefined,
  });
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), cacheAfterCold);
  const noCacheEnv = await verifiedBuild(eqCfg, ['--no-cache'], {
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const noCacheFlag = await verifiedBuild(eqCfg, ['--no-cache', '--set', 'world.aoStrength=0.25'], {
    ASHFOX_WORLD_AO_STRENGTH: undefined,
  });
  for (const v of [warmFlag, noCacheEnv, noCacheFlag]) {
    assert.equal(v.receipt.sourceHash, coldEnv.receipt.sourceHash);
    assert.equal(v.requestKey, coldEnv.requestKey);
    assert.equal(v.bundleHash, coldEnv.bundleHash);
  }

  const aoCfg = writeProbeWorld(path.join(temp, 'distinct-ao'));
  const aoZero = await verifiedBuild(aoCfg, ['--no-cache', '--set', 'world.aoStrength=0']);
  const aoFull = await verifiedBuild(aoCfg, ['--no-cache', '--set', 'world.aoStrength=1']);
  const aoDefault = await verifiedBuild(aoCfg, ['--no-cache']);
  assert.equal(aoZero.receipt.sourceHash, aoFull.receipt.sourceHash);
  assert.equal(aoZero.receipt.sourceHash, aoDefault.receipt.sourceHash);
  assert.notEqual(aoZero.requestKey, aoFull.requestKey);
  assert.notEqual(aoZero.requestKey, aoDefault.requestKey);
  assert.notEqual(aoFull.requestKey, aoDefault.requestKey);
  const chunkHashes = (b: CliBuildResult) =>
    new Map(
      b.receipt.files
        .filter((f) => f.path.endsWith('.glb'))
        .map((f) => [
          f.path,
          crypto
            .createHash('sha256')
            .update(fs.readFileSync(path.join(b.bundlePath, f.path)))
            .digest('hex'),
        ]),
    );
  const zeroChunks = chunkHashes(aoZero);
  const fullChunks = chunkHashes(aoFull);
  assert.ok(zeroChunks.size > 0 && zeroChunks.size === fullChunks.size);
  assert.ok([...zeroChunks.entries()].some(([p, h]) => fullChunks.get(p) !== h));

  const writeSpriteWs = (dir: string, settings?: Readonly<Record<string, unknown>>) =>
    writeWorkspace(dir, {
      name: 'request-key-sprite',
      packages: [pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] })],
      exports: [
        {
          name: 'seed_pouch',
          entry: { packageName: 'sprites', entryName: 'seed_pouch' },
          format: 'png',
          directory: 'dist/seed_pouch',
        },
      ],
      settings,
      files: { 'assets/sprites/seed_pouch.ashfox': showcaseSource('sprites/seed_pouch.ashfox') },
    });
  const defaultAo = String(DEFAULT_ASHFOX_SETTINGS.world.aoStrength);
  const defaultCfg = writeSpriteWs(path.join(temp, 'default-boundary'));
  const implicitDefault = await verifiedBuild(defaultCfg, ['--no-cache']);
  const flagDefault = await verifiedBuild(defaultCfg, [
    '--no-cache',
    '--set',
    `world.aoStrength=${defaultAo}`,
  ]);
  const envDefault = await verifiedBuild(defaultCfg, ['--no-cache'], {
    ASHFOX_WORLD_AO_STRENGTH: defaultAo,
  });
  assert.equal(flagDefault.requestKey, implicitDefault.requestKey);
  assert.equal(envDefault.requestKey, implicitDefault.requestKey);

  const wsCfg = writeSpriteWs(path.join(temp, 'ws-override'), { world: { aoStrength: 0.25 } });
  const wsBase = await verifiedBuild(wsCfg, ['--no-cache']);
  const wsRedundant = await verifiedBuild(wsCfg, ['--no-cache', '--set', 'world.aoStrength=0.25']);
  const wsReset = await verifiedBuild(wsCfg, [
    '--no-cache',
    '--set',
    `world.aoStrength=${defaultAo}`,
  ]);
  assert.equal(wsRedundant.requestKey, wsBase.requestKey);
  assert.equal(wsReset.receipt.sourceHash, wsBase.receipt.sourceHash);
  assert.notEqual(wsReset.requestKey, wsBase.requestKey);
};

const main = async (): Promise<void> => {
  try {
    verifyDocumentedSettings();
    await verifyIntegration();
    await verifyRequestKeyAndCacheEquivalence();
    console.log('CLI settings and requestKey integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

void main();
