// Split from structure.test.ts by case, then by structure: the showcase structure build,
// NBT, GLB and game pack, in round-robin parts so each unit stays bounded at ASHFOX_JOBS=1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { decodeStructureNbt } from '@ashfox/engine-core';
import { runCli, runJson } from './clispawn';
import { materializeShowcaseSlice, roundRobinPart, showcasePackageEntries } from './showcaseslice';

const assertPackStructures = (zipPath: string, expected: number): void => {
  const packZip = unzipSync(fs.readFileSync(zipPath));
  const manifest = JSON.parse(String(Buffer.from(packZip['assets.json']!)));
  assert.equal(
    manifest.assets.filter((a: { kind: string }) => a.kind === 'structure').length,
    expected,
  );
  for (const entry of manifest.assets.filter((a: { kind: string }) => a.kind === 'structure')) {
    assert.equal(entry.kind, 'structure');
    assert.ok(packZip[entry.model], entry.model);
    assert.ok(packZip[entry.meta], entry.meta);
  }
};

/**
 * Builds round-robin part `index` of `total` of the showcase structures: their structure
 * exports (GLB + NBT) and their voxel_game pack assets, sliced from the showcase manifest.
 */
export const testStructureBuildPart = (index: number, total: number): void => {
  const structures = showcasePackageEntries('structures');
  assert.ok(structures.includes('structures/tavern'), 'tavern carries the NBT and GLB checks');
  const seeds = roundRobinPart(structures, index, total);
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-structbuild-cli-'));
  try {
    buildStructures(path.join(temp, 'structures'), seeds);
    console.log(`ashfox structure build ${index}/${total} CLI integration tests ok`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

const buildStructures = (wsDir: string, seeds: readonly string[]): void => {
  // Build only what this case asserts: the structure exports and the structure assets of the
  // voxel_game pack. The whole-showcase build belongs to the products oracle and the
  // showcase check to structure.test.ts and its split units.
  const cfgPath = materializeShowcaseSlice(wsDir, seeds);
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    exports: { name: string; entry: { packageName: string } }[];
    packs: { name: string; assets: { id: string }[] }[];
  };
  cfg.packs = cfg.packs
    .filter((p) => p.name === 'voxel_game')
    .map((p) => ({ ...p, assets: p.assets.filter((a) => a.id.startsWith('structure.')) }));
  cfg.exports = cfg.exports.filter((e) => e.entry.packageName === 'structures');
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
  const built = runJson('build', cfgPath, '--json').result;
  const checkBundle = runCli('check', path.join(wsDir, 'dist/build'));
  assert.equal(checkBundle.status, 0, checkBundle.stdout + checkBundle.stderr);

  const catalog = JSON.parse(fs.readFileSync(built.catalogPath, 'utf8'));
  // Seeds may import other structures, which the slice keeps as entries too.
  assert.ok(
    catalog.assets.filter((a: { kind: string }) => a.kind === 'structure').length >= seeds.length,
  );

  const packAssets = cfg.packs.flatMap((p) => p.assets).length;
  if (packAssets > 0) {
    const packExp = built.exports.find((e: { id: string }) => e.id === 'voxel_game');
    assert.ok(packExp);
    assertPackStructures(path.join(packExp.directory, 'voxel_game.zip'), packAssets);
  }
  if (!seeds.includes('structures/tavern')) return;
  const nbtExp = built.exports.find((e: { id: string }) => e.id === 'tavern_nbt');
  const glbExp = built.exports.find((e: { id: string }) => e.id === 'tavern');
  assert.ok(nbtExp && glbExp);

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
};
