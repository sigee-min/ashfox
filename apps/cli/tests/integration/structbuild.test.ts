import { commandOutput, REPO_ROOT, runJson, withTempDir } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { decodeStructureNbt } from '@ashfox/engine-core';
import { inlineBoxSource } from './support/studiocapture';
import {
  assertSlicesPartitionShowcase,
  showcaseCheckSlices,
  materializeShowcaseSlice,
  showcasePackageEntries,
} from './support/showcaseslice';

const assertPackStructures = (zipPath: string, expected: number): void => {
  const packZip = unzipSync(fs.readFileSync(zipPath));
  const manifest = JSON.parse(String(Buffer.from(packZip['manifest.json']!)));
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

const buildStructures = async (wsDir: string, seeds: readonly string[]): Promise<void> => {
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
  const built = (await runJson('build', cfgPath, '--json')).result;
  const checkBundle = await commandOutput(['check', path.join(wsDir, 'dist/build')], {
    timeout: 300000,
  });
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

const testStandaloneStructureChecks = async (temp: string): Promise<void> => {
  const wsConfig = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs/showcase/.ashfoxworkspace'), 'utf8'),
  ) as { packages: { name: string; manifest: { entries: unknown[] } }[] };
  const expectedStructures =
    wsConfig.packages.find((pkg) => pkg.name === 'structures')?.manifest.entries.length ?? 0;
  assert.ok(expectedStructures > 0);
  const slices = showcaseCheckSlices();
  assertSlicesPartitionShowcase(slices);
  const slice = slices.find((s) => s.id === 'structures');
  assert.ok(slice && slice.seeds.length === expectedStructures);

  const standaloneDir = path.join(temp, 'standalone_check');
  fs.unlinkSync(materializeShowcaseSlice(standaloneDir, slice.seeds));
  const structureDir = path.join(standaloneDir, 'assets/structures');
  const files = fs.readdirSync(structureDir).filter((file) => file.endsWith('.ashfox'));
  assert.equal(files.length, expectedStructures);
  for (const file of files) {
    const source = fs.readFileSync(path.join(structureDir, file), 'utf8');
    const dims = /size = \((\d+)b, (\d+)b, (\d+)b\)/u.exec(source);
    assert.ok(dims);
    const json = await runJson('check', '--json', path.join(structureDir, file));
    assert.equal(json.ok, true);
    assert.equal(json.result.audit.passed, true);
    assert.ok(json.result.audit.score >= 85);
    assert.deepEqual(json.result.structure.size, dims.slice(1).map(Number));
    assert.equal(json.result.structure.density, 2);
    assert.ok(json.result.structure.playableMeta.lightCount > 0);
    assert.equal(
      json.result.structure.playableMeta.zoneCount,
      file === 'cliff_archive.ashfox' ? 2 : 1,
    );
  }
  const file = path.join(structureDir, files[0]!);
  fs.writeFileSync(path.join(structureDir, 'marker.ashfox'), inlineBoxSource);
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, 'utf8')
      .replace('  seed =', '  import "./marker.ashfox" as marker;\n  seed =')
      .replace('  palette {', '  palette { plaque = asset(marker, stone);')
      .replace(
        '  anchor entrance',
        '  set { at = (0b, 0b, 0b); block = plaque; }\n  anchor entrance',
      ),
  );
  const custom = await runJson('check', '--json', file);
  assert.ok(custom.result.structure.customAssets.length >= 1);
};

const structures = showcasePackageEntries('structures');
assert.ok(structures.length >= 3);
void withTempDir('ashfox-structbuild-', async (temp) => {
  await testStandaloneStructureChecks(temp);
  await buildStructures(path.join(temp, 'structures'), structures);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
