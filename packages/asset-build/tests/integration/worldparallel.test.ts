import {
  parallelVale,
  SMALL_WORLD,
  readWorldSource,
  WORLD_ENTRY,
} from '../../../../packages/engine-core/tests/support/parallelVale';
import {
  testStructureCatalog,
  testBridgeProfiles,
  testStampKits,
} from '../../../../packages/engine-core/tests/support/look';
import { testSurfaces } from '../../../../packages/engine-core/tests/support/look';
import { testPropModels } from '../../../../packages/engine-core/tests/support/propbundle';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import { resolveWorldAmbience } from '../../../../packages/engine-core/src/compiler/world/ambienceDesign';
import { resolveWorldAmbient } from '../../../../packages/engine-core/src/compiler/world/ambientDesign';
import { resolveWorldWaterModule } from '../../../../packages/engine-core/src/compiler/world/waterLook';
import assert from 'node:assert/strict';
import { compileWorldBundleParallel } from '@ashfox/asset-build';
import { compileWorld, parseWorldSource } from '@ashfox/engine-core';
import {
  packWorldBuffer,
  unpackWorldFromBuffer,
} from '../../../../packages/asset-build/src/node/worldShared';
import { resolveWorldStructures } from '../../../../packages/engine-core/src/compiler/directory/world';
import {
  resolveLook,
  createPresetLookResolver,
} from '../../../../packages/engine-core/src/compiler/look/resolve';
import {
  assertBundlesBitIdentical,
  PARALLEL_JOBS,
  sha256,
  withOffsetVoxels,
} from './support/worldparallel';

// Subject: the parallel asset-build pool. CLI test workers default to ASHFOX_JOBS=1, so
// this file sets the parallel job count explicitly.
process.env.ASHFOX_JOBS = PARALLEL_JOBS;

