'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { mock } from 'node:test';
import { commandOutput } from './support/observecheck';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { readSingleSnapshot, readSnapshot, verifyCurrent } from '@ashfox/asset-build';
import {
  STD_INDEX,
  virtualLibraryLogicalPath,
} from '../../../../packages/engine-core/src/project/stdlib/resolve';

const root = path.resolve(__dirname, '../../../..');
const implicitPaths = [STD_INDEX, 'std/core/camera/presets', 'std/core/look/presets'].map(
  virtualLibraryLogicalPath,
);
const implicitSources = Object.fromEntries(
  implicitPaths.map((file) => [
    file,
    fs.readFileSync(path.join(root, 'packages', file), 'utf8').replace(/\r\n/g, '\n'),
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

const expectedSources: Readonly<Record<string, string>> = { ...diamondSources, ...implicitSources };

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
    // The canonical snapshot includes the standard index with the habitat, cave and settlement imports.
    assert.equal(before.hash, '6f90ff8ce48cd75383f8d08e547de17d696f29946b3b380c1a63608b64c6523c');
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
const executable = path.join(__dirname, '../../dist/ashfox.cjs');
const binary = (...args: string[]) =>
  spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8', timeout: 120000 });
const run = (command: string, input: string) => {
  const result = binary(command, input, '--json');
  assert.equal(result.signal, null, result.stderr);
  return JSON.parse(result.stdout);
};
const compare = async (...args: string[]) => {
  const { status, stdout, stderr } = binary(...args);
  const result = await commandOutput(args, { executable });
  assert.deepEqual(
    { status: result.status, stdout: result.stdout, stderr: result.stderr },
    { status, stdout, stderr },
  );
  return result;
};
const verifyEntries = async (baseDir: string) => {
  await waitForMeshoptEncoder();
  const hashes = new Map<string, string>();
  for (const [file, kind] of [
    ['sprites/seed_pouch.ashfox', 'sprite'],
    ['models/tideline_heron.ashfox', 'model'],
    ['sounds/leaf_steps.ashfox', 'sound'],
  ] as const) {
    const input = path.join(baseDir, file);
    const unrelated = path.join(path.dirname(input), 'unrelated.ashfox');
    fs.writeFileSync(unrelated, 'invalid unrelated file');
    const check = JSON.parse((await compare('check', input, '--json')).stdout);
    assert.equal(check.ok, true, JSON.stringify(check));
    assert.deepEqual(
      check.result.products.map((p: { kind: string }) => p.kind),
      [kind],
    );
    const build = run('build', input);
    assert.equal(build.ok, true, JSON.stringify(build));
    const rebuilt = await commandOutput(['build', input], { executable });
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.equal(JSON.parse(rebuilt.stdout).result.bundleHash, build.result.bundleHash);
    hashes.set(kind, build.result.bundleHash);
    const id = check.result.products[0].entry.entryName;
    assert.equal(
      verifyCurrent(path.join(baseDir, 'dist', id, 'build')).bundleHash,
      build.result.bundleHash,
    );
    assert.equal(fs.existsSync(path.join(temp, '.ashfoxworkspace')), false);
    fs.unlinkSync(unrelated);
  }
  return hashes;
};
const verifyImports = async (baseDir: string, lfHash: string) => {
  const pouch = path.join(baseDir, 'sprites/seed_pouch.ashfox');
  const original = fs.readFileSync(pouch, 'utf8');
  const pointer = fs.readFileSync(path.join(baseDir, 'dist/seed_pouch/build/current.json'));
  fs.writeFileSync(
    pouch,
    original.replace(
      'sprite seed_pouch {',
      'sprite seed_pouch { import "../../outside.ashfox" as outside;',
    ),
  );
  assert.equal(run('build', pouch).ok, false);
  assert.deepEqual(
    fs.readFileSync(path.join(baseDir, 'dist/seed_pouch/build/current.json')),
    pointer,
  );
  // A missing relative import is the importer's source error (exit 1), not a host crash.
  fs.writeFileSync(
    pouch,
    original.replace(
      'sprite seed_pouch {',
      'sprite seed_pouch { import "./missing_blade.ashfox" as missing;',
    ),
  );
  const missing = await compare('check', pouch, '--json');
  assert.equal(missing.status, 1, missing.stdout);
  const missingDiag = JSON.parse(String(missing.stdout)).diagnostics[0];
  assert.equal(missingDiag.code, 'source.import', missing.stdout);
  assert.match(
    missingDiag.message,
    /sprites\/seed_pouch\.ashfox: import "\.\/missing_blade\.ashfox" not found/,
  );
  assert.equal(missingDiag.message.includes(temp), false, 'host paths must not leak');
  fs.writeFileSync(pouch, '\uFEFF' + original);
  assert.equal(run('check', pouch).ok, false, 'BOM must not be silently removed by the host');
  fs.writeFileSync(pouch, original);
  assert.equal(run('check', path.join(baseDir, 'module/quay/quay.ashfox')).ok, false);
  // One canonical newline form: a CRLF checkout builds the same bytes as an LF checkout.

  fs.writeFileSync(pouch, original.replace(/\n/g, '\r\n'));
  const crlf = run('build', pouch);
  assert.equal(crlf.ok, true, JSON.stringify(crlf));
  assert.equal(crlf.result.bundleHash, lfHash, 'CRLF and LF sources must hash identically');
  fs.writeFileSync(pouch, original);
  verifyCaseSensitivity(baseDir, pouch);
};

const verifyCaseSensitivity = (baseDir: string, pouch: string) => {
  // Relative imports resolve by exact name on every OS, not by the host's case folding.
  const gate = path.join(baseDir, 'structures/kiln_hall.ashfox');
  const gateSource = fs.readFileSync(gate, 'utf8');
  fs.writeFileSync(gate, gateSource.replace('../module/quay/quay', '../module/quay/Quay'));
  const mismatched = run('check', gate);
  assert.equal(mismatched.ok, false, 'case-mismatched import must be rejected');
  assert.match(JSON.stringify(mismatched), /source\.import/);
  fs.writeFileSync(gate, gateSource);
  assert.equal(run('check', gate).ok, true);
  fs.writeFileSync(path.join(temp, '.ashfoxworkspace'), '{}');
  assert.equal(
    run('check', pouch).ok,
    false,
    'invalid ancestor policy must not silently fall back',
  );
  console.log(
    'standalone native model/sprite/sound: no workspace, deterministic build, import boundary, stale output and policy precedence ok',
  );
};
const main = async () => {
  verifyDiamondDiagnostics(path.join(temp, 'diagnostics'));
  verifyCachedDepthLimit(path.join(temp, 'depth'));
  verifyDiamondSnapshots(path.join(temp, 'diamond'));
  const baseDir = path.join(temp, 'assets');
  fs.cpSync(path.join(root, 'docs/showcase/assets'), baseDir, { recursive: true });
  const hashes = await verifyEntries(baseDir);
  await verifyImports(baseDir, hashes.get('sprite')!);
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
