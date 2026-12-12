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
 * exports (GLB + NBT) and their coastal_gallery pack assets, sliced from the showcase manifest.
 */
export const testStructureBuildPart = (index: number, total: number): void => {
  const structures = showcasePackageEntries('structures');
  assert.ok(structures.length >= total);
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
  // coastal_gallery pack. The whole-showcase build belongs to the products oracle and the
  // showcase check to structure.test.ts and its split units.
  const cfgPath = materializeShowcaseSlice(wsDir, seeds);
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    exports: { name: string; entry: { packageName: string }; format: string; directory: string }[];
    packs: { name: string; assets: { id: string }[] }[];
  };
  cfg.packs = cfg.packs
    .filter((p) => p.name === 'coastal_gallery')
    .map((p) => ({ ...p, assets: p.assets.filter((a) => a.id.startsWith('structures.')) }));
  cfg.exports = cfg.exports.filter((e) => e.entry.packageName === 'structures');
  // Exercise the alternative NBT output only in the temporary slice.
  const structures = [...cfg.exports];
  cfg.exports.push(
    ...structures.map((e) => ({
      ...e,
      name: e.name + '_nbt',
      directory: e.directory + '_nbt',
      format: 'java_structure',
    })),
  );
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
  assert.equal(packAssets, seeds.length);
  const packExp = built.exports.find((e: { id: string }) => e.id === 'coastal_gallery');
  assert.ok(packExp);
  assertPackStructures(path.join(packExp.directory, 'coastal_gallery.zip'), packAssets);
  for (const { name } of structures) {
    const nbtExp = built.exports.find((e: { id: string }) => e.id === name + '_nbt');
    const glbExp = built.exports.find((e: { id: string }) => e.id === name);
    assert.ok(nbtExp && glbExp);
    assertStructureOutputs(nbtExp, glbExp);
  }
};

interface Output {
  id: string;
  directory: string;
}
const assertStructureOutputs = (nbtExp: Output, glbExp: Output): void => {
  const decoded = decodeStructureNbt(
    fs.readFileSync(path.join(nbtExp.directory, `${nbtExp.id}.nbt`)),
  );
  assert.equal(decoded.dataVersion, 3955);
  assert.ok(decoded.size.every((n) => n > 0));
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
  assert.ok(Array.isArray(playableMeta.zones));
  assert.deepEqual(
    playableMeta.zones.map((zone: { id: string }) => zone.id),
    glbExp.id === 'cliff_archive' ? ['gallery', 'scriptorium'] : ['gallery'],
  );
  assert.ok(Array.isArray(playableMeta.lights) && playableMeta.lights.length > 0);
};
