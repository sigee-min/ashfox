'use strict';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ASHFOX_SETTINGS } from '@ashfox/engine-core';
import { runCliBuild, writeWorldWorkspace } from './support/requestkey';
import type { CliBuildResult } from './support/requestkey';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const IRON_SWORD = path.join(REPO_ROOT, 'showcase/assets/sprites/iron_sword.ashfox');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-reqkey-'));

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
  verifyDefaultAndWorkspaceBoundaries();
  console.log('CLI build requestKey settings tests ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
