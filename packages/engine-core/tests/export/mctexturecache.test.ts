import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';

import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import { adaptProjectForExport, type ExportAdaptedDocument } from '../../src/export/adapter';
import type { BinaryExportFile, ExportBundle } from '../../src/export/contract';
import { createTextureCopy, minecraftTextureBinding } from '../../src/export/minecraft';
import { createExportBundle } from '../../src/export/pipeline/bundle';
import { sealCanonicalTextureRaster, type TextureAsset } from '../../src/model';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { exportGeckoLib5 } from '../../src/export/targets/geckolib5/exporter';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/pack';
import { canonicalTextureBytes } from '../../src/export/texture';
import { deepFreeze } from '../../src/immutable';
import { encodeCanonicalPngSummary } from '../../src/textures/textureRecipe/png';
import { rasterizeTextureSpec } from '../../src/textures/textureRecipe/raster';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { binaryFiles, exportProject } from './fixture';

// Multi-target inline Minecraft exports reuse canonical rasterization and PNG
// encoding across dialects/aliases while preserving snapshot isolation and lineage.
{
  const composition: typeof import('../../src/textures/textureRecipe/composition') = require('../../src/textures/textureRecipe/composition');
  const pngDeflate: typeof import('../../src/textures/textureRecipe/pngDeflate') = require('../../src/textures/textureRecipe/pngDeflate');
  const composeSpy = mock.fn(composition.composeTextureRaster);
  const deflateSpy = mock.fn(pngDeflate.zlibDeflateFixed);
  const mocks = [
    mock.getter(composition, 'composeTextureRaster', () => composeSpy),
    mock.getter(pngDeflate, 'zlibDeflateFixed', () => deflateSpy),
  ];
  try {
    const sealed = exportProject(
      VALID_ASSET_SOURCE.replace('#a83a1f', '#2a7f62'),
      'multi-target-cache',
    );
    const textureCount = Object.keys(sealed.document.textures).length;

    // Compiler-owned canonical rasters hit the cache across all Minecraft targets.
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();
    const ownedBedrock = exportMinecraftBedrock(
      sealed.document,
      {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf',
      },
      sealed.build,
    );
    const ownedGecko = exportGeckoLib5(
      sealed.document,
      {
        target: 'geckolib5',
        namespace: 'ashfox',
        modelPath: 'wolf',
      },
      sealed.build,
    );
    const ownedJava = exportMinecraftJavaBlock(
      sealed.document,
      {
        target: 'java_block',
        namespace: 'ashfox',
        modelPath: 'wolf',
      },
      sealed.build,
    );
    assert.equal(composeSpy.mock.callCount(), 0, 'compiler-owned rasters skip re-rasterization');
    assert.equal(deflateSpy.mock.callCount(), 0, 'compiler-owned rasters skip PNG deflate');
    for (const bundle of [ownedBedrock, ownedGecko, ownedJava]) {
      assert.equal(bundle.lineage.textures.length, textureCount);
    }

    // A cold sealed raster encodes once, then hits across all targets.
    const coldDoc = structuredClone(sealed.document);
    for (const tex of Object.values(coldDoc.textures))
      tex.raster = sealCanonicalTextureRaster(tex.raster!);
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();
    const bedrock = exportMinecraftBedrock(
      coldDoc,
      {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf',
      },
      sealed.build,
    );
    assert.equal(composeSpy.mock.callCount(), textureCount, 'cold bedrock rasterizes once');
    assert.ok(deflateSpy.mock.callCount() >= textureCount, 'cold bedrock deflates once');
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();

    const bedrockAlias = exportMinecraftBedrock(
      coldDoc,
      {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf_alias',
      },
      sealed.build,
    );
    const gecko = exportGeckoLib5(
      coldDoc,
      {
        target: 'geckolib5',
        namespace: 'ashfox',
        modelPath: 'wolf',
      },
      sealed.build,
    );
    const java = exportMinecraftJavaBlock(
      coldDoc,
      {
        target: 'java_block',
        namespace: 'ashfox',
        modelPath: 'wolf',
      },
      sealed.build,
    );
    assert.equal(composeSpy.mock.callCount(), 0, 'warm Minecraft targets skip rasterization');
    assert.equal(deflateSpy.mock.callCount(), 0, 'warm Minecraft targets skip PNG deflate');

    const [coldPng] = binaryFiles(bedrock);
    for (const [bundle, prefix] of [
      [bedrockAlias, 'textures/entity/wolf_alias.png'],
      [gecko, 'assets/ashfox/textures/entity/wolf.png'],
      [java, 'assets/ashfox/textures/block/ashfox/wolf.png'],
    ] as const) {
      const [warmPng] = binaryFiles(bundle);
      assert.ok(coldPng && warmPng);
      assert.equal(warmPng.path, prefix);
      assert.equal(Buffer.compare(warmPng.data, coldPng.data), 0);
      assert.notEqual(warmPng.data.buffer, coldPng.data.buffer);
    }

    // Modified source input never reuses stale texture bytes.
    const modified = exportProject(
      VALID_ASSET_SOURCE.replace('#a83a1f', '#5b4fb3'),
      'multi-target-modified',
    );
    const modifiedDoc = structuredClone(modified.document);
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();
    const modifiedBedrock = exportMinecraftBedrock(
      modifiedDoc,
      {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf',
      },
      modified.build,
    );
    assert.equal(composeSpy.mock.callCount(), textureCount, 'modified source rasterizes fresh');
    assert.ok(deflateSpy.mock.callCount() >= textureCount, 'modified source deflates fresh');
    assert.notEqual(Buffer.compare(binaryFiles(modifiedBedrock)[0]!.data, coldPng!.data), 0);
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();

    // Tampered source hash on an already-cached immutable raster still fails lineage.
    const adapter = { target: 'bedrock', namespace: 'ashfox', modelPath: 'wolf_bad' } as const;
    const [tid, tex] = Object.entries(coldDoc.textures)[0]!;
    assert.throws(
      () =>
        exportMinecraftBedrock(
          {
            ...coldDoc,
            textures: {
              ...coldDoc.textures,
              [tid]: { ...tex, source: { ...tex.source, contentHash: 'sha256:0' } },
            },
          },
          adapter,
          sealed.build,
        ),
      /failed canonical PNG lineage validation/u,
    );
    assert.equal(composeSpy.mock.callCount(), 0);
    assert.equal(deflateSpy.mock.callCount(), 0);

    // Foreign deeply-frozen plain raster is also defensively copied on every export
    // and never admitted to zero-copy reuse.
    const foreignFrozen = deepFreeze(structuredClone(tex.raster!));
    const foreignFrozenDoc = {
      ...coldDoc,
      textures: {
        ...coldDoc.textures,
        [tid]: { ...tex, raster: foreignFrozen },
      },
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      composeSpy.mock.resetCalls();
      deflateSpy.mock.resetCalls();
      const foreignBundle = exportMinecraftBedrock(foreignFrozenDoc, adapter, sealed.build);
      assert.equal(
        composeSpy.mock.callCount(),
        1,
        'foreign frozen plain raster must not be zero-copy cached across exports',
      );
      assert.equal(Buffer.compare(binaryFiles(foreignBundle)[0]!.data, coldPng!.data), 0);
    }

    // Partially frozen raster (mutable child) is deep-copied and never reuses stale bytes.
    const mutableDetail = { ...tex.raster!.canvasDetails[0]! };
    const partialRaster = Object.freeze({
      ...tex.raster!,
      canvasDetails: [mutableDetail],
    });
    const partialSummary = encodeCanonicalPngSummary(
      rasterizeTextureSpec(tex.width, tex.height, partialRaster),
    );
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();
    const firstPartial = exportMinecraftBedrock(
      {
        ...coldDoc,
        textures: {
          ...coldDoc.textures,
          [tid]: { ...tex, raster: partialRaster, source: { ...tex.source, ...partialSummary } },
        },
      },
      adapter,
      sealed.build,
    );
    assert.equal(composeSpy.mock.callCount(), 1, 'mutable child rasterizes fresh');
    mutableDetail.color = mutableDetail.color === '#ff0000' ? '#00ff00' : '#ff0000';
    const changedSummary = encodeCanonicalPngSummary(
      rasterizeTextureSpec(tex.width, tex.height, partialRaster),
    );
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();
    const secondPartial = exportMinecraftBedrock(
      {
        ...coldDoc,
        textures: {
          ...coldDoc.textures,
          [tid]: { ...tex, raster: partialRaster, source: { ...tex.source, ...changedSummary } },
        },
      },
      adapter,
      sealed.build,
    );
    assert.equal(composeSpy.mock.callCount(), 1, 'mutated raster re-rasterizes');
    assert.ok(deflateSpy.mock.callCount() >= 1, 'mutated raster re-deflates');
    assert.notEqual(
      Buffer.compare(binaryFiles(firstPartial)[0]!.data, binaryFiles(secondPartial)[0]!.data),
      0,
    );
  } finally {
    mocks.forEach((getter) => getter.mock.restore());
  }
}

