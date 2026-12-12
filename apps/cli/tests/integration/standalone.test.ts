'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { mock } from 'node:test';
import { readSingleSnapshot, readSnapshot } from '@ashfox/asset-build';
import {
  implicitStdModules,
  virtualLibraryLogicalPath,
} from '../../../../packages/engine-core/src/project/stdlib/resolve';

const root = path.resolve(__dirname, '../../../..');
const implicitPaths = implicitStdModules('model').map(virtualLibraryLogicalPath);
const implicitSources = Object.fromEntries(
  implicitPaths.map((file) => [
    file,
    fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n'),
  ]),
);

const writeSources = (directory: string, sources: Readonly<Record<string, string>>): void => {
  for (const [relative, source] of Object.entries(sources)) {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
};

const diamondSources: Readonly<Record<string, string>> = {
  'entry.ashfox':
    'ashfox 1\nmodel entry { import "./modules/left.ashfox" as left; import "./modules/right.ashfox" as right; }\n',
  'modules/left.ashfox': 'ashfox 1\nmodule left { import "./shared.ashfox" as shared; }\n',
  'modules/right.ashfox':
    'ashfox 1\nmodule right { import "../modules/shared.ashfox" as shared; }\n',
  'modules/shared.ashfox': 'ashfox 1\nmodule shared {}\n',
};

const verifyDiamondSnapshots = (directory: string): void => {
  writeSources(directory, diamondSources);
  fs.mkdirSync(path.join(directory, '.git'));
  const entry = path.join(directory, 'entry.ashfox');
  const engine =
    require('@ashfox/engine-core/exports/nonWorld') as typeof import('@ashfox/engine-core/exports/nonWorld');
  const inspect = mock.fn(engine.inspectNativeSource);
  const inspectGetter = mock.getter(engine, 'inspectNativeSource', () => inspect);
  const open = mock.method(fs, 'openSync');
  const expected = Object.keys(diamondSources).sort();
  const expectedInspected = [...expected, ...implicitPaths].sort();
  const expectedSources: Readonly<Record<string, string>> = {
    ...diamondSources,
    ...implicitSources,
  };
  const assertSingleReadAndParse = (): void => {
    const opened = open.mock.calls
      .map((call) => call.arguments[0])
      .filter(
        (file): file is string => typeof file === 'string' && file.startsWith(directory + path.sep),
      )
      .map((file) => path.relative(directory, file).split(path.sep).join('/'))
      .sort();
    assert.deepEqual(opened, expected, 'each canonical source must be opened once per snapshot');
    assert.deepEqual(
      inspect.mock.calls.map((call) => call.arguments[1]).sort(),
      expectedInspected,
      'each canonical source must be inspected once per snapshot',
    );
    open.mock.resetCalls();
    inspect.mock.resetCalls();
  };
  try {
    const before = readSnapshot(entry);
    // Canonical configuration and source bytes including implicit camera and look presets.
    assert.equal(before.hash, '2894ab08ee12bb988c2e82b6e42bb0863fb4ae028b8545dddde4d1671baaef28');
    assert.deepEqual(
      before.files,
      expectedInspected.map((file) => ({
        path: file,
        source: expectedSources[file],
      })),
    );
    assertSingleReadAndParse();
    assert.deepEqual(readSingleSnapshot(entry), before);
    assertSingleReadAndParse();

    const changed = 'ashfox 1\nmodule shared { }\n';
    fs.writeFileSync(path.join(directory, 'modules/shared.ashfox'), changed);
    open.mock.resetCalls();
    const after = readSnapshot(entry);
    assert.notEqual(after.hash, before.hash);
    assert.equal(
      after.files.find((file) => file.path === 'modules/shared.ashfox')?.source,
      changed,
    );
    assertSingleReadAndParse();
  } finally {
    open.mock.restore();
    inspectGetter.mock.restore();
  }
};

const verifyDiamondDiagnostics = (directory: string): void => {
  writeSources(directory, diamondSources);
  const entry = path.join(directory, 'entry.ashfox');
  const load = () => readSingleSnapshot(entry);
  writeSources(directory, {
    'modules/shared.ashfox': 'ashfox 1\nmodule shared { import "./left.ashfox" as left; }\n',
  });
  assert.throws(load, { code: 'source.cycle', message: 'modules/left.ashfox', exitCode: 1 });

  writeSources(directory, {
    'modules/shared.ashfox': diamondSources['modules/shared.ashfox'],
    'modules/right.ashfox': 'ashfox 1\nmodule right { import "./absent.ashfox" as shared; }\n',
  });
  const message = 'modules/right.ashfox: import "./absent.ashfox" not found';
  assert.throws(load, {
    code: 'source.import',
    message,
    exitCode: 1,
    diagnostics: [
      { severity: 'error', code: 'source.import', file: 'modules/right.ashfox', message },
    ],
  });

  // A model dependency is valid under both modules but invalid under the model entry.
  // The final edge must validate the cached child's kind against its own parent.
  writeSources(directory, {
    'entry.ashfox': diamondSources['entry.ashfox'].replace(
      '}',
      'import "./modules/shared.ashfox" as invalid; }',
    ),
    'modules/right.ashfox': diamondSources['modules/right.ashfox'],
    'modules/shared.ashfox': 'ashfox 1\nmodel shared {}\n',
  });
  assert.throws(load, {
    code: 'source.import',
    message: 'Expected module: modules/shared.ashfox',
    exitCode: 1,
  });
};

const verifyCachedDepthLimit = (directory: string): void => {
  writeSources(directory, {
    'entry.ashfox':
      'ashfox 1\nmodel entry { import "./shared.ashfox" as shared; import "./layer0.ashfox" as chain; }\n',
    'shared.ashfox': diamondSources['modules/shared.ashfox'],
  });
  for (let index = 0; index <= 31; index++) {
    const next = index >= 30 ? 'shared' : 'layer' + (index + 1);
    writeSources(directory, {
      [`layer${index}.ashfox`]: `ashfox 1\nmodule layer${index} { import "./${next}.ashfox" as next; }\n`,
    });
  }
  const entry = path.join(directory, 'entry.ashfox');
  // The cached shared module may be revisited at depth 32, but not at depth 33.
  const depth32Files = readSingleSnapshot(entry).files;
  assert.deepEqual(
    depth32Files.map((file) => file.path).sort(),
    [
      'entry.ashfox',
      'shared.ashfox',
      ...Array.from({ length: 31 }, (_, index) => `layer${index}.ashfox`),
      ...implicitPaths,
    ].sort(),
  );
  writeSources(directory, {
    'layer30.ashfox': 'ashfox 1\nmodule layer30 { import "./layer31.ashfox" as next; }\n',
  });
  assert.throws(() => readSingleSnapshot(entry), {
    code: 'source.cycle',
    message: 'shared.ashfox',
    exitCode: 1,
  });
};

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
  verifyDiamondDiagnostics(path.join(temp, 'diagnostics'));
  verifyCachedDepthLimit(path.join(temp, 'depth'));
  verifyDiamondSnapshots(path.join(temp, 'diamond'));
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
