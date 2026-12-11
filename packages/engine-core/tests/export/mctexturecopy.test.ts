import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';

import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import type { ExportAdaptedDocument } from '../../src/export/adapter';
import { createExportBundle, verifyExportBundleLineage } from '../../src/export/pipeline/bundle';
import { snapshotSealedDocument } from '../../src/export/pipeline/dataSnapshot';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { exportGeckoLib5 } from '../../src/export/targets/geckolib5/exporter';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/exporter';
import { canonicalTextureBytes } from '../../src/export/texture';
import {
  ProjectExportError,
  type BinaryExportFile,
  type ExportBundle,
} from '../../src/export/contract';
import type { TextureAsset } from '../../src/model';
import { encodeCanonicalPngSummary } from '../../src/textures/textureRecipe/png';
import { rasterizeTextureSpec } from '../../src/textures/textureRecipe/raster';

import { adaptProjectForExport } from '../../src/export/adapter';
import { createTextureCopy, minecraftTextureBinding } from '../../src/export/minecraft';
import { deepFreeze } from '../../src/immutable';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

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

const binaryFiles = (bundle: ExportBundle): BinaryExportFile[] =>
  bundle.files.filter((file): file is BinaryExportFile => file.kind === 'binary');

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
  const callerBundle = assemble(document, [callerFile]);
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

