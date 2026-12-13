import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import type { ExportAdaptedDocument } from '../../src/export/adapter';
import { createExportBundle, verifyExportBundleLineage } from '../../src/export/pipeline/bundle';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/exporter';
import { canonicalTextureBytes } from '../../src/export/texture';
import { type BinaryExportFile, type ExportBundle } from '../../src/export/contract';
import type { TextureAsset } from '../../src/model';
import { encodeCanonicalPngSummary } from '../../src/textures/textureRecipe/png';
import { rasterizeTextureSpec } from '../../src/textures/textureRecipe/raster';

import { adaptProjectForExport } from '../../src/export/adapter';
import { createTextureCopy, minecraftTextureBinding } from '../../src/export/minecraft';
import { binaryFiles, exportProject } from './fixture';

const project = exportProject();

const assemble = (
  document: ExportAdaptedDocument,
  files: Parameters<typeof createExportBundle>[3]['files'],
): ExportBundle =>
  createExportBundle(
    document,
    project.build,
    [],
    {
      target: { id: document.formatProfile.id, version: 'test' },
      rootPath: 'test',
      entrypoints: [],
      files,
    },
    analyzeProjectAnimationCapabilities(document, document.formatProfile.id),
  );

const digest = (data: Uint8Array): string =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`;

// Track only full PNG slices; unrelated raster, compression and digest work is not counted.
const trackPngCopies = (run: () => ExportBundle) => {
  const copies: Uint8Array[] = [];
  const slice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function (start?: number, end?: number) {
    const result = slice.call(this, start, end);
    if (
      result.byteLength === this.byteLength &&
      this[0] === 0x89 &&
      this[1] === 0x50 &&
      this[2] === 0x4e &&
      this[3] === 0x47
    ) {
      copies.push(result);
    }
    return result;
  };
  try {
    return { bundle: run(), copies };
  } finally {
    Uint8Array.prototype.slice = slice;
  }
};

// 1. Bedrock layout omits assets/<namespace>/ prefix
{
  const bedrockDoc = adaptProjectForExport(project.document, {
    target: 'bedrock',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const texture = Object.values(bedrockDoc.textures)[0]!;
  const file = createTextureCopy(bedrockDoc, texture, 'bedrock');
  assert.equal(file.kind, 'owned-png');
  assert.equal(file.role, 'texture');
  assert.equal(
    file.path,
    `textures/${texture.minecraft!.resource.path}.${texture.minecraft!.extension}`,
  );
  assert.equal(file.contentType, 'image/png');
  const bundle = assemble(bedrockDoc, [file]);
  assert.ok(binaryFiles(bundle)[0]!.data.byteLength > 0);
  assert.ok(verifyExportBundleLineage(bundle));
}

// 2. Java / GeckoLib5 layout uses assets/<namespace>/textures/<path>.<ext>
{
  const javaDoc = adaptProjectForExport(project.document, {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const texture = Object.values(javaDoc.textures)[0]!;
  const expectedPath = `assets/${texture.minecraft!.resource.namespace}/textures/${texture.minecraft!.resource.path}.${texture.minecraft!.extension}`;
  const explicitJava = createTextureCopy(javaDoc, texture, 'java');
  const defaultJava = createTextureCopy(javaDoc, texture);
  assert.equal(explicitJava.kind, 'owned-png');
  assert.equal(explicitJava.path, expectedPath);
  assert.equal(defaultJava.path, expectedPath);
  assert.equal(minecraftTextureBinding(texture), texture.minecraft);
}

// 3. Blob-copy branch is preserved for external rasterless textures
{
  const javaDoc = adaptProjectForExport(project.document, {
    target: 'geckolib5',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const baseTexture = Object.values(javaDoc.textures)[0]!;
  const externalTexture = { ...baseTexture, raster: undefined };
  const file = createTextureCopy(javaDoc, externalTexture, 'java');
  assert.equal(file.kind, 'blob-copy');
  assert.equal(file.role, 'texture');
  assert.equal(file.source, baseTexture.source);
}

// 4. Missing Minecraft binding throws an explicit error
{
  const glbDoc = adaptProjectForExport(project.document, {
    target: 'glb',
    modelPath: 'wolf',
  });
  const texture = Object.values(glbDoc.textures)[0]!;
  assert.throws(
    () => minecraftTextureBinding(texture),
    new RegExp(`Texture "${texture.id}" has no Minecraft binding\\.`),
  );
  assert.throws(
    () => createTextureCopy(glbDoc, texture, 'bedrock'),
    new RegExp(`Texture "${texture.id}" has no Minecraft binding\\.`),
  );
}

// 5. Transfer the encoder's cache-detached bytes exactly once; published bytes
// cannot contaminate the cache, an independent export, or a repeated handoff.
{
  const document = adaptProjectForExport(project.document, {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const texture = Object.values(document.textures)[0]!;
  const expected = digest(canonicalTextureBytes(document, texture));
  const { bundle, copies } = trackPngCopies(() =>
    assemble(document, [createTextureCopy(document, texture)]),
  );
  const published = binaryFiles(bundle)[0]!;
  assert.equal(copies.length, 1, 'only the encoder cache-detachment slice is needed');
  assert.equal(published.data === copies[0], true, 'bundle adopts the exact returned array');
  assert.equal(digest(published.data), expected);
  assert.ok(verifyExportBundleLineage(bundle));

  const next = createTextureCopy(document, texture);
  assert.equal('data' in next, false, 'the internal handoff never exposes raw bytes');
  const independent = assemble(document, [next]);
  const independentData = binaryFiles(independent)[0]!.data;
  assert.notEqual(independentData.buffer, published.data.buffer);
  published.data[0] ^= 0xff;
  assert.equal(verifyExportBundleLineage(bundle), false);
  assert.ok(verifyExportBundleLineage(independent));
  assert.equal(digest(independentData), expected);
  assert.equal(digest(canonicalTextureBytes(document, texture)), expected);
  assert.throws(() => assemble(document, [next]), /already been transferred/u);

  // The same PNG presented as a raw caller-owned record is still snapshotted.
  const callerBytes = canonicalTextureBytes(document, texture);
  const callerFile: BinaryExportFile = { ...published, data: callerBytes };
  const callerBundle = assemble(document, [{ ...callerFile, textureBinding: texture.minecraft! }]);
  const stored = binaryFiles(callerBundle)[0]!;
  assert.notEqual(stored.data.buffer, callerBytes.buffer);
  callerBytes[0] ^= 0xff;
  assert.equal(digest(stored.data), expected);
  assert.ok(verifyExportBundleLineage(callerBundle));

  // A lineage mismatch must fail before an owned file can enter a bundle.
  assert.throws(
    () =>
      createTextureCopy(document, {
        ...texture,
        source: { ...texture.source, contentHash: 'wrong' },
      }),
    /failed canonical PNG lineage validation/u,
  );
  assert.throws(
    () =>
      createTextureCopy(document, {
        ...texture,
        source: { ...texture.source, byteLength: 0 },
      }),
    /failed canonical PNG lineage validation/u,
  );
}

const largeTexture = (base: TextureAsset): TextureAsset => {
  const width = 128;
  const height = 128;
  let state = 0x12345678;
  const raster = {
    background: '#000000',
    backgroundAlpha: 255,
    canvasDetails: Array.from({ length: width * height }, (_, index) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return {
        id: `large_pixel_${index}`,
        color: `#${(state & 0xffffff).toString(16).padStart(6, '0')}`,
        alpha: 255,
        x: index % width,
        y: Math.floor(index / width),
        width: 1,
        height: 1,
      };
    }),
  };
  const summary = encodeCanonicalPngSummary(rasterizeTextureSpec(width, height, raster));
  assert.ok(summary.byteLength > 32 * 1024, 'fixture must exercise a large PNG payload');
  return {
    ...base,
    id: 'zz_large',
    name: 'large',
    width,
    height,
    raster,
    source: { ...base.source, key: 'large.png', ...summary },
  };
};

