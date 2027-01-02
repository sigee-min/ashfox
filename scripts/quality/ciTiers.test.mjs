import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverUnits, shardUnits } from './ciInventory.mjs';
import { assertTiers, requirements, uniqueAssignments } from './ciTiers.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { runPhase } from './ciTestJob.mjs';
import tiers from '../config/ci-tiers.json' with { type: 'json' };
import { runUnit } from './ciUnit.mjs';

const units = new Map(
  Object.entries({ fast: 'engine', soak: 'engine', tool: 'cli', shot: 'capture' }).map(
    ([id, kind]) => [id, { kind, id }],
  ),
);
const valid = {
  nightly: { soak: ['fast'], shot: ['tool'] },
  heavy: ['fast'],
  tools: { cli: ['tool', 'shot'] },
  weights: { shot: 2 },
};
assertTiers(units, valid);
for (const [section, value, message] of [
  ['nightly', { soak: ['fast', 'fast'] }, /Missing scale case or contract: soak/],
  ['nightly', { soak: [] }, /Missing scale case or contract: soak/],
  ['nightly', { removed: ['fast'] }, /Missing scale case or contract: removed/],
  ['nightly', { soak: ['missing'] }, /Missing standard contract: missing/],
  ['nightly', { soak: ['shot'], shot: ['fast'] }, /Missing standard contract: shot/],
  ['heavy', ['fast', 'fast'], /Invalid heavy/],
  ['heavy', ['tool'], /Invalid heavy/],
  ['tools', { cli: ['tool', 'tool'] }, /Invalid tool consumers: cli/],
  ['tools', { cli: ['missing'] }, /Invalid tool consumers: cli/],
  ['weights', [], /Invalid shard weights/],
  ['weights', { missing: 2 }, /Invalid shard weight: missing/],
  ['weights', { fast: 0 }, /Invalid shard weight: fast/],
])
  assert.throws(() => assertTiers(units, { ...valid, [section]: value }), message);
assert.throws(
  () => uniqueAssignments('{"nightly":{"a":["smoke"],"a":["different"]}}'),
  /Duplicate tier/,
);
const members = (tier) => {
  const { engine, cli, capture } = shardUnits('1/1', tier);
  return new Set([...engine, ...cli, ...capture]);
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
const native = ['packages/engine-core/tests/export/gamewireBevy.test.ts'];
assert.ok(requirements({ engine: native, cli: [], capture: [] }).cli);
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
  assert.deepEqual([...discoverUnits(root, {}).values()], [{ kind: 'engine', id: file }]);
  assert.throws(() => discoverUnits(root, { [file]: 'x.test.ts' }), /Duplicate discovered unit/);
} finally {
  rmSync(root, { recursive: true, force: true });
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
    // Stub tools drive the native step; neither lane may hide or outlive the other.
    const stub = `#!/bin/sh
case "$(basename "$0") $*" in
  rustc*) echo 'rustc 1.97.1 (stub)' ;;
  cargo*voxel-core*) echo $$ > "$STUB/pid"; case $FAULT in *voxel*) exit 3 ;; esac; exec sleep 60 ;;
  cargo*) while [ ! -s "$STUB/pid" ]; do sleep 0.1; done; sleep 1; echo "bevy $1"
    case "$FAULT $1" in *bevy*test) exit 4 ;; esac ;;
esac`;
    for (const tool of ['cargo', 'rustc', 'rustup', 'sudo'])
      writeFileSync(path.join(dir, tool), stub, { mode: 0o755 });
    const native = new URL('../../.github/scripts/native-wire.sh', import.meta.url).pathname;
    const faults = Object.entries({ voxel: 1, bevy: 4, 'bevy voxel': 4 });
    const lanes = faults.map(async ([FAULT, status]) => {
      const STUB = mkdtempSync(path.join(dir, 'lane-'));
      const PATH = dir + path.delimiter + process.env.PATH;
      const env = { ...process.env, FAULT, STUB, PATH, GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' };
      const step = spawn('bash', [native], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      for (const stream of [step.stdout, step.stderr])
        stream.on('data', (data) => (output += data));
      assert.equal((await once(step, 'close'))[0], status, output);
      // A failed voxel lane is named while Bevy still runs, not when the step ends.
      const named = /voxel failed: 1[^]*bevy test/.test(output);
      assert.ok(named === FAULT.includes('voxel') && output.includes('bevy test'), output);
      const pid = Number(readFileSync(path.join(STUB, 'pid')));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    });
    await Promise.all(lanes);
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
