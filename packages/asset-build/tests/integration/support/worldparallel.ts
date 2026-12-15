import { worldInputs } from '../../../../../packages/engine-core/tests/support/parallelVale';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import { compileWorld, publishReadonly, type WorldGltfBundle } from '@ashfox/engine-core';
import type { Snapshot } from '../../../../../packages/asset-build/src/bundle/contract';
import { resolveStdLibraryFiles } from '../../../../../packages/asset-build/src/node/stdlib';
export const PARALLEL_JOBS = String(os.availableParallelism());

export const sha256 = (data: Uint8Array | string): string =>
  crypto
    .createHash('sha256')
    .update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
    .digest('hex');

export const assertBundlesBitIdentical = (
  expected: WorldGltfBundle,
  actual: WorldGltfBundle,
  label: string,
): void => {
  assert.equal(actual.chunks.length, expected.chunks.length, `${label}: chunk count`);
  assert.equal(
    sha256(actual.manifestJson),
    sha256(expected.manifestJson),
    `${label}: manifest sha256`,
  );
  assert.equal(
    sha256(actual.horizonGlbBytes),
    sha256(expected.horizonGlbBytes),
    `${label}: horizon sha256`,
  );
  assert.equal(
    actual.canopyGlbBytes ? sha256(actual.canopyGlbBytes) : '',
    expected.canopyGlbBytes ? sha256(expected.canopyGlbBytes) : '',
    `${label}: canopy sha256`,
  );
  assert.deepEqual(
    actual.textures.map((t) => [t.path, sha256(t.bytes)]),
    expected.textures.map((t) => [t.path, sha256(t.bytes)]),
    `${label}: shared terrain textures`,
  );
  for (let i = 0; i < expected.chunks.length; i += 1) {
    const a = expected.chunks[i]!;
    const b = actual.chunks[i]!;
    assert.equal(b.cx, a.cx, `${label}: chunk[${i}] cx`);
    assert.equal(b.cz, a.cz, `${label}: chunk[${i}] cz`);
    assert.equal(sha256(b.glbBytes), sha256(a.glbBytes), `${label}: ${a.glbPath} sha256`);
    assert.equal(
      sha256(b.heightBinBytes),
      sha256(a.heightBinBytes),
      `${label}: ${a.heightBinPath} sha256`,
    );
    assert.equal(sha256(b.navBinBytes), sha256(a.navBinBytes), `${label}: ${a.navBinPath} sha256`);
    assert.deepEqual(b.subBinBytes, a.subBinBytes, `${label}: ${a.subBinPath} bytes`);
    assert.equal(sha256(b.metaJson), sha256(a.metaJson), `${label}: ${a.metaPath} sha256`);
  }
};

export const makeWorldSnapshot = (...args: Parameters<typeof worldInputs>): Snapshot => {
  const inputs = worldInputs(...args);
  return {
    ...inputs,
    input: '.ashfoxworkspace',
    root: os.tmpdir(),
    files: resolveStdLibraryFiles(inputs.files),
    hash: '',
  };
};
export const withOffsetVoxels = (product: ReturnType<typeof compileWorld>): typeof product => ({
  ...product,
  structures: Object.fromEntries(
    Object.entries(product.structures ?? {}).map(([key, ref]) => {
      assert.ok(ref.grid);
      const voxels = new Int32Array(ref.grid.voxels.length + 3).subarray(3);
      voxels.set(ref.grid.voxels);
      return [key, { ...ref, grid: { ...ref.grid, voxels: publishReadonly(voxels) } }];
    }),
  ),
});
