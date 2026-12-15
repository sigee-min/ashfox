import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { discoveredIds } from './ciInventory.mjs';
import { requirements, tierInventory, uniqueAssignments } from './ciTiers.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { runPhase } from './ciTestJob.mjs';
import tiers from '../config/ci-tiers.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
import { runUnit } from './ciUnit.mjs';

import ts from 'typescript';

// Include assertions inside the named helpers actually invoked by a split
// test, without counting an unused import or another export in that module.
const assertions = (file) => {
  const url = new URL('../../' + file, import.meta.url);
  const source = readFileSync(url, 'utf8');
  const parse = (text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const calls = (text) => [...text.matchAll(/\b(\w+)\s*\(/g)].map((m) => m[1]);
  const names = new Set(calls(source));
  for (const stmt of parse(source).statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.moduleSpecifier.text.startsWith('./support/'))
      continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const used = new Set(
      bindings.elements
        .filter((b) => names.has(b.name.text))
        .map((b) => (b.propertyName ?? b.name).text),
    );
    const helper = parse(readFileSync(new URL(stmt.moduleSpecifier.text + '.ts', url), 'utf8'));
    for (const line of helper.statements) {
      if (!ts.isVariableStatement(line)) continue;
      for (const decl of line.declarationList.declarations)
        if (used.has(decl.name.text)) calls(decl.getText(helper)).forEach((n) => names.add(n));
    }
  }
  return [...names].filter((n) => /^(?:check|test|assert)[A-Z]/.test(n) || n === 'roundRobinPart');
};
for (const [source, targets] of Object.entries(tiers.nightly)) {
  if (source.startsWith('#')) continue;
  const checks = assertions(source);
  for (const target of targets)
    assert.ok(
      assertions(target).some((name) => checks.includes(name)),
      source + ' has no shared assertion with ' + target,
    );
}

const units = ['fast', 'soak'].map((id) => ({ kind: 'engine', id }));
const mapping = { soak: ['fast'] };
assert.throws(
  () => uniqueAssignments('{"nightly":{"a":["smoke"],"a":["different"]}}'),
  /Duplicate tier/,
);
assert.throws(() => tierInventory(units, false, { soak: ['fast', 'fast'] }), /Missing scale/);
const captures = Object.keys(tiers.nightly).filter((id) => id.startsWith('#'));
for (const source of captures) {
  const oracle = { kind: 'capture', id: source.slice(1) };
  const contracts = tiers.nightly[source].map((id) =>
    id.startsWith('#') ? { kind: 'capture', id: id.slice(1) } : { kind: 'cli', id },
  );
  const project = (nightly) =>
    tierInventory([oracle, ...contracts], nightly, {
      [source]: tiers.nightly[source],
    }).selected;
  assert.deepEqual(project(false), contracts);
  assert.deepEqual(project(true), [oracle, ...contracts]);
}
const root = mkdtempSync(path.join(tmpdir(), 'inventory-'));
try {
  const file = 'packages/engine-core/tests/project/long-unregisteredTestName.test.ts';
  for (const dir of [
    'packages/engine-core/tests/project',
    'apps/cli/tests',
    'packages/asset-build/tests',
    'packages/render-core/tests',
  ])
    mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, file), '// discovery fixture\n'.repeat(601));
  assert.deepEqual(
    requirements({ engine: [], cli: ['apps/cli/tests/new/newTool.test.ts'], capture: [] }),
    { native: false, cli: true, chrome: false },
  );
  const discovered = discoveredIds(root, {}).map((id) => ({ kind: 'engine', id }));
  assert.deepEqual(tierInventory(discovered, false, {}).selected, [{ kind: 'engine', id: file }]);
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.throws(() => tierInventory(units, false, { soak: ['missing'] }), /Missing standard/);
assert.throws(() => tierInventory(units, false, { removed: ['fast'] }), /Missing scale/);
for (const nightly of [false, true]) {
  const inventory = tierInventory(units, nightly, mapping);
  assert.deepEqual(inventory.selected, nightly ? units : [units[0]]);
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
