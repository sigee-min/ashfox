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
import { prepareCompilationSnapshot } from '../../../../packages/engine-core/src/project/workspace/graph';
import {
  assetSource,
  workspaceFixture,
} from '../../../../packages/engine-core/tests/project/workspace/fixtures';

const source = assetSource('main');
const packageRoot = 'assets/models';
const normalPath = `${packageRoot}/main.ashfox`;
const baseline = workspaceFixture([{ path: normalPath, source }], {
  root: packageRoot,
});
const config: DirectoryWorkspace = {
  format: 'ashfox-workspace',
  version: 1,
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
const withTmp = <T>(prefix: string, fn: (root: string) => T): T => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
const write = (root: string, rel: string, content: string): void => {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

// 1. Source, glob, and delivery path policies across length/Unicode/special-char boundaries.
const sharedPaths = [
  [normalPath, true],
  [lengthPath(240), true],
  [lengthPath(241), false],
  [lengthPath(240).replace('aa', '\u{1F680}'), true],
  [lengthPath(241).replace('aa', '\u{1F680}'), false],
  [`${packageRoot}/caf\u00e9.ashfox`, true],
  [`${packageRoot}/cafe\u0301.ashfox`, false],
] as const;

for (const [candidate, valid] of [
  ...sharedPaths,
  [`${packageRoot}/two words.ashfox`, false],
  [`${packageRoot}/hash#name.ashfox`, false],
] as const) {
  const file: DirectoryFile = { path: candidate, source };
  const candidateConfig = configurationFor(candidate);
  const configuration = JSON.stringify(candidateConfig);
  assert.equal(isSourcePath(candidate), valid, candidate);
  if (valid) {
    assert.equal(
      prepareCompilationSnapshot(
        workspaceFixture([file], {
          root: packageRoot,
          entries: [{ name: 'main', path: candidate.slice(packageRoot.length + 1) }],
        }),
      ).ok,
      true,
    );
    assert.equal(declaredFiles(candidateConfig, [file]).get(candidate), file);
    assert.equal(makeTransientSnapshot(configuration, [file]).files[0], file);
  } else {
    const read = prepareCompilationSnapshot({
      ...baseline,
      files: [{ ...file, source: '' }],
    });
    assert.ok(!read.ok && read.diagnostics[0]?.code === 'workspace.contract.path');
    assert.throws(() => readDirectoryWorkspace(configuration));
    assert.throws(() => declaredFiles(candidateConfig, [file]));
    assert.throws(() => makeTransientSnapshot(configuration, [file]));
  }
  withTmp('ashfox-path-policy-', (root) => {
    const input = path.join(root, '.ashfoxworkspace');
    write(root, normalPath, source);
    write(root, '.ashfoxworkspace', JSON.stringify(config));
    write(root, candidate, source);
    if (valid) {
      assert.ok(
        readSingleSnapshot(path.join(root, candidate)).files.some((f) => f.path === candidate),
      );
      write(root, '.ashfoxworkspace', JSON.stringify(configurationFor(candidate)));
      if (candidate !== normalPath) fs.unlinkSync(path.join(root, normalPath));
      assert.ok(readSnapshot(input).files.some((f) => f.path === candidate));
    } else {
      assert.throws(() => readSingleSnapshot(path.join(root, candidate)), {
        code: 'source.path',
        message: candidate,
      });
      assert.throws(() => readSnapshot(input), {
        code: 'source.path',
        message: candidate,
      });
    }
  });
}

// Standalone stdlib walks count full logical prefix (240 ok, 241 rejected).
for (const length of [240, 241]) {
  withTmp('ashfox-path-std-', (stdRoot) => {
    const prefix = 'library/std/test/';
    const candidate = prefix + 'a'.repeat(length - prefix.length - '.ashfox'.length) + '.ashfox';
    write(stdRoot, candidate, 'ashfox 1\nmodule test {}');
    if (length === 240) assert.equal(collectLocalStdOverrides(stdRoot).entries.size, 1);
    else
      assert.throws(() => collectLocalStdOverrides(stdRoot), {
        code: 'source.path',
        message: candidate,
      });
  });
}

// Oversized NFD rejected at length ceiling before normalization.
const overLengthNfd = lengthPath(241).replace('aa', 'e\u0301');
const overRead = prepareCompilationSnapshot({
  ...baseline,
  files: [{ path: overLengthNfd, source }],
});
assert.ok(!overRead.ok && /at most 240 code units/.test(overRead.diagnostics[0]?.message ?? ''));
assert.ok(
  !isSourcePath(overLengthNfd) && !isSourceGlob(overLengthNfd) && !isDeliveryPath(overLengthNfd),
);

const checkGlob = (glob: string, valid: boolean) => {
  assert.equal(isSourceGlob(glob), valid, glob);
  const doc = JSON.stringify({ ...config, ignore: [glob] });
  if (valid) assert.deepEqual(readDirectoryWorkspace(doc).ignore, [glob]);
  else assert.throws(() => readDirectoryWorkspace(doc));
};
const checkDelivery = (delivery: string, valid: boolean) => {
  assert.equal(isDeliveryPath(delivery), valid, delivery);
  const doc = JSON.stringify({ ...config, build: { directory: delivery } });
  const pack = createPackBuilder('test', [], []);
  if (valid) {
    assert.equal(readDirectoryWorkspace(doc).build.directory, delivery);
    assert.equal(pack.add(delivery, new Uint8Array([1])), delivery);
  } else {
    assert.throws(() => readDirectoryWorkspace(doc));
    assert.throws(() => pack.add(delivery, new Uint8Array([1])), {
      code: 'pack.collision',
    });
  }
};
for (const [candidate, valid] of sharedPaths) {
  checkGlob(candidate.replace('assets/', 'output/'), valid);
  checkDelivery(candidate.replace('assets/', 'output/'), valid);
}
checkGlob('output/**/part?.ashfox', true);
checkDelivery('output/**/part?.ashfox', false);
for (const literal of ['output/two words.png', 'output/a#b%20.png']) {
  checkDelivery(literal, true);
  checkGlob(literal, false);
}
for (const invalid of ['output//part.png', 'output/con.png', 'output/end. ']) {
  checkDelivery(invalid, false);
  checkGlob(invalid, false);
}
for (const policy of [isSourcePath, isSourceGlob, isDeliveryPath]) {
  assert.equal(policy('output/bad\uD800.png'), false);
  assert.equal(policy(null), false);
}

// 2. Host I/O safety: symlinks, non-source traversal, and dot-prefixed contained paths.
withTmp('ashfox-path-host-', (root) => {
  const input = path.join(root, '.ashfoxworkspace');
  write(root, '.ashfoxworkspace', JSON.stringify(config));
  write(root, normalPath, source);
  write(root, 'library/std/test/module.ashfox', 'ashfox 1\nmodule module {}');
  const target = contained(root, normalPath);
  assert.doesNotThrow(() => noLinks(target));
  assert.doesNotThrow(() => assertExactPathCase(root, normalPath, 'source.path'));

  const initial = readSnapshot(input);
  write(root, 'assets/models/read me.md', 'doc');
  write(root, 'notes folder/unselected.ashfox', 'ignored');
  assert.deepEqual(readSnapshot(input).files, initial.files);

  const badSource = 'assets/models/bad folder/main.ashfox';
  write(root, badSource, source);
  assert.throws(() => readSnapshot(input), {
    code: 'source.path',
    message: badSource,
  });
  fs.unlinkSync(path.join(root, badSource));

  const stdLink = 'library/std/test/linked note.md';
  fs.symlinkSync(target, path.join(root, stdLink));
  assert.throws(() => noLinks(path.join(root, stdLink)), {
    code: 'path.symlink',
  });
  assert.throws(() => collectLocalStdOverrides(root), {
    code: 'source.symlink',
    message: stdLink,
  });
  assert.throws(() => readSnapshot(input), {
    code: 'source.symlink',
    message: stdLink,
  });
  fs.unlinkSync(path.join(root, stdLink));

  for (const valid of ['..build', '..assets/item.glb', '...a/..nested.glb']) {
    assert.equal(isDeliveryPath(valid), true);
    assert.equal(contained(root, valid), path.resolve(root, valid));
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
  write(root, '..build/stale.txt', 'derived');
  write(root, '.ashfoxworkspace', JSON.stringify({ ...config, build: { directory: '..build' } }));
  const dotSnap = readSnapshot(input);
  assert.ok(
    dotSnap.files.some((f) => f.path === normalPath) &&
      !dotSnap.files.some((f) => f.path.startsWith('..build')),
  );
});

// 3. Delivery path with spaces publishes and verifies cleanly.
const assertDeliveryRebuild = async (): Promise<void> => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-delivery-')));
  try {
    const input = path.join(root, '.ashfoxworkspace');
    const delivery = 'build output/models';
    fs.mkdirSync(path.join(root, 'assets/sprites'), { recursive: true });
    fs.copyFileSync(
      path.resolve(__dirname, '../../../../docs/showcase/assets/sprites/seed_pouch.ashfox'),
      path.join(root, 'assets/sprites/seed_pouch.ashfox'),
    );
    write(
      root,
      '.ashfoxworkspace',
      JSON.stringify({
        ...config,
        packages: [
          {
            ...config.packages[0]!,
            root: 'assets/sprites',
            manifest: {
              ...config.packages[0]!.manifest,
              entries: [{ name: 'seed_pouch', path: 'seed_pouch.ashfox' }],
            },
          },
        ],
        build: { directory: delivery },
        exports: [
          {
            name: 'seed_pouch',
            entry: {
              packageName: config.packages[0]!.name,
              entryName: 'seed_pouch',
            },
            format: 'png',
            directory: 'build output/sprites',
          },
        ],
      }),
    );
    const snapshot = readSnapshot(input);
    const built = await compileNodeBundle(snapshot, 'path-policy-test', undefined, {
      noCache: true,
    });
    await withOutputLocks(snapshot, async () => publishBundle(snapshot, built));
    assert.equal(verifyCurrent(path.join(root, delivery)).bundleHash, built.bundleHash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

assertDeliveryRebuild()
  .then(() => process.stdout.write('pathpolicy: source, glob and delivery policy parity passed\n'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
