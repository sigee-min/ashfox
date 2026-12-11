import assert from 'node:assert/strict';
import { mock } from 'node:test';

import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { verifyExportBundleLineage } from '../../src/export/pipeline/bundle';
import { snapshotSealedDocument } from '../../src/export/pipeline/dataSnapshot';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { exportGeckoLib5 } from '../../src/export/targets/geckolib5/exporter';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/exporter';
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