// 7. Multi-target inline Minecraft exports reuse canonical rasterization and PNG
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
      adaptProjectForExport(sealed.document, {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf',
      }),
      sealed.build,
    );
    const ownedGecko = exportGeckoLib5(
      adaptProjectForExport(sealed.document, {
        target: 'geckolib5',
        namespace: 'ashfox',
        modelPath: 'wolf',
      }),
      sealed.build,
    );
    const ownedJava = exportMinecraftJavaBlock(
      adaptProjectForExport(sealed.document, {
        target: 'java_block',
        namespace: 'ashfox',
        modelPath: 'wolf',
      }),
      sealed.build,
    );
    assert.equal(composeSpy.mock.callCount(), 0, 'compiler-owned rasters skip re-rasterization');
    assert.equal(deflateSpy.mock.callCount(), 0, 'compiler-owned rasters skip PNG deflate');
    for (const bundle of [ownedBedrock, ownedGecko, ownedJava]) {
      assert.ok(verifyExportBundleLineage(bundle));
    }

    // A cold snapshot-owned document rasterizes once, then hits across all targets.
    const coldDoc = snapshotSealedDocument(
      structuredClone(sealed.document),
      'document',
      'Snapshot failed.',
    );
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();
    const bedrock = exportMinecraftBedrock(
      adaptProjectForExport(coldDoc, {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf',
      }),
      sealed.build,
    );
    assert.equal(composeSpy.mock.callCount(), textureCount, 'cold bedrock rasterizes once');
    assert.ok(deflateSpy.mock.callCount() >= textureCount, 'cold bedrock deflates once');
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();

    const bedrockAlias = exportMinecraftBedrock(
      adaptProjectForExport(coldDoc, {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf_alias',
      }),
      sealed.build,
    );
    const gecko = exportGeckoLib5(
      adaptProjectForExport(coldDoc, {
        target: 'geckolib5',
        namespace: 'ashfox',
        modelPath: 'wolf',
      }),
      sealed.build,
    );
    const java = exportMinecraftJavaBlock(
      adaptProjectForExport(coldDoc, {
        target: 'java_block',
        namespace: 'ashfox',
        modelPath: 'wolf',
      }),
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
      assert.ok(verifyExportBundleLineage(bundle));
    }

    // Modified source input never reuses stale texture bytes.
    const modified = exportProject(
      VALID_ASSET_SOURCE.replace('#a83a1f', '#5b4fb3'),
      'multi-target-modified',
    );
    const modifiedDoc = snapshotSealedDocument(
      structuredClone(modified.document),
      'document',
      'Snapshot failed.',
    );
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();
    const modifiedBedrock = exportMinecraftBedrock(
      adaptProjectForExport(modifiedDoc, {
        target: 'bedrock',
        namespace: 'ashfox',
        modelPath: 'wolf',
      }),
      modified.build,
    );
    assert.equal(composeSpy.mock.callCount(), textureCount, 'modified source rasterizes fresh');
    assert.ok(deflateSpy.mock.callCount() >= textureCount, 'modified source deflates fresh');
    assert.notEqual(Buffer.compare(binaryFiles(modifiedBedrock)[0]!.data, coldPng!.data), 0);
    composeSpy.mock.resetCalls();
    deflateSpy.mock.resetCalls();

    // Tampered source hash on an already-cached immutable raster still fails lineage.
    const tamperedDoc = adaptProjectForExport(coldDoc, {
      target: 'bedrock',
      namespace: 'ashfox',
      modelPath: 'wolf_bad',
    });
    const [tid, tex] = Object.entries(tamperedDoc.textures)[0]!;
    assert.throws(
      () =>
        exportMinecraftBedrock(
          {
            ...tamperedDoc,
            textures: {
              ...tamperedDoc.textures,
              [tid]: { ...tex, source: { ...tex.source, contentHash: 'sha256:0' } },
            },
          },
          sealed.build,
        ),
      /failed canonical PNG lineage validation/u,
    );
    assert.equal(composeSpy.mock.callCount(), 0);
    assert.equal(deflateSpy.mock.callCount(), 0);

    // Foreign frozen Proxy raster must be defensively descriptor-copied on every
    // export so caller-controlled traps never enter the sealed snapshot or cache.
    let proxyGetReads = 0;
    const proxyTarget = deepFreeze(structuredClone(tex.raster!));
    const foreignProxy = new Proxy(proxyTarget, {
      get(target, prop, receiver) {
        proxyGetReads += 1;
        if (prop === 'background') return '#ff00ff';
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.equal(Object.isFrozen(foreignProxy), true);
    assert.equal(Object.getPrototypeOf(foreignProxy), Object.prototype);
    const proxyDoc = {
      ...tamperedDoc,
      textures: {
        ...tamperedDoc.textures,
        [tid]: { ...tex, raster: foreignProxy },
      },
    };
    const snappedProxyDoc = snapshotSealedDocument(proxyDoc, 'document', 'Snapshot failed.');
    assert.notEqual(
      snappedProxyDoc.textures[tid]!.raster,
      foreignProxy,
      'foreign frozen Proxy must be descriptor-copied, not reused',
    );
    assert.equal(proxyGetReads, 0, 'snapshot must not invoke Proxy get traps');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      composeSpy.mock.resetCalls();
      deflateSpy.mock.resetCalls();
      const proxyBundle = exportMinecraftBedrock(proxyDoc, sealed.build);
      assert.equal(
        composeSpy.mock.callCount(),
        1,
        'foreign frozen Proxy raster must be copied and rasterized fresh each time',
      );
      assert.equal(proxyGetReads, 0, 'validation and composition must never read the Proxy');
      assert.equal(Buffer.compare(binaryFiles(proxyBundle)[0]!.data, coldPng!.data), 0);
      assert.ok(verifyExportBundleLineage(proxyBundle));
    }

    // Foreign deeply-frozen plain raster is also defensively copied on every export
    // and never admitted to zero-copy reuse.
    const foreignFrozen = deepFreeze(structuredClone(tex.raster!));
    const foreignFrozenDoc = {
      ...tamperedDoc,
      textures: {
        ...tamperedDoc.textures,
        [tid]: { ...tex, raster: foreignFrozen },
      },
    };
    const snappedForeignDoc = snapshotSealedDocument(
      foreignFrozenDoc,
      'document',
      'Snapshot failed.',
    );
    assert.notEqual(
      snappedForeignDoc.textures[tid]!.raster,
      foreignFrozen,
      'foreign frozen plain raster must be descriptor-copied, not reused',
    );
    for (let attempt = 0; attempt < 2; attempt += 1) {
      composeSpy.mock.resetCalls();
      deflateSpy.mock.resetCalls();
      const foreignBundle = exportMinecraftBedrock(foreignFrozenDoc, sealed.build);
      assert.equal(
        composeSpy.mock.callCount(),
        1,
        'foreign frozen plain raster must not be zero-copy cached across exports',
      );
      assert.equal(Buffer.compare(binaryFiles(foreignBundle)[0]!.data, coldPng!.data), 0);
      assert.ok(verifyExportBundleLineage(foreignBundle));
    }

    // Frozen raster with an accessor getter must reject with zero attacker reads.
    let getterReads = 0;
    const poisonedDetail = {
      id: 'd0',
      color: '#112233',
      alpha: 255,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    };
    Object.defineProperty(poisonedDetail, 'color', {
      enumerable: true,
      get: () => {
        getterReads += 1;
        return '#112233';
      },
    });
    const poisonedRaster = Object.freeze({
      ...tex.raster!,
      canvasDetails: Object.freeze([Object.freeze(poisonedDetail)]),
    });
    assert.throws(
      () =>
        exportMinecraftBedrock(
          {
            ...tamperedDoc,
            textures: {
              ...tamperedDoc.textures,
              [tid]: { ...tex, raster: poisonedRaster },
            },
          },
          sealed.build,
        ),
      ProjectExportError,
    );
    assert.equal(getterReads, 0, 'poisoned frozen raster must reject without reading getter');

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
        ...tamperedDoc,
        textures: {
          ...tamperedDoc.textures,
          [tid]: { ...tex, raster: partialRaster, source: { ...tex.source, ...partialSummary } },
        },
      },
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
        ...tamperedDoc,
        textures: {
          ...tamperedDoc.textures,
          [tid]: { ...tex, raster: partialRaster, source: { ...tex.source, ...changedSummary } },
        },
      },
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
