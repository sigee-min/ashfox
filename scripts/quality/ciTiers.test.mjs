import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tierInventory } from './ciTiers.mjs';
import { runUnit } from './ciUnit.mjs';
import products from './products.js';

const units = ['fast', 'soak'].map((id) => ({ kind: 'engine', id }));
const mapping = { soak: ['fast'] };
assert.throws(() => tierInventory(units, false, { soak: ['missing'] }), /Missing standard/);
assert.throws(() => tierInventory(units, false, { removed: ['fast'] }), /Missing scale/);
for (const nightly of [false, true]) {
  const inventory = tierInventory(units, nightly, mapping);
  const selected = inventory.project({
    selectedUnits: [units[1]],
    reasons: { 'engine:soak': 'edit' },
  });
  assert.deepEqual(selected.selectedUnits, [units[Number(nightly)]]);
  const report = (sha256) => ({
    inputs: Array.from({ length: nightly ? 20 : 1 }, (_, i) => ({
      input: String(i),
      files: [{ path: 'model.glb', sha256 }],
    })),
  });
  assert.deepEqual(products.compareReports(report('original'), report('original')), []);
  assert.match(products.compareReports(report('original'), report('regression'))[0], /model.glb/);
}

const dir = mkdtempSync(path.join(tmpdir(), 'deadline-'));
try {
  const marker = path.join(dir, 'survived');
  const descendant =
    "setTimeout(()=>require('fs').writeFileSync(" + JSON.stringify(marker) + ",'late'),900)";
  const stuck =
    "require('child_process').spawn(process.execPath,['-e'," +
    JSON.stringify(descendant) +
    ']);while(true){}';
  await assert.rejects(
    runUnit('slow-fixture', ['-e', stuck], 500),
    /slow-fixture timed out after .*budget 500 ms/,
  );
  await delay(1200);
  assert.equal(existsSync(marker), false);
  await assert.rejects(runUnit('failed-fixture', ['-e', 'process.exit(7)'], 10000), /failed: 7/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
