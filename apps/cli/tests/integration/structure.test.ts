import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inlineBoxSource } from './support/studiocapture';
import { runJson } from './support/clispawn';
import {
  assertSlicesPartitionShowcase,
  materializeShowcaseSlice,
  showcaseCheckSlices,
} from './support/showcaseslice';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const testCheckShowcases = (temp: string): void => {
  // The structures slice itself checks in structcheck<k>.test.ts; the other packages and
  // each world in showcasecheck.test.ts and showcaseworld<k>.test.ts.
  const wsPath = path.join(REPO_ROOT, 'docs/showcase/.ashfoxworkspace');
  const wsConfig = JSON.parse(fs.readFileSync(wsPath, 'utf8')) as {
    packages: { name: string; manifest: { entries: unknown[] } }[];
  };
  const expectedStructures =
    wsConfig.packages.find((pkg) => pkg.name === 'structures')?.manifest.entries.length ?? 0;
  assert.ok(expectedStructures > 0, 'showcase workspace declares structure entries');
  const slices = showcaseCheckSlices();
  assertSlicesPartitionShowcase(slices);
  const slice = slices.find((s) => s.id === 'structures');
  assert.ok(slice, 'showcase structures slice');
  assert.equal(slice.seeds.length, expectedStructures);

  const standaloneDir = path.join(temp, 'standalone_check');
  const cfg = materializeShowcaseSlice(standaloneDir, slice.seeds);
  fs.unlinkSync(cfg);
  const structureDir = path.join(standaloneDir, 'assets/structures');
  const files = fs.readdirSync(structureDir).filter((file) => file.endsWith('.ashfox'));
  assert.equal(files.length, expectedStructures);
  for (const file of files) {
    const rel = path.join('assets/structures', file);
    const source = fs.readFileSync(path.join(standaloneDir, rel), 'utf8');
    const dimensions = /size = \((\d+)b, (\d+)b, (\d+)b\)/u.exec(source);
    assert.ok(dimensions);
    const expectedSize = dimensions.slice(1).map(Number);
    const json = runJson('check', '--json', path.join(standaloneDir, rel));
    assert.equal(json.ok, true);
    assert.equal(json.result.audit.passed, true);
    assert.ok(json.result.audit.score >= 85);
    assert.deepEqual(json.result.structure.size, expectedSize);
    assert.equal(json.result.structure.density, 2);
    assert.ok(json.result.structure.playableMeta.lightCount > 0);
    assert.equal(
      json.result.structure.playableMeta.zoneCount,
      file === 'cliff_archive.ashfox' ? 2 : 1,
    );
  }
  // Exercise a standalone custom model dependency without adding another public entry.
  const file = path.join(structureDir, files[0]!);
  fs.writeFileSync(path.join(structureDir, 'marker.ashfox'), inlineBoxSource);
  const mounted = fs
    .readFileSync(file, 'utf8')
    .replace('  seed =', '  import "./marker.ashfox" as marker;\n  seed =')
    .replace('  palette {', '  palette { plaque = asset(marker, "minecraft:stone");')
    .replace(
      '  anchor entrance',
      '  set { at = (0b, 0b, 0b); block = plaque; }\n  anchor entrance',
    );
  fs.writeFileSync(file, mounted);
  const custom = runJson('check', '--json', file);
  assert.ok(custom.result.structure.customAssets.length >= 1);
};

// Showcase structures slice size and standalone structure checks; the slice check runs in
// structcheck<k>.test.ts and the structure build in structbuild<k>.test.ts.
const main = (): void => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-structure-cli-'));
  try {
    testCheckShowcases(temp);
    console.log('ashfox structure CLI integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