// Minecraft texture copy layout, zero-extra-copy transfer, lineage validation, and conflict retry.
const testMinecraftTextureCopy = (): void => {
  const proj = exportProject();
  const assemble = (
    document: ExportAdaptedDocument,
    files: Parameters<typeof createExportBundle>[3]['files'],
  ): ExportBundle =>
    createExportBundle(
      document,
      proj.build,
      [],
      {
        target: { id: document.formatProfile.id, version: 'test' },
        rootPath: 'test',
        entrypoints: [],
        files,
      },
      analyzeProjectAnimationCapabilities(document, document.formatProfile.id),
    );
  const sha = (data: Uint8Array) => `sha256:${createHash('sha256').update(data).digest('hex')}`;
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

  const bedrockDoc = adaptProjectForExport(proj.document, {
    target: 'bedrock',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const bTex = Object.values(bedrockDoc.textures)[0]!;
  const bFile = createTextureCopy(bedrockDoc, bTex, 'bedrock');
  assert.equal(bFile.kind, 'owned-png');
  assert.equal(bFile.role, 'texture');
  assert.equal(
    bFile.path,
    `textures/${bTex.minecraft!.resource.path}.${bTex.minecraft!.extension}`,
  );
  assert.equal(bFile.contentType, 'image/png');
  assert.ok(binaryFiles(assemble(bedrockDoc, [bFile]))[0]!.data.byteLength > 0);

  const javaDoc = adaptProjectForExport(proj.document, {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const jTex = Object.values(javaDoc.textures)[0]!;
  const expectedPath = `assets/${jTex.minecraft!.resource.namespace}/textures/${jTex.minecraft!.resource.path}.${jTex.minecraft!.extension}`;
  assert.equal(createTextureCopy(javaDoc, jTex, 'java').path, expectedPath);
  assert.equal(createTextureCopy(javaDoc, jTex).path, expectedPath);
  assert.equal(minecraftTextureBinding(jTex), jTex.minecraft);

  const geckoDoc = adaptProjectForExport(proj.document, {
    target: 'geckolib5',
    namespace: 'ashfox',
    modelPath: 'wolf',
  });
  const gTex = Object.values(geckoDoc.textures)[0]!;
  const extFile = createTextureCopy(geckoDoc, { ...gTex, raster: undefined }, 'java');
  assert.equal(extFile.kind, 'blob-copy');
  assert.equal(extFile.source, gTex.source);

  const glbDoc = adaptProjectForExport(proj.document, { target: 'glb', modelPath: 'wolf' });
  const glbTex = Object.values(glbDoc.textures)[0]!;
  assert.throws(
    () => minecraftTextureBinding(glbTex),
    new RegExp(`Texture "${glbTex.id}" has no Minecraft binding\\.`),
  );
  assert.throws(
    () => createTextureCopy(glbDoc, glbTex, 'bedrock'),
    new RegExp(`Texture "${glbTex.id}" has no Minecraft binding\\.`),
  );

  const expected = sha(canonicalTextureBytes(javaDoc, jTex));
  const { bundle, copies } = trackPngCopies(() =>
    assemble(javaDoc, [createTextureCopy(javaDoc, jTex)]),
  );
  const published = binaryFiles(bundle)[0]!;
  assert.equal(copies.length, 1);
  assert.equal(published.data === copies[0], true);
  assert.equal(sha(published.data), expected);

  const next = createTextureCopy(javaDoc, jTex);
  assert.equal('data' in next, false);
  const independentData = binaryFiles(assemble(javaDoc, [next]))[0]!.data;
  assert.notEqual(independentData.buffer, published.data.buffer);
  published.data[0] ^= 0xff;
  assert.equal(sha(independentData), expected);
  assert.equal(sha(canonicalTextureBytes(javaDoc, jTex)), expected);
  assert.throws(() => assemble(javaDoc, [next]), /already been transferred/u);

  const callerBytes = canonicalTextureBytes(javaDoc, jTex);
  const stored = binaryFiles(
    assemble(javaDoc, [{ ...published, data: callerBytes, textureBinding: jTex.minecraft! }]),
  )[0]!;
  assert.notEqual(stored.data.buffer, callerBytes.buffer);
  callerBytes[0] ^= 0xff;
  assert.equal(sha(stored.data), expected);
  assert.throws(
    () => createTextureCopy(javaDoc, { ...jTex, source: { ...jTex.source, contentHash: 'wrong' } }),
    /failed canonical PNG lineage validation/u,
  );
  assert.throws(
    () => createTextureCopy(javaDoc, { ...jTex, source: { ...jTex.source, byteLength: 0 } }),
    /failed canonical PNG lineage validation/u,
  );

  const baseTex = Object.values(proj.document.textures)[0]!;
  let state = 0x12345678;
  const largeRaster = {
    background: '#000000',
    backgroundAlpha: 255,
    canvasDetails: Array.from({ length: 128 * 128 }, (_, index) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return {
        id: `large_pixel_${index}`,
        color: `#${(state & 0xffffff).toString(16).padStart(6, '0')}`,
        alpha: 255,
        x: index % 128,
        y: Math.floor(index / 128),
        width: 1,
        height: 1,
      };
    }),
  };
  const largeSummary = encodeCanonicalPngSummary(rasterizeTextureSpec(128, 128, largeRaster));
  assert.ok(largeSummary.byteLength > 32 * 1024);
  const largeTex: TextureAsset = {
    ...baseTex,
    id: 'zz_large',
    name: 'large',
    width: 128,
    height: 128,
    raster: largeRaster,
    source: { ...baseTex.source, key: 'large.png', ...largeSummary },
  };
  const multi = trackPngCopies(() =>
    exportMinecraftJavaBlock(
      { ...proj.document, textures: { [largeTex.id]: largeTex, [baseTex.id]: baseTex } },
      { target: 'java_block', namespace: 'ashfox', modelPath: 'wolf' },
      proj.build,
    ),
  );
  const multiFiles = binaryFiles(multi.bundle);
  assert.equal(multiFiles.length, 2);
  assert.equal(multi.copies.length, 2);
  assert.deepEqual(
    multi.bundle.files.map((f) => f.path),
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
  for (const [i, t] of [baseTex, largeTex].entries()) {
    assert.equal(multiFiles[i]!.data === multi.copies[i], true);
    assert.equal(multiFiles[i]!.data.byteLength, t.source.byteLength);
    assert.equal(sha(multiFiles[i]!.data), t.source.contentHash);
    assert.equal(multi.bundle.lineage.textures[i]?.pngSha256, t.source.contentHash);
  }

  for (const conflict of ['model.bin', 'ashfox-lineage.json']) {
    const png = createTextureCopy(javaDoc, jTex);
    let payloadReads = 0;
    const bin = (p: string): BinaryExportFile => {
      const data = new Uint8Array(256 * 1024);
      return {
        kind: 'binary',
        role: 'buffer',
        contentType: 'application/octet-stream',
        path: p,
        get data() {
          payloadReads++;
          return data;
        },
      };
    };
    const model = bin('model.bin');
    const extra = bin(conflict);
    assert.throws(
      () => assemble(javaDoc, [model, png, extra]),
      /Export content paths must be unique/u,
    );
    assert.equal(payloadReads, 0);
    let reads = 0;
    const corrected = Object.defineProperty(extra, 'path', {
      get() {
        return ++reads === 1 ? 'extra.bin' : conflict;
      },
    });
    const retry = assemble(javaDoc, [model, png, corrected]);
    assert.equal(reads, 1);
    assert.equal(payloadReads, 2);
    assert.deepEqual(
      retry.lineage.files.map((f) => f.path),
      ['model.bin', png.path, 'extra.bin'],
    );
    assert.throws(() => assemble(javaDoc, [png]), /already been transferred/u);
  }
};
testMinecraftTextureCopy();
