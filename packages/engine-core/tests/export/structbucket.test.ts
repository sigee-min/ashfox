import assert from 'node:assert/strict';
import { exportStructureGltfResolved } from '../../src/export/pipeline/structure';
import { canonicalTextureBytes } from '../../src/export/texture';
import type { TextureAsset } from '../../src/model';
import { sha256ByteDigest } from '../../src/provenance/digest';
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

const run = async (): Promise<void> => {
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
