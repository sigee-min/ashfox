import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { discoveredIds, shardUnits } from './ciInventory.mjs';
import { requirements, tierInventory, uniqueAssignments } from './ciTiers.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { runPhase } from './ciTestJob.mjs';
import tiers from '../config/ci-tiers.json' with { type: 'json' };
import { runUnit } from './ciUnit.mjs';

const units = ['fast', 'soak'].map((id) => ({ kind: 'engine', id }));
const mapping = { soak: ['fast'] };
assert.throws(
  () => uniqueAssignments('{"nightly":{"a":["smoke"],"a":["different"]}}'),
  /Duplicate tier/,
);
assert.throws(() => tierInventory(units, false, { soak: ['fast', 'fast'] }), /Missing scale/);
const members = (tier) => {
  const { engine, cli, capture } = shardUnits('1/1', tier);
  return new Set([...engine, ...cli, ...capture.map((id) => '#' + id)]);
};
const standard = members('standard');
const nightly = members('nightly');
for (const [source, contracts] of Object.entries(tiers.nightly)) {
  assert.ok(nightly.has(source) && !standard.has(source), source);
  for (const contract of contracts)
    assert.ok(standard.has(contract) && nightly.has(contract), contract);
}
const needsCli = (cli, capture) => requirements({ engine: [], cli, capture }).cli;
assert.ok(needsCli(['apps/cli/tests/integration/schema.test.ts'], []));
assert.ok(needsCli(['apps/cli/tests/integration/configurationWater.test.ts'], []));
assert.ok(needsCli([], ['cli']));
assert.equal(needsCli(['apps/cli/tests/integration/docs.test.ts'], ['optics-metrics']), false);
const root = mkdtempSync(path.join(tmpdir(), 'inventory-'));
try {
  const file = 'packages/engine-core/tests/project/unregistered.test.ts';
  for (const dir of [
    'packages/engine-core/tests/project',
    'apps/cli/tests',
    'packages/asset-build/tests',
    'packages/render-core/tests',
  ])
    mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, file), '');
  assert.deepEqual(
    requirements({ engine: [], cli: ['apps/cli/tests/new/newTool.test.ts'], capture: [] }),
    { native: false, cli: false, chrome: false },
  );
  const discovered = discoveredIds(root, {}).map((id) => ({ kind: 'engine', id }));
  assert.deepEqual(tierInventory(discovered, false, {}), [{ kind: 'engine', id: file }]);
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.throws(() => tierInventory(units, false, { soak: ['missing'] }), /Missing standard/);
assert.throws(() => tierInventory(units, false, { removed: ['fast'] }), /Missing scale/);
for (const nightly of [false, true]) {
  const inventory = tierInventory(units, nightly, mapping);
  assert.deepEqual(inventory, nightly ? units : [units[0]]);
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
  // The outer static gate supervises a runner which has a shorter deadline of its own.
  const nested = await runPhase({
    slot: 'static',
    args: [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict';
       import {runUnit} from ${JSON.stringify(runner)};
       await assert.rejects(runUnit('inner', ['-e', ${JSON.stringify(stuck)}], 300), /inner timed out/);`,
    ],
    env: {},
    limit: 10000,
  });
  assert.ok(nested.ok, nested.detail);
  if (process.platform !== 'win32') {
    const worker = "process.on('SIGTERM',()=>{});console.log(process.pid);setTimeout(()=>{},5000)";
    const layer = (source) => `import {runUnit} from ${JSON.stringify(runner)};
      await runUnit('nested',['--input-type=module','-e',${JSON.stringify(source)}],10000);`;
    for (const [signal, status] of [
      ['SIGTERM', 143],
      ['SIGINT', 130],
    ]) {
      const outer = spawn(process.execPath, ['--input-type=module', '-e', layer(layer(worker))]);
      const [data] = await once(outer.stdout, 'data');
      const pid = Number(data);
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      const stopped = once(outer, 'exit');
      outer.kill(signal);
      assert.equal((await stopped)[0], status);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
  }
  const signalTest = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    'import {runUnit} from ' +
      JSON.stringify(runner) +
      "; await runUnit('nested',['-e'," +
      JSON.stringify(stuck.replace('const stop=', "console.log('ready');const stop=")) +
      '],10000);',
  ]);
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

await import('../tests/pool.test.mjs');
