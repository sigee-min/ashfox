import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureProduct,
} from '../../src/index';
import { parseGlb } from '../support/glb';
import { canonicalJsonString } from '../../src/canonicalJson';
import { compileModelGlbBytes } from '../../src/export/targets/gltf/exporter';
import { canonicalTextureBytes } from '../../src/export/bundle';
import type { TextureAsset } from '../../src/model';
import { sha256ByteDigest, sha256Digest } from '../../src/provenance/digest';
import { publishReadonly } from '../../src/readonlyBuffer';
import { testCameraResolver } from '../support/camera';
import { registerTest } from '../support/pending';
import { testStructureSource } from '../support/structuresource';
import { binaryFiles, exportProject } from './fixture';

const relativePosix = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const compileStructure = (source: string, filePath: string): StructureProduct => {
  const units = new Map([[filePath, parseStructureSource(source, filePath)]]);
  return compileStructureUnits(testStructureCatalog, filePath, units, {}, relativePosix);
};

// Multi-layer structure (K >= 2 materials: opaque stone + translucent glass + cutout bars).
const MULTI_LAYER_SOURCE = `ashfox 1
structure keep {
  size = (6b, 6b, 6b);
  palette {
    stone = stone_bricks;
    glass = glass;
    oak = oak_planks;
  }
  box { from = (0b, 0b, 0b); to = (5b, 0b, 5b); block = stone; }
  box { from = (0b, 1b, 0b); to = (5b, 4b, 0b); block = stone; }
  box { from = (0b, 1b, 5b); to = (5b, 4b, 5b); block = oak; }
  box { from = (2b, 2b, 0b); to = (3b, 3b, 0b); block = glass; }
}`;

const structure = compileStructure(MULTI_LAYER_SOURCE, 'keep.ashfox');
assert.ok(structure.bakedMesh.batches.length >= 2, 'fixture must span >= 2 material batches');
assert.ok(structure.lodLevels, 'fixture must include LOD levels');

// 1. Base & LOD GLB finalization are deterministic and omit buffers when binary is empty.
const noLod = buildStructureGlbBytes(structure, { includeLods: false });
assert.ok(parseGlb(noLod).binBytes.byteLength > 0);
const withLod = buildStructureGlbBytes(structure, { includeLods: true });
assert.ok(withLod.byteLength >= noLod.byteLength);
assert.equal(Buffer.from(withLod).subarray(0, 4).toString('utf8'), 'glTF');
assert.equal(
  Buffer.compare(withLod, buildStructureGlbBytes(structure, { includeLods: true })),
  0,
  'GLB bytes must be deterministic',
);
const emptyStructure: StructureProduct = {
  ...structure,
  bakedMesh: { ...structure.bakedMesh, batches: [], textures: {}, mergedQuadCount: 0 },
  lodLevels: undefined,
};
const emptyParsed = parseGlb<{ buffers?: unknown }>(
  buildStructureGlbBytes(emptyStructure, { includeLods: false }),
);
assert.equal(emptyParsed.binBytes.byteLength, 0);
assert.equal(emptyParsed.doc.buffers, undefined);

const verifyBakedSnapshot = async () => {
  const source = { ...testStructureSource('keep') };
  const resolved = testCameraResolver().resolve('structure', 1, {});
  const camera = { ...resolved, exposure: { ...resolved.exposure } };
  const options = { camera, includeLods: true };
  const product = {
    ...structure,
    document: { ...structure.document },
    playableMeta: {
      ...structure.playableMeta,
      navigation: { ...structure.playableMeta.navigation },
    },
  };
  const expected = await exportStructureGltfResolved(product, 'keep', source, options);
  const pending = exportStructureGltfResolved(product, 'keep', source, options);
  // Mutate in the same turn, before the compression continuation can resume.
  Object.assign(source, testStructureSource('replacement'), {
    packageName: 'other',
  });
  camera.exposure.exposureEv = 2;
  options.camera = { ...camera, fov: camera.fov + 1 };
  product.document.revision = 'later';
  product.playableMeta.navigation.walkableCellCount += 1;
  const actual = await pending;
  assert.equal(actual.lineage.closureHash, expected.lineage.closureHash);
  assert.deepEqual(actual, expected);
};

const verifyDigestBoundary = async () => {
  const guarded = {
    ...structure,
    get bakedMesh(): StructureProduct['bakedMesh'] {
      throw new Error('Geometry accessed before digest validation');
    },
  };
  for (const closureHash of ['sha256:abc', 'sha256:' + 'A'.repeat(64)]) {
    const source = {
      ...testStructureSource('keep'),
      closureHash: closureHash as `sha256:${string}`,
    };
    await assert.rejects(
      exportStructureGltfResolved(guarded, 'keep', source),
      /Structure closureHash/,
    );
  }
};

