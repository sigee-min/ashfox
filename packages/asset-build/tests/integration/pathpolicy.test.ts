import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isDeliveryPath,
  isSourceGlob,
  isSourcePath,
  type DirectoryWorkspace,
} from '@ashfox/engine-core';
import {
  compileNodeBundle,
  publishBundle,
  readSnapshot,
  verifyCurrent,
  withOutputLocks,
} from '@ashfox/asset-build';

import {
  assertExactPathCase,
  contained,
  noLinks,
} from '../../../../packages/asset-build/src/node/paths';
import {
  assetSource,
  workspaceFixture,
} from '../../../../packages/engine-core/tests/project/workspace/fixtures';

const source = assetSource('main');
const packageRoot = 'assets/models';
const normalPath = `${packageRoot}/main.ashfox`;
const baseline = workspaceFixture([{ path: normalPath, source }], { root: packageRoot });
const config: DirectoryWorkspace = {
  libraries: [{ name: 'std' }],
  format: 'ashfox-workspace',
  version: 1,
  name: 'path_policy',
  packages: baseline.manifest.packages,
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
};
const write = (root: string, rel: string, content: string): void => {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

// 1. Source, glob, and delivery path validation boundaries.
assert.equal(isSourcePath(normalPath), true);
assert.equal(isSourcePath(`${packageRoot}/two words.ashfox`), false);
assert.equal(isSourcePath(`${packageRoot}/cafe\u0301.ashfox`), false);
for (const invalid of ['output//part.png', 'output/con.png', 'output/end. ']) {
  assert.equal(isDeliveryPath(invalid), false);
  assert.equal(isSourceGlob(invalid), false);
}
for (const policy of [isSourcePath, isSourceGlob, isDeliveryPath]) {
  assert.equal(policy('output/bad\uD800.png'), false);
  assert.equal(policy(null), false);
}

// 2. Host I/O security: symlinks, traversal escapes, and bad source paths fail closed.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-host-')));
try {
  const input = path.join(root, '.ashfoxworkspace');
  write(root, '.ashfoxworkspace', JSON.stringify(config));
  write(root, normalPath, source);
  write(root, 'library/std/test/module.ashfox', 'ashfox 1\nmodule module {}');
  const target = contained(root, normalPath);
  assert.doesNotThrow(() => noLinks(target));
  assert.doesNotThrow(() => assertExactPathCase(root, normalPath, 'source.path'));

  const badSource = 'assets/models/bad folder/main.ashfox';
  write(root, badSource, source);
  assert.throws(() => readSnapshot(input), { code: 'source.path' });
  fs.unlinkSync(path.join(root, badSource));

  const stdLink = 'library/std/test/linked note.md';
  fs.symlinkSync(target, path.join(root, stdLink));
  assert.throws(() => noLinks(path.join(root, stdLink)), { code: 'path.symlink' });
  assert.throws(() => readSnapshot(input), { code: 'source.symlink' });
  fs.unlinkSync(path.join(root, stdLink));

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
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// 3. Delivery path with spaces publishes and verifies cleanly.
(async () => {
  const deliveryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-path-del-')));
  try {
    const input = path.join(deliveryRoot, '.ashfoxworkspace');
    const delivery = 'build output/models';
    fs.mkdirSync(path.join(deliveryRoot, 'assets/sprites'), { recursive: true });
    fs.copyFileSync(
      path.resolve(__dirname, '../../../../docs/showcase/assets/sprites/seed_pouch.ashfox'),
      path.join(deliveryRoot, 'assets/sprites/seed_pouch.ashfox'),
    );
    write(
      deliveryRoot,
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
            entry: { packageName: config.packages[0]!.name, entryName: 'seed_pouch' },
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
    await withOutputLocks(snapshot, async () => publishBundle(snapshot, async () => built));
    const output = path.join(deliveryRoot, delivery);
    const before = fs.readdirSync(output).sort();
    const mirror = path.join(deliveryRoot, 'build output/sprites');
    const mirrors = fs.readdirSync(mirror).sort();
    await assert.rejects(
      withOutputLocks(snapshot, () =>
        publishBundle(snapshot, async (stage) => {
          stage('seed_pouch', built.artifacts[0]!);
          throw new Error('compiler failure');
        }),
      ),
      /compiler failure/,
    );
    assert.deepEqual(fs.readdirSync(mirror).sort(), mirrors);
    const collision = { ...built, artifacts: [built.artifacts[0]!, ...built.artifacts] };
    await assert.rejects(
      withOutputLocks(snapshot, () => publishBundle(snapshot, async () => collision)),
      {
        code: 'EEXIST',
      },
    );
    assert.deepEqual(fs.readdirSync(output).sort(), before);
    assert.equal(verifyCurrent(output).bundleHash, built.bundleHash);
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
})()
  .then(() => process.stdout.write('pathpolicy: source, glob and delivery policy parity passed\n'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
