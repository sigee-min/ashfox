import assert from 'node:assert/strict';
import type { MetadataByKind } from '../../../../packages/asset-build/src/bundle/contract';
import {
  validateBuildEntry,
  type BlobLayout,
} from '../../../../packages/asset-build/src/node/cacheSchema';
import { verifyCatalogAsset } from '../../../../packages/asset-build/src/node/verifyAssets';

type StructureMetadata = MetadataByKind['structure'];
const zeroCounts: StructureMetadata = {
  size: [2, 3, 4],
  blockCount: 0,
  interiorCells: 0,
  zoneCount: 0,
  lightCount: 0,
  interactableCount: 0,
};
const populatedCounts: StructureMetadata = {
  ...zeroCounts,
  blockCount: 16,
  interiorCells: 3,
  zoneCount: 2,
  lightCount: 1,
  interactableCount: 4,
};
const sprite: MetadataByKind['sprite'] = { width: 64, height: 64, profile: 'item' };
const file = { path: 'assets/hut/hut.nbt', sha256: 'a'.repeat(64), byteLength: 1 };
const base = { id: 'hut', directory: 'dist/hut', files: [file] };
const verify = (kind: unknown, metadata: unknown) =>
  verifyCatalogAsset(
    process.cwd(),
    { ...base, kind, metadata },
    new Map([[file.path, file]]),
    new Set(),
    [],
    new Map(),
  );

const rawCache = {
  productKind: 'structure',
  targets: [{ targetName: 'hut', files: [{ path: 'hut.nbt', byteCount: 1, sha256: file.sha256 }] }],
};
const blobs: BlobLayout = {
  count: 1,
  byteLength: () => 1,
  readBlobs: () => [Uint8Array.of(1)],
};
const validateStructure = validateBuildEntry(
  'structure',
  [{ name: 'hut', format: 'java_structure' }],
  (entry, _target, files) => entry.productKind === 'structure' && files.has('hut.nbt'),
);
for (const metadata of [zeroCounts, populatedCounts]) {
  const verified = verify('structure', metadata);
  assert.equal(verified.kind, 'structure');
  assert.deepEqual(verified.metadata, metadata);
  assert.equal(validateStructure({ ...rawCache, metadata }, blobs), true);
}
const { zoneCount, lightCount, interactableCount, ...legacyBase } = populatedCounts;
for (const metadata of [
  legacyBase,
  { ...legacyBase, zoneCount },
  { ...legacyBase, zoneCount, lightCount },
  { ...legacyBase, lightCount, interactableCount },
  { ...populatedCounts, zoneCount: -1 },
  { ...populatedCounts, lightCount: 1.5 },
  { ...populatedCounts, interactableCount: Number.MAX_SAFE_INTEGER + 1 },
  { ...populatedCounts, extra: 0 },
  sprite,
]) {
  assert.throws(() => verify('structure', metadata), { code: 'output.integrity' });
  assert.equal(validateStructure({ ...rawCache, metadata }, blobs), false);
}
assert.throws(() => verify('model', sprite), { code: 'output.integrity' });
assert.throws(() => verify('sprite', populatedCounts), { code: 'output.integrity' });
assert.throws(() => verify('unknown', { variants: [] }), { code: 'output.integrity' });
