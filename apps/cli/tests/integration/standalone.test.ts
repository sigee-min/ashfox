'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
const root = path.resolve(__dirname, '../../../..');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-standalone-'));
const run = (command: string, input: string) => {
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, '../../dist/ashfox.cjs'), command, input, '--json'],
    { encoding: 'utf8', timeout: 120000 },
  );
  assert.equal(result.signal, null, result.stderr);
  return JSON.parse(String(result.stdout));
};
try {
  for (const [folder, file, kind] of [
    ['showcase/assets', 'sprites/iron_sword.ashfox', 'sprite'],
    ['showcase/assets', 'models/wall_lantern.ashfox', 'model'],
    ['showcase/assets', 'sounds/claw_hit.ashfox', 'sound'],
  ]) {
    const baseDir = path.join(temp, kind, folder.endsWith('/assets') ? 'assets' : '');
    fs.cpSync(path.join(root, folder), baseDir, { recursive: true });
    const input = path.join(baseDir, file);
    fs.writeFileSync(path.join(path.dirname(input), 'unrelated.ashfox'), 'invalid unrelated file');
    const check = run('check', input);
    assert.equal(check.ok, true, JSON.stringify(check));
    assert.deepEqual(
      check.result.products.map((p: { kind: string }) => p.kind),
      [kind],
    );
    const build = run('build', input);
    assert.equal(build.ok, true, JSON.stringify(build));
    assert.equal(run('build', input).result.bundleHash, build.result.bundleHash);
    const id = check.result.products[0].entry.entryName;
    assert.equal(run('check', path.join(baseDir, 'dist', id, 'build')).ok, true);
    assert.equal(fs.existsSync(path.join(temp, kind, '.ashfoxworkspace')), false);
  }
  const sword = path.join(temp, 'sprite/assets/sprites/iron_sword.ashfox');
  const original = fs.readFileSync(sword, 'utf8');
  const pointer = fs.readFileSync(
    path.join(temp, 'sprite/assets/dist/iron_sword/build/current.json'),
  );
  fs.writeFileSync(sword, original.replace('"std/sprite/item/weapon"', '"../../outside.ashfox"'));
  assert.equal(run('build', sword).ok, false);
  assert.deepEqual(
    fs.readFileSync(path.join(temp, 'sprite/assets/dist/iron_sword/build/current.json')),
    pointer,
  );
  // A missing relative import is the importer's source error (exit 1), not a host crash.
  fs.writeFileSync(sword, original.replace('"std/sprite/item/weapon"', '"./missing_blade.ashfox"'));
  const missing = spawnSync(
    process.execPath,
    [path.join(__dirname, '../../dist/ashfox.cjs'), 'check', sword, '--json'],
    { encoding: 'utf8', timeout: 120000 },
  );
  assert.equal(missing.status, 1, missing.stdout);
  const missingDiag = JSON.parse(String(missing.stdout)).diagnostics[0];
  assert.equal(missingDiag.code, 'source.import', missing.stdout);
  assert.match(
    missingDiag.message,
    /sprites\/iron_sword\.ashfox: import "\.\/missing_blade\.ashfox" not found/,
  );
  assert.equal(missingDiag.message.includes(temp), false, 'host paths must not leak');
  fs.writeFileSync(sword, '\uFEFF' + original);
  assert.equal(run('check', sword).ok, false, 'BOM must not be silently removed by the host');
  fs.writeFileSync(sword, original);
  assert.equal(run('check', path.join(temp, 'sprite/assets/module/fox/fox_fur.ashfox')).ok, false);
  // One canonical newline form: a CRLF checkout builds the same bytes as an LF checkout.
  const lfHash = run('build', sword).result.bundleHash;
  fs.writeFileSync(sword, original.replace(/\n/g, '\r\n'));
  const crlf = run('build', sword);
  assert.equal(crlf.ok, true, JSON.stringify(crlf));
  assert.equal(crlf.result.bundleHash, lfHash, 'CRLF and LF sources must hash identically');
  fs.writeFileSync(sword, original);
  // Relative imports resolve by exact name on every OS, not by the host's case folding.
  const gateDir = path.join(temp, 'gate/assets');
  fs.cpSync(path.join(root, 'showcase/assets'), gateDir, { recursive: true });
  const gate = path.join(gateDir, 'structures/dungeon_gate.ashfox');
  const gateSource = fs.readFileSync(gate, 'utf8');
  fs.writeFileSync(gate, gateSource.replace('../models/wall_lantern', '../models/Wall_Lantern'));
  const mismatched = run('check', gate);
  assert.equal(mismatched.ok, false, 'case-mismatched import must be rejected');
  assert.match(JSON.stringify(mismatched), /source\.import/);
  fs.writeFileSync(gate, gateSource);
  assert.equal(run('check', gate).ok, true);
  fs.writeFileSync(path.join(temp, '.ashfoxworkspace'), '{}');
  assert.equal(
    run('check', sword).ok,
    false,
    'invalid ancestor policy must not silently fall back',
  );
  console.log(
    'standalone native model/sprite/sound: no workspace, deterministic build, import boundary, stale output and policy precedence ok',
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
