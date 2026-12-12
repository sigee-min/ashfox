'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ASHFOX_SETTINGS } from '@ashfox/engine-core';
import type { Receipt } from '../../../../packages/asset-build/src/bundle/contract';
import { verifyBundle } from '../../../../packages/asset-build/src/node/verify';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(__dirname, '../../dist/ashfox.cjs');
const IRON_SWORD = path.join(REPO_ROOT, 'showcase/assets/sprites/iron_sword.ashfox');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-reqkey-'));

const WORLD_SOURCE = `ashfox 1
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

const writeWorldWorkspace = (dir: string, settings?: Readonly<Record<string, unknown>>): string => {
  const worldDir = path.join(dir, 'assets/worlds');
  fs.mkdirSync(worldDir, { recursive: true });
  fs.writeFileSync(path.join(worldDir, 'probe.ashfox'), WORLD_SOURCE);
  const configPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'request-key-probe',
      packages: [
        {
          name: 'worlds',
          root: 'assets/worlds',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'probe', path: 'probe.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'probe',
          entry: { packageName: 'worlds', entryName: 'probe' },
          format: 'glb',
          directory: 'dist/probe',
        },
      ],
      ...(settings ? { settings } : {}),
    }),
  );
  return configPath;
};

const runCliBuild = (
  configPath: string,
  extraArgs: readonly string[] = [],
  extraEnv: Record<string, string | undefined> = {},
): CliBuildResult => {
  const env: NodeJS.ProcessEnv = { ...process.env, ASHFOX_JOBS: '1' };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const child = spawnSync(process.execPath, [CLI, 'build', configPath, '--json', ...extraArgs], {
    encoding: 'utf8',
    timeout: 120000,
    env,
  });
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

const chunkHashesOf = (build: CliBuildResult): ReadonlyMap<string, string> => {
  const chunks = build.receipt.files.filter((file) => file.path.endsWith('.glb'));
  assert.ok(chunks.length > 0, 'expected at least one exported chunk GLB');
  const map = new Map<string, string>();
  for (const file of chunks) {
    const bytes = fs.readFileSync(path.join(build.bundlePath, file.path));
    map.set(file.path, crypto.createHash('sha256').update(bytes).digest('hex'));
  }
  return map;
};

const verifyDistinctAoSettings = (): void => {
  const configPath = writeWorldWorkspace(path.join(temp, 'distinct-ao'));
  const aoZero = runCliBuild(configPath, ['--no-cache', '--set', 'world.aoStrength=0']);
  const aoFull = runCliBuild(configPath, ['--no-cache', '--set', 'world.aoStrength=1']);
  const aoDefault = runCliBuild(configPath, ['--no-cache']);

  assert.equal(aoZero.receipt.sourceHash, aoFull.receipt.sourceHash);
  assert.equal(aoZero.receipt.sourceHash, aoDefault.receipt.sourceHash);
  assert.notEqual(aoZero.requestKey, aoFull.requestKey);
  assert.notEqual(aoZero.requestKey, aoDefault.requestKey);
  assert.notEqual(aoFull.requestKey, aoDefault.requestKey);

  const zeroChunks = chunkHashesOf(aoZero);
  const fullChunks = chunkHashesOf(aoFull);
  assert.equal(zeroChunks.size, fullChunks.size);
  const differingChunks = [...zeroChunks.entries()].filter(
    ([chunkPath, hash]) => fullChunks.get(chunkPath) !== hash,
  );
  assert.ok(differingChunks.length > 0, 'distinct AO settings must emit distinct chunk bytes');
};

const verifyEnvAndFlagEquivalence = (): void => {
  const workspaceDir = path.join(temp, 'env-flag-equiv');
  const configPath = writeWorldWorkspace(workspaceDir);
  const cacheDir = path.join(workspaceDir, '.ashfox-cache');

  const coldEnv = runCliBuild(configPath, [], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const cacheEntriesAfterCold = fs.readdirSync(cacheDir).sort();
  assert.ok(cacheEntriesAfterCold.length > 0, 'cold build should populate disk cache');

  const warmFlag = runCliBuild(configPath, ['--set', 'world.aoStrength=0.25'], {
    ASHFOX_NO_CACHE: '0',
    ASHFOX_WORLD_AO_STRENGTH: undefined,
  });
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), cacheEntriesAfterCold);

  const noCacheEnv = runCliBuild(configPath, ['--no-cache'], {
    ASHFOX_WORLD_AO_STRENGTH: '0.25',
  });
  const noCacheFlag = runCliBuild(configPath, ['--no-cache', '--set', 'world.aoStrength=0.25'], {
    ASHFOX_WORLD_AO_STRENGTH: undefined,
  });

  for (const variant of [warmFlag, noCacheEnv, noCacheFlag]) {
    assert.equal(variant.receipt.sourceHash, coldEnv.receipt.sourceHash);
    assert.equal(variant.requestKey, coldEnv.requestKey);
    assert.equal(variant.bundleHash, coldEnv.bundleHash);
  }
};

const writeSpriteWorkspace = (
  dir: string,
  settings?: Readonly<Record<string, unknown>>,
): string => {
  const spriteDir = path.join(dir, 'assets/sprites');
  fs.mkdirSync(spriteDir, { recursive: true });
  fs.copyFileSync(IRON_SWORD, path.join(spriteDir, 'iron_sword.ashfox'));
  const configPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'request-key-sprite',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'iron_sword', path: 'iron_sword.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'iron_sword',
          entry: { packageName: 'sprites', entryName: 'iron_sword' },
          format: 'png',
          directory: 'dist/iron_sword',
        },
      ],
      ...(settings ? { settings } : {}),
    }),
  );
  return configPath;
};

const verifyDefaultAndWorkspaceBoundaries = (): void => {
  const defaultAo = String(DEFAULT_ASHFOX_SETTINGS.world.aoStrength);
  const defaultConfig = writeSpriteWorkspace(path.join(temp, 'default-boundary'));
  const implicitDefault = runCliBuild(defaultConfig, ['--no-cache']);
  const flagDefault = runCliBuild(defaultConfig, [
    '--no-cache',
    '--set',
    `world.aoStrength=${defaultAo}`,
  ]);
  const envDefault = runCliBuild(defaultConfig, ['--no-cache'], {
    ASHFOX_WORLD_AO_STRENGTH: defaultAo,
  });
  assert.equal(flagDefault.requestKey, implicitDefault.requestKey);
  assert.equal(envDefault.requestKey, implicitDefault.requestKey);

  const wsConfig = writeSpriteWorkspace(path.join(temp, 'ws-override'), {
    world: { aoStrength: 0.25 },
  });
  const wsBaseline = runCliBuild(wsConfig, ['--no-cache']);
  const wsRedundant = runCliBuild(wsConfig, ['--no-cache', '--set', 'world.aoStrength=0.25']);
  const wsResetToDefault = runCliBuild(wsConfig, [
    '--no-cache',
    '--set',
    `world.aoStrength=${defaultAo}`,
  ]);
  assert.equal(wsRedundant.requestKey, wsBaseline.requestKey);
  assert.equal(wsResetToDefault.receipt.sourceHash, wsBaseline.receipt.sourceHash);
  assert.notEqual(wsResetToDefault.requestKey, wsBaseline.requestKey);
};

try {
  verifyDistinctAoSettings();
  verifyEnvAndFlagEquivalence();
  verifyDefaultAndWorkspaceBoundaries();
  console.log('CLI build requestKey settings tests ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