// 6. The real Java block exporter emits multiple files in canonical order with
// no second PNG-sized allocation, preserving all byte lengths and lineage.
{
  const base = Object.values(project.document.textures)[0]!;
  const large = largeTexture(base);
  const document = adaptProjectForExport(
    {
      ...project.document,
      textures: { [large.id]: large, [base.id]: base },
    },
    { target: 'java_block', namespace: 'ashfox', modelPath: 'wolf' },
  );
  const { bundle, copies } = trackPngCopies(() =>
    exportMinecraftJavaBlock(document, project.build),
  );
  const files = binaryFiles(bundle);
  assert.equal(files.length, 2);
  assert.equal(copies.length, 2, 'one cache-detachment slice per emitted PNG');
  assert.deepEqual(
    bundle.files.map((file) => file.path),
    [
      'pack.mcmeta',
      'assets/ashfox/blockstates/wolf.json',
      'assets/ashfox/models/block/wolf.json',
      'assets/ashfox/items/wolf.json',
      'assets/ashfox/textures/block/ashfox/wolf.png',
      'assets/ashfox/textures/block/ashfox/wolf_zz_large.png',
      'ashfox-lineage.json',
    ],
  );
  assert.deepEqual(
    bundle.lineage.files.map((file) => file.path),
    bundle.files.slice(0, -1).map((file) => file.path),
  );
  for (const [index, texture] of [base, large].entries()) {
    const file = files[index]!;
    assert.equal(file.data === copies[index], true, `PNG ${index} was copied after encoding`);
    assert.equal(file.data.byteLength, texture.source.byteLength);
    assert.equal(digest(file.data), texture.source.contentHash);
    assert.equal(bundle.lineage.textures[index]?.path, file.path);
    assert.equal(bundle.lineage.textures[index]?.pngSha256, texture.source.contentHash);
    assert.equal(bundle.lineage.textures[index]?.byteLength, texture.source.byteLength);
  }
  assert.ok(verifyExportBundleLineage(bundle));
}

// 7. A late path conflict must leave every payload available for a corrected batch.
for (const conflict of ['model.bin', 'ashfox-lineage.json']) {
  const document = adaptProjectForExport(project.document, {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const png = createTextureCopy(document, Object.values(document.textures)[0]!);
  assert.equal(png.kind, 'owned-png');
  let payloadReads = 0;
  const binary = (path: string): BinaryExportFile => {
    const data = new Uint8Array(256 * 1024);
    return {
      kind: 'binary',
      role: 'buffer',
      contentType: 'application/octet-stream',
      path,
      get data() {
        payloadReads++;
        return data;
      },
    };
  };
  const model = binary('model.bin');
  const extra = binary(conflict);
  assert.throws(
    () => assemble(document, [model, png, extra]),
    /Export content paths must be unique/u,
  );
  assert.equal(payloadReads, 0);

  let reads = 0;
  const corrected = Object.defineProperty(extra, 'path', {
    get() {
      return ++reads === 1 ? 'extra.bin' : conflict;
    },
  });
  const retry = assemble(document, [model, png, corrected]);
  assert.equal(reads, 1);
  assert.equal(payloadReads, 2);
  assert.deepEqual(
    retry.lineage.files.map((file) => file.path),
    ['model.bin', png.path, 'extra.bin'],
  );
  assert.ok(verifyExportBundleLineage(retry));
  assert.throws(() => assemble(document, [png]), /already been transferred/u);
}
