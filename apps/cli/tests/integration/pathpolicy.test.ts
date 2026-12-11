import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  declaredFiles,
  isDeliveryPath,
  isSourceGlob,
  isSourcePath,
  readDirectoryWorkspace,
  type DirectoryFile,
  type DirectoryWorkspace,
} from '@ashfox/engine-core';
import { readSingleSnapshot, readSnapshot } from '@ashfox/asset-build';
import { makeTransientSnapshot } from '../../../../packages/asset-build/src/bundle/compile';
import { collectLocalStdOverrides } from '../../../../packages/asset-build/src/node/stdlib';
import { createPackBuilder } from '../../../../packages/asset-build/src/packs/builder';
import {
  assertExactPathCase,
  contained,
  noLinks,
} from '../../../../packages/asset-build/src/node/paths';
import { readAuthoredAssetWorkspace } from '../../../../packages/engine-core/src/project/workspace/reader';
import {
  assetSource,
  workspaceFixture,
} from '../../../../packages/engine-core/tests/project/workspace/fixtures';

const source = assetSource('main');
const packageRoot = 'assets/models';
const normalPath = `${packageRoot}/main.ashfox`;
const baseline = workspaceFixture([{ path: normalPath, source }], { root: packageRoot });
const config: DirectoryWorkspace = {
  format: 'ashfox-workspace',
  version: 2,
  name: 'path_policy',
  packages: baseline.manifest.packages,
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
};
const configurationFor = (candidate: string): DirectoryWorkspace => ({
  ...config,
  packages: [
    {
      ...config.packages[0]!,
      manifest: {
        ...config.packages[0]!.manifest,
        entries: [{ name: 'main', path: candidate.slice(packageRoot.length + 1) }],
      },
    },
  ],
});

const lengthPath = (length: number): string =>
  `${packageRoot}/${'a'.repeat(length - packageRoot.length - '/.ashfox'.length)}.ashfox`;

const assertSourceReaders = (candidate: string, valid: boolean): void => {
  const file: DirectoryFile = { path: candidate, source };
  const candidateConfig = configurationFor(candidate);
  const configuration = JSON.stringify(candidateConfig);
  assert.equal(isSourcePath(candidate), valid, candidate);
  if (valid) {
    const workspace = workspaceFixture([file], {
      root: packageRoot,
      entries: [{ name: 'main', path: candidate.slice(packageRoot.length + 1) }],
    });
    assert.equal(readAuthoredAssetWorkspace(workspace).ok, true, candidate);
    assert.ok(readDirectoryWorkspace(configuration));
    assert.equal(declaredFiles(candidateConfig, [file]).get(candidate), file);
    assert.equal(makeTransientSnapshot(configuration, [file]).files[0], file);
  } else {
    // Even when the source text is malformed, the path diagnostic comes first.
    const read = readAuthoredAssetWorkspace({
      ...baseline,
      files: [{ ...file, source: '' }],
    });
    assert.ok(!read.ok);
    assert.equal(read.diagnostics[0]?.code, 'workspace.contract.path');
    assert.throws(() => readDirectoryWorkspace(configuration));
    assert.throws(() => declaredFiles(candidateConfig, [file]));
    assert.throws(() => makeTransientSnapshot(configuration, [file]));
  }
};

