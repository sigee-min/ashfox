import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { decodeStructureNbt } from '@ashfox/engine-core';
import { runCli, runJson } from './support/clispawn';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const STRUCTURE_BUILD_ENTRIES = new Set(['tavern', 'blacksmith', 'dungeon_gate']);
const STRUCTURE_BUILD_EXPORTS = new Set(['tavern', 'tavern_nbt', 'blacksmith', 'dungeon_gate']);

interface ShowcaseWorkspace {
  packages: {
    name: string;
    root: string;
    manifest: { entries: { name: string }[]; dependencies?: { name: string }[] };
  }[];
  exports: { name: string }[];
  packs: { name: string; assets: { source: string }[] }[];
}

const copyStructureBuildWorkspace = (destDir: string): string => {
  for (const rel of [
    'assets/structures/tavern.ashfox',
    'assets/structures/blacksmith.ashfox',
    'assets/structures/dungeon_gate.ashfox',
    'assets/models/wall_lantern.ashfox',
  ]) {
    const target = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'showcase', rel), target);
  }
  const showcaseWs = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'showcase/.ashfoxworkspace'), 'utf8'),
  ) as ShowcaseWorkspace;
  const trimmed = {
    ...showcaseWs,
    packages: showcaseWs.packages
      .filter((pkg) => pkg.name === 'structures' || pkg.name === 'models')
      .map((pkg) => ({
        ...pkg,
        manifest: {
          ...pkg.manifest,
          entries: pkg.manifest.entries.filter((entry) =>
            pkg.name === 'structures'
              ? STRUCTURE_BUILD_ENTRIES.has(entry.name)
              : entry.name === 'wall_lantern',
          ),
          dependencies: [],
        },
      })),
    exports: showcaseWs.exports.filter((exp) => STRUCTURE_BUILD_EXPORTS.has(exp.name)),
    packs: showcaseWs.packs
      .filter((pack) => pack.name === 'voxel_game')
      .map((pack) => ({
        ...pack,
        assets: pack.assets.filter((asset) => STRUCTURE_BUILD_EXPORTS.has(asset.source)),
      })),
  };
  const cfgPath = path.join(destDir, '.ashfoxworkspace');
  fs.writeFileSync(cfgPath, `${JSON.stringify(trimmed, null, 2)}\n`);
  return cfgPath;
};

const testWorkspaceDualAndGamePackBuild = (temp: string): void => {
  const wsDir = path.join(temp, 'structures');
  const cfgPath = copyStructureBuildWorkspace(wsDir);
  const built = runJson('build', cfgPath, '--json').result;
  const checkBundle = runCli('check', path.join(wsDir, 'dist/build'));
  assert.equal(checkBundle.status, 0, checkBundle.stdout + checkBundle.stderr);

  const catalog = JSON.parse(fs.readFileSync(built.catalogPath, 'utf8'));
  assert.ok(catalog.assets.filter((a: { kind: string }) => a.kind === 'structure').length >= 3);

  const nbtExp = built.exports.find((e: { id: string }) => e.id === 'tavern_nbt');
  const glbExp = built.exports.find((e: { id: string }) => e.id === 'tavern');
  const packExp = built.exports.find((e: { id: string }) => e.id === 'voxel_game');
  assert.ok(nbtExp && glbExp && packExp);

  const decoded = decodeStructureNbt(
    fs.readFileSync(path.join(nbtExp.directory, `${nbtExp.id}.nbt`)),
  );
  assert.equal(decoded.dataVersion, 3955);
  assert.deepEqual(decoded.size, [19, 22, 17]);
  assert.ok(decoded.palette.some((entry) => entry.Name === 'minecraft:jigsaw'));
  assert.ok(decoded.palette.some((entry) => entry.Name === 'minecraft:lantern'));

  const glbMagic = fs
    .readFileSync(path.join(glbExp.directory, `${glbExp.id}.glb`))
    .subarray(0, 4)
    .toString('utf8');
  assert.equal(glbMagic, 'glTF');
  const playableMeta = JSON.parse(
    fs.readFileSync(path.join(glbExp.directory, `${glbExp.id}.structure.json`), 'utf8'),
  );
  assert.ok(Array.isArray(playableMeta.colliders) && playableMeta.colliders.length > 0);
  assert.ok(Array.isArray(playableMeta.zones) && playableMeta.zones.length >= 2);
  assert.ok(Array.isArray(playableMeta.lights) && playableMeta.lights.length > 0);

  const packZip = unzipSync(fs.readFileSync(path.join(packExp.directory, 'voxel_game.zip')));
  const manifest = JSON.parse(String(Buffer.from(packZip['assets.json']!)));
  assert.ok(manifest.assets.filter((a: { kind: string }) => a.kind === 'structure').length >= 3);
  for (const entry of manifest.assets.filter((a: { kind: string }) => a.kind === 'structure')) {
    assert.equal(entry.kind, 'structure');
    assert.ok(packZip[entry.model], entry.model);
    assert.ok(packZip[entry.meta], entry.meta);
  }
};

// Split from structure.test.ts by case: the showcase workspace build, NBT, GLB and game pack.
const main = (): void => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-structbuild-cli-'));
  try {
    testWorkspaceDualAndGamePackBuild(temp);
    console.log('ashfox structure build CLI integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
