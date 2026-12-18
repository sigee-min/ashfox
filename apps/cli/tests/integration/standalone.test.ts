'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import {
  CLI_BIN,
  commandOutput,
  REPO_ROOT,
  runCliBin,
  withTempDir,
  writeFiles,
} from './support/observecheck';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { readSingleSnapshot, readSnapshot, verifyCurrent } from '@ashfox/asset-build';
import {
  STD_INDEX,
  virtualLibraryLogicalPath,
} from '../../../../packages/engine-core/src/project/stdlib/resolve';

const implicitPaths = [STD_INDEX, 'std/core/camera/presets', 'std/core/look/presets'].map(
  virtualLibraryLogicalPath,
);
const diamondSources: Readonly<Record<string, string>> = {
  'entry.ashfox':
    'ashfox 1\nmodel entry { import "./modules/left.ashfox" as left; import "./modules/right.ashfox" as right; }\n',
  'modules/left.ashfox': 'ashfox 1\nmodule left { import "./shared.ashfox" as shared; }\n',
  'modules/right.ashfox':
    'ashfox 1\nmodule right { import "../modules/shared.ashfox" as shared; }\n',
  'modules/shared.ashfox': 'ashfox 1\nmodule shared {}\n',
};

const verifyDiamondAndDepth = (temp: string): void => {
  // 1. Diamond snapshot opens and inspects each canonical file exactly once.
  const dir = path.join(temp, 'diamond');
  writeFiles(dir, diamondSources);
  fs.mkdirSync(path.join(dir, '.git'));
  const entry = path.join(dir, 'entry.ashfox');
  const engine =
    require('@ashfox/engine-core/exports/nonWorld') as typeof import('@ashfox/engine-core/exports/nonWorld');
  const inspect = mock.fn(engine.inspectNativeSource);
  const inspectGetter = mock.getter(engine, 'inspectNativeSource', () => inspect);
  const open = mock.method(fs, 'openSync');
  const expected = Object.keys(diamondSources).sort();
  try {
    const before = readSnapshot(entry);
    assert.equal(before.hash, '27f236a59ceaa7723a38612b862f95408539717be587af44a25f17e52c8e4c9b');
    const opened = open.mock.calls
      .map((c) => c.arguments[0])
      .filter((f): f is string => typeof f === 'string' && f.startsWith(dir + path.sep))
      .map((f) => path.relative(dir, f).split(path.sep).join('/'))
      .sort();
    assert.deepEqual(opened, expected);
    assert.deepEqual(
      inspect.mock.calls.map((c) => c.arguments[1]).sort(),
      [...expected, ...implicitPaths].sort(),
    );
    assert.deepEqual(readSingleSnapshot(entry), before);
    fs.writeFileSync(path.join(dir, 'modules/shared.ashfox'), 'ashfox 1\nmodule shared { }\n');
    assert.notEqual(readSnapshot(entry).hash, before.hash);
  } finally {
    open.mock.restore();
    inspectGetter.mock.restore();
  }

  // 2. Cycle, missing import, and wrong-kind dependency diagnostics.
  const diagDir = path.join(temp, 'diag');
  writeFiles(diagDir, {
    ...diamondSources,
    'modules/shared.ashfox': 'ashfox 1\nmodule shared { import "./left.ashfox" as left; }\n',
  });
  const diagEntry = path.join(diagDir, 'entry.ashfox');
  assert.throws(() => readSingleSnapshot(diagEntry), {
    code: 'source.cycle',
    message: 'modules/left.ashfox',
    exitCode: 1,
  });
  writeFiles(diagDir, {
    'modules/shared.ashfox': diamondSources['modules/shared.ashfox'],
    'modules/right.ashfox': 'ashfox 1\nmodule right { import "./absent.ashfox" as s; }\n',
  });
  assert.throws(() => readSingleSnapshot(diagEntry), {
    code: 'source.import',
    exitCode: 1,
  });
  writeFiles(diagDir, {
    'entry.ashfox': diamondSources['entry.ashfox'].replace(
      '}',
      'import "./modules/shared.ashfox" as bad; }',
    ),
    'modules/right.ashfox': diamondSources['modules/right.ashfox'],
    'modules/shared.ashfox': 'ashfox 1\nmodel shared {}\n',
  });
  assert.throws(() => readSingleSnapshot(diagEntry), {
    code: 'source.import',
    message: 'Expected module: modules/shared.ashfox',
  });

  // 3. Cached shared module allowed at depth 32, rejected at depth 33.
  const depthDir = path.join(temp, 'depth');
  const depthFiles: Record<string, string> = {
    'entry.ashfox':
      'ashfox 1\nmodel entry { import "./shared.ashfox" as shared; import "./layer0.ashfox" as chain; }\n',
    'shared.ashfox': diamondSources['modules/shared.ashfox'],
  };
  for (let i = 0; i <= 31; i++)
    depthFiles[`layer${i}.ashfox`] =
      `ashfox 1\nmodule layer${i} { import "./${i >= 30 ? 'shared' : `layer${i + 1}`}.ashfox" as next; }\n`;
  writeFiles(depthDir, depthFiles);
  const depthEntry = path.join(depthDir, 'entry.ashfox');
  assert.equal(readSingleSnapshot(depthEntry).files.length, 33 + implicitPaths.length);
  fs.writeFileSync(
    path.join(depthDir, 'layer30.ashfox'),
    'ashfox 1\nmodule layer30 { import "./layer31.ashfox" as next; }\n',
  );
  assert.throws(() => readSingleSnapshot(depthEntry), {
    code: 'source.cycle',
    message: 'shared.ashfox',
  });
};

