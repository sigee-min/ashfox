import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkNodeSnapshot, compileNodeBundle, type CompiledBundle } from '@ashfox/asset-build';
import { fixture } from './support/cachefixture';
import { withTempDir } from './support/workspace';

const TOOLCHAIN = 'cache-metadata-test:1';

const assertBundleParity = (actual: CompiledBundle, expected: CompiledBundle): void => {
  assert.equal(actual.bundleHash, expected.bundleHash);
  assert.equal(actual.artifacts.length, expected.artifacts.length);
  for (let i = 0; i < expected.artifacts.length; i += 1) {
    assert.equal(actual.artifacts[i]!.path, expected.artifacts[i]!.path);
    assert.equal(Buffer.compare(actual.artifacts[i]!.bytes, expected.artifacts[i]!.bytes), 0);
  }
};

const cacheFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir)
    .filter((n) => /\.(bin|json)$/u.test(n))
    .sort()
    .map((n) => path.join(dir, n));

withTempDir('ashfox-cache-meta-', async (temp) => {
  const snapshot = fixture(path.join(temp, 'workspace'), 'build');
  const buildDir = path.join(temp, 'build-cache');
  const options = {
    cacheDir: buildDir,
    sdk: ['three'] as const,
    settings: { blocks: { tilePx: 16 as const } },
  };

  // 1. Cold build populates cache; warm build hits cache with identical bytes.
  const baseline = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  const files = cacheFiles(buildDir);
  assert.ok(files.length >= 6, `expected populated cache, got ${files.length}`);
  const warm = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  assertBundleParity(warm, baseline);

  // 2. Corrupted cache files fail closed and rebuild cleanly with full parity.
  for (const file of files)
    fs.writeFileSync(file, file.endsWith('.json') ? '{"corrupt":1}' : 'BAD');
  const recovered = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  assertBundleParity(recovered, baseline);

  // 3. Check snapshot cold/warm parity and corruption recovery.
  const checkSnap = fixture(path.join(temp, 'check'), 'check');
  const checkDir = path.join(temp, 'check-cache');
  const checkBase = await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir });
  assert.deepEqual(
    await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir }),
    checkBase,
  );
  for (const file of cacheFiles(checkDir)) fs.writeFileSync(file, '{"corrupt":1}');
  assert.deepEqual(
    await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir }),
    checkBase,
  );

  console.log('disk-cache metadata: cold/warm parity and corruption recovery ok');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
