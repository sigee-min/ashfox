import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { verifySeeds } from './ciInventory.mjs';
import { checkInventory, tierInventory } from './ciTiers.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { runPhase } from './ciTestJob.mjs';
import { runUnit } from './ciUnit.mjs';
import products from './products.js';

const units = ['fast', 'soak'].map((id) => ({ kind: 'engine', id }));
const mapping = { soak: ['fast'] };
checkInventory(units, ['fast'], mapping);
assert.throws(() => checkInventory(units, [], mapping), /Unclassified/);
assert.throws(() => checkInventory(units, ['fast', 'removed'], mapping), /Stale/);
assert.throws(() => checkInventory(units, ['fast', 'soak'], mapping), /Duplicate/);
const lists = { engine: ['fast'], cli: [] };
const seeds = {
  'engine-core': { fast: 1 },
  cli: { 'apps/cli/tests/integration/a.test.ts#one': 1 },
};
verifySeeds(lists, { one: 'a.test.ts' }, seeds);
assert.throws(() => verifySeeds(lists, {}, seeds), /extra=/);
assert.throws(() => verifySeeds(lists, { two: 'a.test.ts' }, seeds), /unassigned=/);
assert.throws(() => verifySeeds({ ...lists, engine: [] }, { one: 'a.test.ts' }, seeds), /extra=/);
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
    ']);const stop=Date.now()+5000;while(Date.now()<stop){}';
  await assert.rejects(
    runUnit('slow-fixture', ['-e', stuck], 500),
    /slow-fixture timed out after .*budget 500 ms/,
  );
  const capture = await runPhase({
    slot: 'capture',
    args: ['-e', stuck],
    env: { ASHFOX_CAPTURE_GROUP: 'stalled' },
    limit: 300,
  });
  assert.equal(capture.ok, false);
  assert.match(capture.detail, /stalled timed out/);
  const runner = new URL('./ciUnit.mjs', import.meta.url).href;
  const signalTest = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import {runUnit} from ' +
        JSON.stringify(runner) +
        "; await runUnit('nested',['-e'," +
        JSON.stringify(stuck.replace('const stop=', "console.log('ready');const stop=")) +
        '],10000);',
    ],
    { env: { ...process.env, ASHFOX_PHASE_GROUP: '' } },
  );
  await once(signalTest.stdout, 'data');
  const exited = once(signalTest, 'exit');
  signalTest.kill('SIGTERM');
  assert.equal((await exited)[0], 143);
  await delay(1200);
  assert.equal(existsSync(marker), false);
  await assert.rejects(runUnit('failed-fixture', ['-e', 'process.exit(7)'], 10000), /failed: 7/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