void withTempDir('ashfox-standalone-', async (temp) => {
  verifyDiamondAndDepth(temp);
  await waitForMeshoptEncoder();

  const run = (command: string, input: string) => {
    const res = runCliBin([command, input, '--json']);
    assert.equal(res.signal, null, res.stderr);
    return JSON.parse(res.stdout);
  };
  const compare = async (...args: string[]) => {
    const { status, stdout, stderr } = runCliBin(args);
    const res = await commandOutput(args, { executable: CLI_BIN });
    assert.deepEqual(
      { status: res.status, stdout: res.stdout, stderr: res.stderr },
      { status, stdout, stderr },
    );
    return res;
  };

  const baseDir = path.join(temp, 'assets');
  fs.cpSync(path.join(REPO_ROOT, 'docs/showcase/assets'), baseDir, {
    recursive: true,
  });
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
    assert.deepEqual(
      check.result.products.map((p: { kind: string }) => p.kind),
      [kind],
    );
    const build = run('build', input);
    assert.equal(build.ok, true);
    const id = check.result.products[0].entry.entryName;
    assert.equal(
      verifyCurrent(path.join(baseDir, 'dist', id, 'build')).bundleHash,
      build.result.bundleHash,
    );
    hashes.set(kind, build.result.bundleHash);
    fs.unlinkSync(unrelated);
  }

  // Import boundary, missing relative import (no host path leak), BOM rejection, CRLF parity, case-sensitivity & invalid ancestor.
  const pouch = path.join(baseDir, 'sprites/seed_pouch.ashfox');
  const orig = fs.readFileSync(pouch, 'utf8');
  const pointer = fs.readFileSync(path.join(baseDir, 'dist/seed_pouch/build/current.json'));
  fs.writeFileSync(
    pouch,
    orig.replace('sprite seed_pouch {', 'sprite seed_pouch { import "../../outside.ashfox" as o;'),
  );
  assert.equal(run('build', pouch).ok, false);
  assert.deepEqual(
    fs.readFileSync(path.join(baseDir, 'dist/seed_pouch/build/current.json')),
    pointer,
  );

  fs.writeFileSync(
    pouch,
    orig.replace(
      'sprite seed_pouch {',
      'sprite seed_pouch { import "./missing_blade.ashfox" as m;',
    ),
  );
  const missing = await compare('check', pouch, '--json');
  assert.equal(missing.status, 1);
  const diag = JSON.parse(missing.stdout).diagnostics[0];
  assert.equal(diag.code, 'source.import');
  assert.equal(diag.message.includes(temp), false);

  fs.writeFileSync(pouch, '\uFEFF' + orig);
  assert.equal(run('check', pouch).ok, false);
  fs.writeFileSync(pouch, orig.replace(/\n/g, '\r\n'));
  assert.equal(run('build', pouch).result.bundleHash, hashes.get('sprite'));
  fs.writeFileSync(pouch, orig);
  assert.equal(run('check', path.join(baseDir, 'module/quay/quay.ashfox')).ok, false);

  const gate = path.join(baseDir, 'structures/kiln_hall.ashfox');
  const gateSrc = fs.readFileSync(gate, 'utf8');
  fs.writeFileSync(gate, gateSrc.replace('../module/quay/quay', '../module/quay/Quay'));
  assert.equal(run('check', gate).ok, false);
  fs.writeFileSync(gate, gateSrc);
  assert.equal(run('check', gate).ok, true);

  fs.writeFileSync(path.join(temp, '.ashfoxworkspace'), '{}');
  assert.equal(run('check', pouch).ok, false);
  console.log(
    'standalone native model/sprite/sound: deterministic build, import boundary & policy precedence ok',
  );
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
