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
import {
  compileNodeBundle,
  publishBundle,
  readSingleSnapshot,
  readSnapshot,
  verifyCurrent,
  withOutputLocks,
} from '@ashfox/asset-build';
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

const assertNonSourceEntries = (): void => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-traversal-')));
  try {
    const write = (relative: string, content: string): void => {
      const target = path.join(root, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const input = path.join(root, '.ashfoxworkspace');
    write('.ashfoxworkspace', JSON.stringify(config));
    write(normalPath, source);
    write('library/std/test/module.ashfox', 'ashfox 1\nmodule module {}');
    const initial = readSnapshot(input);
    const overrides = collectLocalStdOverrides(root).entries;
    assert.equal(overrides.size, 1);

    write('assets/models/read me.md', 'documentation');
    write('notes folder/read#me.md', 'documentation');
    write('notes folder/unselected.ashfox', 'not a selected source');
    write('library/std/test/read me.md', 'documentation');
    write('library/std/notes folder/read#me.md', 'documentation');
    assert.deepEqual(collectLocalStdOverrides(root).entries, overrides);
    const after = readSnapshot(input);
    assert.deepEqual(after.files, initial.files);
    assert.equal(after.hash, initial.hash);

    // Traversing a portable name does not make its descendants valid authored paths.
    const badSource = 'assets/models/bad folder/main.ashfox';
    write(badSource, source);
    assert.throws(() => readSnapshot(input), {
      code: 'source.path',
      message: badSource,
    });
    fs.unlinkSync(path.join(root, badSource));
    const badStdSource = 'library/std/test/bad folder/main.ashfox';
    write(badStdSource, source);
    assert.throws(() => collectLocalStdOverrides(root), {
      code: 'source.path',
      message: badStdSource,
    });
    assert.throws(() => readSnapshot(input), {
      code: 'source.path',
      message: badStdSource,
    });
    fs.unlinkSync(path.join(root, badStdSource));

    // Non-source symlinks remain forbidden even when their names are portable literal paths.
    const stdLink = 'library/std/test/linked note.md';
    fs.symlinkSync(path.join(root, normalPath), path.join(root, stdLink));
    assert.throws(() => collectLocalStdOverrides(root), {
      code: 'source.symlink',
      message: stdLink,
    });
    assert.throws(() => readSnapshot(input), {
      code: 'source.symlink',
      message: stdLink,
    });
    fs.unlinkSync(path.join(root, stdLink));
    const workspaceLink = 'assets/models/linked note.md';
    fs.symlinkSync(path.join(root, normalPath), path.join(root, workspaceLink));
    assert.throws(() => readSnapshot(input), {
      code: 'source.symlink',
      message: workspaceLink,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const assertDeliveryRebuild = async (): Promise<void> => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-delivery-')));
  try {
    const input = path.join(root, '.ashfoxworkspace');
    const delivery = 'build output/models';
    const spriteRoot = 'assets/sprites';
    const spriteSource = `ashfox 1
sprite main {
  import "std/sprite/item/currency" as cur;
  profile = item;
  canvas = (64px, 64px);
  circle disc { cx = 32px; cy = 32px; radius = 22px; material = cur.gold_coin; shade { form = round; model = emboss; light = top_left; contrast = 2; specular = 2; bevel_width = 4px; } }
  star emblem { cx = 32px; cy = 32px; outer_r = 12px; inner_r = 6px; points = 6; material = cur.sun_crest; shade { form = bevel; model = emboss; light = top_left; contrast = 2; specular = 2; axis = [(20px, 20px), (44px, 44px)]; } }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`;
    fs.mkdirSync(path.join(root, spriteRoot), { recursive: true });
    fs.writeFileSync(path.join(root, spriteRoot, 'main.ashfox'), spriteSource);
    fs.writeFileSync(
      input,
      JSON.stringify({
        ...config,
        packages: [{ ...config.packages[0]!, root: spriteRoot }],
        build: { directory: delivery },
        exports: [
          {
            name: 'main',
            entry: { packageName: config.packages[0]!.name, entryName: 'main' },
            format: 'png',
            directory: 'build output/sprites',
          },
        ],
      }),
    );
    const snapshot = readSnapshot(input);
    const first = await compileNodeBundle(snapshot, 'path-policy-test', undefined, {
      noCache: true,
    });
    await withOutputLocks(snapshot, async () => publishBundle(snapshot, first));
    assert.equal(verifyCurrent(path.join(root, delivery)).bundleHash, first.bundleHash);

    const rebuiltSnapshot = readSnapshot(input);
    assert.equal(rebuiltSnapshot.hash, snapshot.hash);
    assert.deepEqual(rebuiltSnapshot.files, snapshot.files);
    const rebuilt = await compileNodeBundle(rebuiltSnapshot, 'path-policy-test', undefined, {
      noCache: true,
    });
    assert.equal(rebuilt.bundleHash, first.bundleHash);
    await withOutputLocks(rebuiltSnapshot, async () => publishBundle(rebuiltSnapshot, rebuilt));
    assert.equal(verifyCurrent(path.join(root, delivery)).bundleHash, first.bundleHash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const assertContainedDotPrefixedPaths = (): void => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-contained-')));
  try {
    for (const valid of ['..build', '..assets/item.glb', '...a/..nested.glb']) {
      assert.equal(isDeliveryPath(valid), true, valid);
      assert.equal(contained(root, valid), path.resolve(root, valid), valid);
    }
    for (const escaped of [
      '..',
      '../outside',
      'a/../../outside',
      '/abs/path',
      '..assets\\item.glb',
      '..assets//item.glb',
    ]) {
      assert.throws(() => contained(root, escaped), { code: 'path.invalid' }, escaped);
    }
    const input = path.join(root, '.ashfoxworkspace');
    fs.mkdirSync(path.join(root, packageRoot), { recursive: true });
    fs.mkdirSync(path.join(root, '..build'), { recursive: true });
    fs.writeFileSync(path.join(root, normalPath), source);
    fs.writeFileSync(path.join(root, '..build', 'stale.txt'), 'derived');
    fs.writeFileSync(input, JSON.stringify({ ...config, build: { directory: '..build' } }));
    const snapshot = readSnapshot(input);
    assert.equal(snapshot.config.build.directory, '..build');
    assert.ok(snapshot.files.some((file) => file.path === normalPath));
    assert.ok(!snapshot.files.some((file) => file.path.startsWith('..build')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

assertNonSourceEntries();
assertContainedDotPrefixedPaths();
assertDeliveryRebuild()
  .then(() => process.stdout.write('pathpolicy: source, glob and delivery policy parity passed\n'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
