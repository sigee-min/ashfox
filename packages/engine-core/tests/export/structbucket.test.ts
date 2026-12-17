import assert from 'node:assert/strict';
import { exportStructureGltfResolved } from '../../src/export/targets/gltf/structure/structureGltf';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { TextureAsset } from '../../src/model';
import { publishReadonly } from '../../src/readonlyBuffer';
import { canonicalJsonString } from '../../src/canonicalJson';
import { compileModelGlbBytes } from '../../src/export/targets/gltf/exporter';
import { sha256Digest, sha256ByteDigest } from '../../src/provenance/digest';
import { testStructureSource } from '../support/structuresource';
import { binaryFiles, exportProject } from './fixture';

declare global {
  var __ashfoxEngineTestPromises: Promise<void>[] | undefined;
}

const { document } = exportProject();
const base = Object.values(document.textures)[0]!;

const texture = (id: string, bucket: string, background: string): TextureAsset => {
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
    {
      ...document,
      textures: Object.fromEntries(textures.map((t) => [t.id, t])),
    },
    'bucket',
    testStructureSource('bucket'),
  );

const checkImages = (data: Uint8Array, textures: TextureAsset[]): void => {
  const glb = Buffer.from(data);
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const {
    images,
    bufferViews,
  }: {
    images: { name: string; bufferView: number }[];
    bufferViews: { byteOffset?: number; byteLength: number }[];
  } = JSON.parse(glb.toString('utf8', 20, jsonEnd));
  for (const asset of textures) {
    const image = images.find((entry) => entry.name === asset.name);
    assert.ok(image, asset.name);
    const view = bufferViews[image.bufferView]!;
    const start = jsonEnd + 8 + (view.byteOffset ?? 0);
    assert.equal(
      sha256ByteDigest(glb.subarray(start, start + view.byteLength)),
      asset.source.contentHash,
    );
  }
};

const checkDetachedMaps = async (): Promise<void> => {
  const asset = texture(base.id, 'maps', '#ff0000');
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
  // Follow copies of copies without counting unrelated PNG and GLB allocations.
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
    const pending = exportStructureGltfResolved(input, 'bucket', testStructureSource('bucket'));
    rgba.fill(0);
    other.fill(0);
    asset.source.key = 'changed';
    const bundle = await pending;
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
};

const run = async (): Promise<void> => {
  await checkDetachedMaps();
  const red = texture(base.id, 'red', '#ff0000');
  // Different samplers keep both PNGs individually addressable in the GLB.
  const blue: TextureAsset = {
    ...texture('blue_atlas', 'blue', '#0000ff'),
    sampling: red.sampling === 'nearest' ? 'linear' : 'nearest',
  };
  assert.notEqual(red.source.contentHash, blue.source.contentHash);
  for (const order of [
    [red, blue],
    [blue, red],
  ]) {
    const bundle = await exportTextures(...order);
    const model = binaryFiles(bundle).find((file) => file.role === 'model');
    assert.ok(model);
    checkImages(model.data, order);
  }
  const conflict = { ...blue, source: { ...blue.source, bucket: 'red' } };
  await assert.rejects(exportTextures(red, conflict), /Conflicting.*red\/same.png/);
  const alias = {
    ...red,
    id: blue.id,
    name: blue.name,
    sampling: blue.sampling,
  };
  const shared = await exportTextures(red, alias);
  checkImages(binaryFiles(shared)[0]!.data, [red, alias]);
  const sibling = {
    ...conflict,
    source: { ...conflict.source, key: 'other.png' },
  };
  const separate = await exportTextures(red, sibling);
  checkImages(binaryFiles(separate)[0]!.data, [red, sibling]);
  const corrupt = {
    ...blue,
    source: { ...blue.source, contentHash: red.source.contentHash },
  };
  await assert.rejects(exportTextures(red, corrupt), {
    code: 'blob.content_hash_mismatch',
    assetId: blue.id,
  });
};

globalThis.__ashfoxEngineTestPromises?.push(run());
