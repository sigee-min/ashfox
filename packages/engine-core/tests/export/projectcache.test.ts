import assert from 'node:assert/strict';
import { snapshotAssetProject } from '../../src/export/pipeline/projectSnapshot';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

// Request a nonuniform raster explicitly. Clustered grain alone implies no PBR material.
const texturedSource = VALID_ASSET_SOURCE.replace(
  'fill = body;',
  'fill = body; roughness_variation = 0.08;',
);
const original = exportProject(texturedSource, 'sealed-export');
const first = snapshotAssetProject(original);
assert.notEqual(first.document, original.document);
assert.ok(Object.isFrozen(first.document.scene.nodes));

const rasterAlias = (document: typeof original.document) => {
  const raster = Object.values(document.textures)[0]?.pbr?.metallicRoughness;
  assert.ok(raster && raster.rgba instanceof Uint8Array);
  return new Uint8Array(raster.rgba.buffer, raster.rgba.byteOffset, 4);
};
const source = rasterAlias(original.document);
const detached = rasterAlias(first.document);
assert.notEqual(source.buffer, detached.buffer);
assert.equal(
  snapshotAssetProject(original).document,
  first.document,
  'Unchanged targets share the detached document used for PNG encoding.',
);
source[1] ^= 255;
assert.throws(() => snapshotAssetProject(original), /document do not agree/);
source[1] ^= 255;
detached[1] ^= 255;
const repaired = snapshotAssetProject(original);
assert.notEqual(repaired.document, first.document);
assert.deepEqual(rasterAlias(repaired.document), source);
assert.equal(repaired.documentDigest, first.documentDigest);

const mutable = { ...structuredClone(original), build: { ...original.build } };
const invalidHash = `sha256:${'0'.repeat(64)}` as const;
const checkMutableSnapshot = () => {
  const canonical: {
    canonicalJsonString: typeof import('../../src/canonicalJson').canonicalJsonString;
  } = require('../../src/canonicalJson');
  const serialize = canonical.canonicalJsonString;
  const inputs: unknown[] = [];
  canonical.canonicalJsonString = (value, options) => {
    inputs.push(value);
    return serialize(value, options);
  };
  try {
    const snapshot = snapshotAssetProject(mutable);
    assert.equal(snapshot.buildDigest, first.buildDigest);
    assert.equal(snapshot.documentDigest, first.documentDigest);
    for (const key of ['build', 'document'] as const) {
      assert.equal(
        inputs.filter((input) => input === snapshot[key]).length,
        1,
        `Serialize the supplied ${key} once for both comparison and hashing.`,
      );
    }
    return snapshot;
  } finally {
    canonical.canonicalJsonString = serialize;
  }
};
const mutableFirst = checkMutableSnapshot();
assert.notEqual(
  snapshotAssetProject(mutable),
  mutableFirst,
  'Mutable callers must be snapshotted again even before their first edit.',
);
mutable.build.productHash = invalidHash;
assert.throws(() => snapshotAssetProject(mutable), /build identity do not agree/);

const missingEntry = { ...original, entry: { ...original.entry, entryName: 'missing' } };
assert.throws(() => snapshotAssetProject(missingEntry), /build identity do not agree/);

const paddedTimestamp = { ...structuredClone(original), updatedAt: ` ${original.updatedAt} ` };
assert.throws(
  () => snapshotAssetProject(paddedTimestamp),
  /updatedAt values do not agree/,
  'Export requires the outer update timestamp to match the document exactly.',
);

const shallow = Object.freeze(structuredClone(original));
snapshotAssetProject(shallow);
shallow.document.scene.nodes = {};
assert.throws(
  () => snapshotAssetProject(shallow),
  /document do not agree/,
  'A shallow freeze must not authorize a changed descendant.',
);
assert.ok(Object.keys(first.document.scene.nodes).length > 0);

let selected = original.document;
const accessor = { ...original };
Object.defineProperty(accessor, 'document', { enumerable: true, get: () => selected });
Object.freeze(accessor);
snapshotAssetProject(accessor);
selected = { ...original.document, scene: { ...original.document.scene, nodes: {} } };
assert.throws(
  () => snapshotAssetProject(accessor),
  /document do not agree/,
  'Frozen accessors can change values and must never enter the immutable cache.',
);

const forged = Object.freeze({
  ...original,
  build: Object.freeze({ ...original.build, productHash: invalidHash }),
});
assert.throws(
  () => snapshotAssetProject(forged),
  /build identity do not agree/,
  'Freezing a forgery does not provide an authority certificate.',
);
console.log('immutable export reuse preserves mutable, shallow-frozen and forged authority checks');

const proxyTarget = { ...original, build: original.build };
const freezingProxy = new Proxy(proxyTarget, {
  isExtensible(target) {
    if (Reflect.isExtensible(target)) {
      target.build = Object.freeze({ ...original.build, productHash: invalidHash });
      Object.freeze(target);
    }
    return Reflect.isExtensible(target);
  },
});
assert.throws(
  () => snapshotAssetProject(freezingProxy),
  /build identity do not agree/,
  'Immutability must be established before taking the snapshot, including proxy side effects.',
);
