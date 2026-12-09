import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJson } from './support/clispawn';
import { checkShowcaseSlice, showcaseCheckSlices } from './support/showcaseslice';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const copyStructureStandaloneFixtures = (destDir: string): string => {
  for (const rel of [
    'assets/structures/tavern.ashfox',
    'assets/structures/blacksmith.ashfox',
    'assets/structures/brick_row_house.ashfox',
    'assets/module/village/village_trim.ashfox',
    'assets/models/wall_lantern.ashfox',
  ]) {
    const target = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'showcase', rel), target);
  }
  return destDir;
};

const testCheckShowcases = (temp: string): void => {
  // The structures slice of the showcase; other packages and each world check in
  // showcasecheck.test.ts and showcaseworld<k>.test.ts.
  const wsPath = path.join(REPO_ROOT, 'showcase/.ashfoxworkspace');
  const wsConfig = JSON.parse(fs.readFileSync(wsPath, 'utf8')) as {
    packages: { name: string; manifest: { entries: unknown[] } }[];
  };
  const expectedStructures =
    wsConfig.packages.find((pkg) => pkg.name === 'structures')?.manifest.entries.length ?? 0;
  assert.ok(expectedStructures > 0, 'showcase workspace declares structure entries');
  const slice = showcaseCheckSlices().find((s) => s.id === 'structures');
  assert.ok(slice, 'showcase structures slice');
  const products = checkShowcaseSlice(path.join(temp, 'showcase'), slice.seeds);
  assert.equal(products.filter((p) => p.kind === 'structure').length, expectedStructures);
  assert.equal(slice.seeds.length, expectedStructures);

  const standaloneDir = copyStructureStandaloneFixtures(path.join(temp, 'standalone_check'));
  for (const [rel, expectedSize] of [
    ['assets/structures/tavern.ashfox', [19, 22, 17]],
    ['assets/structures/blacksmith.ashfox', [16, 19, 15]],
    ['assets/structures/brick_row_house.ashfox', [7, 15, 10]],
  ] as const) {
    const json = runJson('check', '--json', path.join(standaloneDir, rel));
    assert.equal(json.ok, true);
    assert.equal(json.result.audit.passed, true);
    assert.ok(json.result.audit.score >= 85);
    assert.deepEqual(json.result.structure.size, expectedSize);
    assert.equal(json.result.structure.density, 2);
    assert.ok(json.result.structure.customAssets.length >= 1);
    assert.ok(json.result.structure.playableMeta.zoneCount >= 2);
  }
};

// Showcase structures slice and standalone structure checks; the structure build runs in
// structbuild<k>.test.ts.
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