const runTests = async (): Promise<void> => {
  const unit = parseWorldSource(parallelVale(true), WORLD_ENTRY);
  const resolved = resolveWorldStructures(testStructureCatalog, unit, WORLD_ENTRY, readWorldSource);
  const product = compileWorld(unit, {
    look: resolveLook(unit.look, WORLD_ENTRY, readWorldSource).look,
    civilProfiles: testBridgeProfiles,
    stampKits: testStampKits,
    surfaces: testSurfaces,
    cameraResolver: testCameraResolver(),
    ambient: resolveWorldAmbient(WORLD_ENTRY, readWorldSource).ambient,
    water: resolveWorldWaterModule(WORLD_ENTRY, readWorldSource).water,
    ambience: resolveWorldAmbience(WORLD_ENTRY, readWorldSource).ambience,
    structures: resolved.structures,
    trees: resolved.trees,
    models: testPropModels(),
    resolvePreset: createPresetLookResolver(WORLD_ENTRY, readWorldSource),
    file: WORLD_ENTRY,
  });
  assert.ok(product.trees?.english_oak, 'imported oak species reaches the product');
  assert.equal(product.heightfield.chunksPerAxis, 2);

  // A deliberate mask override distinguishes transport from recomputation.
  const mask = product.landUse;
  const cells = new Uint8Array(mask.cells.length + 7).subarray(7);
  cells.fill(5);
  const sealed = withOffsetVoxels({ ...product, landUse: { ...mask, cells } });
  for (const shared of [true, false]) {
    const { buffer, layout } = packWorldBuffer(sealed, shared);
    const received =
      buffer instanceof ArrayBuffer
        ? structuredClone(buffer, { transfer: [buffer] })
        : structuredClone(buffer);
    const worldKey = `land-use-roundtrip-${shared}`;
    const restored = unpackWorldFromBuffer(worldKey, received, layout);
    assert.deepEqual(restored.landUse, sealed.landUse);
    assert.deepEqual(restored.cameraViews, sealed.cameraViews);
    assert.deepEqual(restored.boulevards, sealed.boulevards);
    assert.equal(restored.landUse.cells.buffer, received, 'mask is a view over the packed bytes');
    const structures = Object.entries(restored.structures ?? {});
    assert.equal(structures.length, Object.keys(sealed.structures ?? {}).length);
    assert.ok(structures.length >= 2);
    for (const [key, { grid }] of structures) {
      assert.ok(grid);
      assert.deepEqual(grid, sealed.structures?.[key]?.grid);
      assert.ok(grid.voxels instanceof Int32Array);
      assert.equal(grid.voxels.buffer, received, 'voxels are a view over the packed bytes');
      assert.equal(grid.voxels.byteOffset % Int32Array.BYTES_PER_ELEMENT, 0);
      const original = grid.voxels[0]!;
      const voxelAlias = new Int32Array(received, grid.voxels.byteOffset, grid.voxels.length);
      voxelAlias[0] = original + 1;
      try {
        assert.throws(() => unpackWorldFromBuffer(worldKey, received, layout), {
          message: `Published cache buffer mutated: ${worldKey}`,
        });
      } finally {
        voxelAlias[0] = original;
      }
      assert.equal(unpackWorldFromBuffer(worldKey, received, layout), restored);
    }
  }

  const normalBundle = await compileWorldBundleParallel(product, {
    singleThreaded: true,
  });
  const singleBundle = await compileWorldBundleParallel(sealed, {
    singleThreaded: true,
  });
  assert.ok(
    normalBundle.chunks.some(
      (chunk, i) => sha256(chunk.glbBytes) !== sha256(singleBundle.chunks[i]!.glbBytes),
    ),
    'flora must observe the supplied mask',
  );
  const sabBundle = await compileWorldBundleParallel(sealed, {
    useSharedArrayBuffer: true,
    maxWorkers: 2,
  });
  const transferBundle = await compileWorldBundleParallel(sealed, {
    useSharedArrayBuffer: false,
    maxWorkers: 2,
  });

  assert.ok(product.worldState.interiorLights?.length);
  const chunkJson = (bytes: Uint8Array): string => {
    const header = Buffer.from(bytes);
    return header.toString('utf8', 20, 20 + header.readUInt32LE(12));
  };
  assert.ok(
    singleBundle.chunks.some((chunk) => chunkJson(chunk.glbBytes).includes('ashfoxTrimCount')),
  );
  assert.ok(
    singleBundle.chunks.some((chunk) => chunkJson(chunk.glbBytes).includes('world_window_glass')),
  );
  assert.ok(
    singleBundle.chunks.some((chunk) => chunkJson(chunk.glbBytes).includes('world_window_distant')),
  );
  assertBundlesBitIdentical(singleBundle, sabBundle, 'SharedArrayBuffer');
  assertBundlesBitIdentical(singleBundle, transferBundle, 'Transferable fallback');

  const smallUnit = parseWorldSource(SMALL_WORLD, 'tiny_isle.ashfox');
  const smallProduct = compileWorld(smallUnit, {
    look: resolveLook(smallUnit.look, 'tiny_isle.ashfox', readWorldSource).look,
    civilProfiles: testBridgeProfiles,
    stampKits: testStampKits,
    surfaces: testSurfaces,
    cameraResolver: testCameraResolver(),
    ambient: resolveWorldAmbient('tiny_isle.ashfox', readWorldSource).ambient,
    water: resolveWorldWaterModule('tiny_isle.ashfox', readWorldSource).water,
    ambience: resolveWorldAmbience('tiny_isle.ashfox', readWorldSource).ambience,
    structures: new Map(),
    resolvePreset: createPresetLookResolver('tiny_isle.ashfox', readWorldSource),
    file: 'tiny_isle.ashfox',
  });
  const smallSingle = await compileWorldBundleParallel(smallProduct, {
    singleThreaded: true,
  });
  const smallAuto = await compileWorldBundleParallel(smallProduct, {
    useSharedArrayBuffer: true,
  });
  assertBundlesBitIdentical(smallSingle, smallAuto, '1-chunk fallback');
};

runTests()
  .then(() => {
    console.log('worldparallel bundle parity tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