// Structure bucket texture isolation, detached PBR map snapshots, and hash integrity.
const verifyBucketAndDetachedMaps = async (): Promise<void> => {
  const { document } = exportProject();
  const base = Object.values(document.textures)[0]!;
  const makeTex = (id: string, bucket: string, background: string): TextureAsset => {
    const asset = {
      ...base,
      id,
      name: bucket,
      raster: { background, backgroundAlpha: 255, canvasDetails: [] },
    };
    const bytes = canonicalTextureBytes(document, asset);
    return {
      ...asset,
      source: {
        bucket,
        key: 'same.png',
        contentType: 'image/png',
        contentHash: sha256ByteDigest(bytes),
        byteLength: bytes.length,
      },
    };
  };
  const exportTextures = (...textures: TextureAsset[]) =>
    exportStructureGltfResolved(
      { ...document, textures: Object.fromEntries(textures.map((t) => [t.id, t])) },
      'bucket',
      testStructureSource('bucket'),
    );
  const checkImages = (data: Uint8Array, textures: TextureAsset[]): void => {
    const { doc, binBytes } = parseGlb(data);
    for (const asset of textures) {
      const image = doc.images?.find((entry) => entry.name === asset.name);
      assert.ok(image, asset.name);
      const view = doc.bufferViews[image.bufferView!]!;
      const start = view.byteOffset ?? 0;
      assert.equal(
        sha256ByteDigest(binBytes.subarray(start, start + view.byteLength)),
        asset.source.contentHash,
      );
    }
  };
  const asset = makeTex(base.id, 'maps', '#ff0000');
  const { width, height } = asset;
  const rgba = new Uint8Array(width * height * 4).fill(128);
  const other = new Uint8Array(rgba.length).fill(200);
  const normal = { width, height, rgba: publishReadonly(rgba) };
  const pbr = {
    roughness: 0.5,
    metallic: 0,
    normal,
    metallicRoughness: { ...normal, rgba: publishReadonly(other) },
  };
  const input = {
    ...document,
    textures: {
      [asset.id]: { ...asset, pbr },
      alias: { ...asset, id: 'alias', name: 'alias', pbr: { ...pbr, normal: { ...normal } } },
    },
  };
  const expectedHash = sha256Digest(canonicalJsonString(input));
  const expected = await compileModelGlbBytes(input, { includeLods: true });
  const original = globalThis.Uint8Array;
  const tracked = new WeakSet<Uint8Array>([rgba, other]);
  let copied = 0;
  globalThis.Uint8Array = new Proxy(original, {
    construct(target, args) {
      const result = Reflect.construct(target, args) as Uint8Array;
      if (tracked.has(args[0])) {
        copied += result.byteLength;
        tracked.add(result);
      }
      return result;
    },
  });
  try {
    const pendingExport = exportStructureGltfResolved(
      input,
      'bucket',
      testStructureSource('bucket'),
    );
    rgba.fill(0);
    other.fill(0);
    asset.source.key = 'changed';
    const bundle = await pendingExport;
    assert.equal(copied, rgba.byteLength + other.byteLength);
    assert.equal(bundle.lineage.productHash, expectedHash);
    assert.deepEqual(binaryFiles(bundle)[0]!.data, expected);
  } finally {
    globalThis.Uint8Array = original;
  }
  asset.source.key = 'same.png';
  normal.rgba = publishReadonly(rgba.subarray(1));
  await assert.rejects(
    exportStructureGltfResolved(input, 'bucket', testStructureSource('bucket')),
    {
      name: 'ProjectExportError',
      message:
        /^Structure document snapshot failed\..*\.pbr\.normal\.rgba length must equal width \* height \* 4\./,
    },
  );

  const red = makeTex(base.id, 'red', '#ff0000');
  const blue: TextureAsset = {
    ...makeTex('blue_atlas', 'blue', '#0000ff'),
    sampling: red.sampling === 'nearest' ? 'linear' : 'nearest',
  };
  assert.notEqual(red.source.contentHash, blue.source.contentHash);
  for (const order of [
    [red, blue],
    [blue, red],
  ]) {
    const model = binaryFiles(await exportTextures(...order)).find((f) => f.role === 'model');
    assert.ok(model);
    checkImages(model.data, order);
  }
  const conflict = { ...blue, source: { ...blue.source, bucket: 'red' } };
  await assert.rejects(exportTextures(red, conflict), /Conflicting.*red\/same.png/);
  const alias = { ...red, id: blue.id, name: blue.name, sampling: blue.sampling };
  checkImages(binaryFiles(await exportTextures(red, alias))[0]!.data, [red, alias]);
  const sibling = { ...conflict, source: { ...conflict.source, key: 'other.png' } };
  checkImages(binaryFiles(await exportTextures(red, sibling))[0]!.data, [red, sibling]);
  const corrupt = { ...blue, source: { ...blue.source, contentHash: red.source.contentHash } };
  await assert.rejects(exportTextures(red, corrupt), {
    code: 'blob.content_hash_mismatch',
    assetId: blue.id,
  });
};

registerTest(
  Promise.all([verifyBakedSnapshot(), verifyDigestBoundary(), verifyBucketAndDetachedMaps()]),
);