const assertNodeScan = (candidate: string, valid: boolean): void => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-policy-')));
  try {
    const input = path.join(root, '.ashfoxworkspace');
    fs.mkdirSync(path.join(root, packageRoot), { recursive: true });
    fs.writeFileSync(path.join(root, normalPath), source);
    fs.writeFileSync(input, JSON.stringify(config));
    fs.writeFileSync(path.join(root, candidate), source);
    if (valid) {
      assert.ok(
        readSingleSnapshot(path.join(root, candidate)).files.some(
          (file) => file.path === candidate,
        ),
      );
      fs.writeFileSync(input, JSON.stringify(configurationFor(candidate)));
      if (candidate !== normalPath) fs.unlinkSync(path.join(root, normalPath));
      assert.ok(readSnapshot(input).files.some((file) => file.path === candidate));
    } else {
      assert.throws(() => readSingleSnapshot(path.join(root, candidate)), {
        code: 'source.path',
        message: candidate,
      });
      assert.throws(() => readSnapshot(input), { code: 'source.path', message: candidate });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const sharedPaths = [
  [normalPath, true],
  [lengthPath(239), true],
  [lengthPath(240), true],
  [lengthPath(241), false],
  [lengthPath(240).replace('aa', '\u{1F680}'), true],
  [lengthPath(241).replace('aa', '\u{1F680}'), false],
  [`${packageRoot}/caf\u00e9.ashfox`, true],
  [`${packageRoot}/cafe\u0301.ashfox`, false],
] as const;
const paths = [
  ...sharedPaths,
  [`${packageRoot}/two words.ashfox`, false],
  [`${packageRoot}/hash#name.ashfox`, false],
] as const;
for (const [candidate, valid] of paths) {
  assertSourceReaders(candidate, valid);
  assertNodeScan(candidate, valid);
}

// Standalone stdlib walks must count the full logical prefix, not only their
// directory-relative suffix, even when no workspace scanner observes the walk.
for (const length of [240, 241]) {
  const stdRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-std-')));
  const prefix = 'library/std/test/';
  const candidate = prefix + 'a'.repeat(length - prefix.length - '.ashfox'.length) + '.ashfox';
  try {
    fs.mkdirSync(path.join(stdRoot, prefix), { recursive: true });
    fs.writeFileSync(path.join(stdRoot, candidate), 'ashfox 1\nmodule test {}');
    if (length === 240) assert.equal(collectLocalStdOverrides(stdRoot).entries.size, 1);
    else
      assert.throws(() => collectLocalStdOverrides(stdRoot), {
        code: 'source.path',
        message: candidate,
      });
  } finally {
    fs.rmSync(stdRoot, { recursive: true, force: true });
  }
}

// Oversized text is rejected at the length ceiling before Unicode scanning or
// normalization; the reader must not allocate a normalized oversized path.
const overLengthNfd = lengthPath(241).replace('aa', 'e\u0301');
const overLengthRead = readAuthoredAssetWorkspace({
  ...baseline,
  files: [{ path: overLengthNfd, source }],
});
assert.ok(!overLengthRead.ok);
assert.equal(overLengthRead.diagnostics[0]?.code, 'workspace.contract.path');
assert.match(overLengthRead.diagnostics[0]?.message ?? '', /at most 240 code units/);
assert.equal(isSourcePath(overLengthNfd), false);
assert.equal(isSourceGlob(overLengthNfd), false);
assert.equal(isDeliveryPath(overLengthNfd), false);

const assertGlob = (glob: string, valid: boolean): void => {
  assert.equal(isSourceGlob(glob), valid, glob);
  const document = JSON.stringify({ ...config, ignore: [glob] });
  if (valid) assert.deepEqual(readDirectoryWorkspace(document).ignore, [glob]);
  else assert.throws(() => readDirectoryWorkspace(document));
};
const assertDelivery = (delivery: string, valid: boolean): void => {
  assert.equal(isDeliveryPath(delivery), valid, delivery);
  const document = JSON.stringify({ ...config, build: { directory: delivery } });
  const pack = createPackBuilder('test', [], []);
  const bytes = new Uint8Array([1]);
  if (valid) {
    assert.equal(readDirectoryWorkspace(document).build.directory, delivery);
    assert.equal(pack.add(delivery, bytes), delivery);
  } else {
    assert.throws(() => readDirectoryWorkspace(document));
    assert.throws(() => pack.add(delivery, bytes), { code: 'pack.collision' });
  }
};

for (const [candidate, valid] of sharedPaths) {
  assertGlob(candidate.replace('assets/', 'output/'), valid);
  assertDelivery(candidate.replace('assets/', 'output/'), valid);
}
// Star/question-mark are metacharacters only in globs. Internal spaces and
// URL characters are permitted in delivery names, but never in source paths.
const wildcard = 'output/**/part?.ashfox';
assertGlob(wildcard, true);
assertDelivery(wildcard, false);
assert.equal(isSourcePath(wildcard), false);
for (const literal of ['output/two words.png', 'output/a#b%20.png']) {
  assertDelivery(literal, true);
  assertGlob(literal, false);
  assert.equal(isSourcePath(literal), false);
}
for (const invalid of ['output//part.png', 'output/con.png', 'output/end. ']) {
  assertDelivery(invalid, false);
  assertGlob(invalid, false);
  assert.equal(isSourcePath(invalid), false);
}
for (const policy of [isSourcePath, isSourceGlob, isDeliveryPath]) {
  assert.equal(policy('output/bad\uD800.png'), false);
  assert.equal(policy(null), false);
}

// The policy is runtime-neutral; host I/O safety remains a separate guard.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-host-')));
try {
  const target = contained(root, normalPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
  assert.doesNotThrow(() => noLinks(target));
  assert.doesNotThrow(() => assertExactPathCase(root, normalPath, 'source.path'));
  fs.symlinkSync(target, path.join(root, 'linked.ashfox'), 'file');
  assert.throws(() => noLinks(path.join(root, 'linked.ashfox')), { code: 'path.symlink' });
  fs.writeFileSync(path.join(root, '.ashfoxworkspace'), JSON.stringify(config));
  assert.throws(() => readSnapshot(path.join(root, '.ashfoxworkspace')), {
    code: 'source.symlink',
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

process.stdout.write('pathpolicy: source, glob and delivery policy parity passed\n');
