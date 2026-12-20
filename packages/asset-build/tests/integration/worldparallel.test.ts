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
import { evaluateWorldAudit } from '@ashfox/engine-core/exports/world';
import { worldDeliveryStrategy } from '../../src/bundle/delivery/world';
import { hasWorldArtifacts } from '../../src/bundle/delivery/worldArtifacts';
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

const compileFixtureWorld = (
  source: string,
  file: string,
  extra: Partial<Parameters<typeof compileWorld>[1]> = {},
) => {
  const unit = parseWorldSource(source, file);
  return compileWorld(unit, {
    look: resolveLook(unit.look, file, readWorldSource).look,
    civilProfiles: testBridgeProfiles,
    stampKits: testStampKits,
    surfaces: testSurfaces,
    cameraResolver: testCameraResolver(),
    ambient: resolveWorldAmbient(file, readWorldSource).ambient,
    water: resolveWorldWaterModule(file, readWorldSource).water,
    ambience: resolveWorldAmbience(file, readWorldSource).ambience,
    structures: new Map(),
    resolvePreset: createPresetLookResolver(file, readWorldSource),
    file,
    ...extra,
  });
};

const runTests = async (): Promise<void> => {
  const unit = parseWorldSource(parallelVale(true), WORLD_ENTRY);
  const resolved = resolveWorldStructures(testStructureCatalog, unit, WORLD_ENTRY, readWorldSource);
  const product = compileFixtureWorld(parallelVale(true), WORLD_ENTRY, {
    structures: resolved.structures,
    trees: resolved.trees,
    models: testPropModels(),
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

  const smallProduct = compileFixtureWorld(SMALL_WORLD, 'tiny_isle.ashfox');
  const smallSingle = await compileWorldBundleParallel(smallProduct, {
    singleThreaded: true,
  });
  const smallAuto = await compileWorldBundleParallel(smallProduct, {
    useSharedArrayBuffer: true,
  });
  assertBundlesBitIdentical(smallSingle, smallAuto, '1-chunk fallback');

  // GI sidecar delivery and manifest validation (independent of sub).
  const gi0 = smallSingle.chunks[0]!;
  assert.ok(gi0.giBinPath && gi0.giBinBytes, 'chunk exports GI sidecar');
  const subPath = gi0.giBinPath.replace(/\.gi\.bin$/, '.sub.bin');
  const baseWorld = {
    kind: 'world' as const,
    entry: { packageName: 'worlds', entryName: smallProduct.id },
    sourcePath: 'tiny_isle.ashfox',
    declarations: { outputs: [], previews: [] },
    config: {
      format: 'ashfox-workspace' as const,
      version: 1 as const,
      name: 'gi',
      packages: [],
      include: [],
      ignore: [],
      build: { directory: 'dist' },
      exports: [],
    },
    unit: parseWorldSource(SMALL_WORLD, 'tiny_isle.ashfox'),
    world: smallProduct,
    propModelSources: new Map<string, string>(),
    audit: evaluateWorldAudit(smallProduct, smallSingle),
  };
  const deliverGi = async (
    patch: Partial<typeof gi0>,
    opts?: { dropGi?: boolean; withSub?: boolean },
  ) => {
    const baseChunk = opts?.withSub
      ? { ...gi0, subBinPath: subPath, subBinBytes: new Uint8Array([1]) }
      : gi0;
    const chunk = opts?.dropGi
      ? (({ giBinPath: _p, giBinBytes: _b, ...r }) => r)(baseChunk)
      : { ...baseChunk, ...patch };
    const manifest = JSON.parse(smallSingle.manifestJson) as { chunks: Record<string, unknown>[] };
    if (opts?.dropGi) delete manifest.chunks[0]!.giBinPath;
    else if ('giBinPath' in patch) manifest.chunks[0]!.giBinPath = patch.giBinPath;
    if (opts?.withSub) manifest.chunks[0]!.subBinPath = subPath;
    const bundle = { ...smallSingle, chunks: [chunk], manifestJson: JSON.stringify(manifest) };
    const meta = worldDeliveryStrategy.buildMetadata({ ...baseWorld, bundle });
    const out = await worldDeliveryStrategy.compileArtifacts(
      { name: smallProduct.id, format: 'glb' },
      { ...baseWorld, bundle },
      { buildKey: 'gi' },
    );
    return { meta, manifest, files: new Map(out.files.map((f) => [f.path, f.bytes])) };
  };
  const withGi = await deliverGi({});
  assert.deepEqual(withGi.files.get(gi0.giBinPath), gi0.giBinBytes);
  assert.equal(hasWorldArtifacts(withGi.meta, smallProduct.id, withGi.files), true);
  const giWithSub = await deliverGi({}, { withSub: true });
  assert.deepEqual(giWithSub.files.get(gi0.giBinPath), gi0.giBinBytes);
  assert.equal(hasWorldArtifacts(giWithSub.meta, smallProduct.id, giWithSub.files), true);
  const noGi = await deliverGi({}, { dropGi: true });
  assert.equal(noGi.files.has(gi0.giBinPath), false);
  assert.equal(hasWorldArtifacts(noGi.meta, smallProduct.id, noGi.files), true);
  for (const bad of [
    { giBinBytes: undefined },
    { giBinPath: undefined },
    { giBinPath: '../bad.gi.bin' },
  ]) {
    await assert.rejects(() => deliverGi(bad));
  }
  const missingGi = new Map(withGi.files);
  missingGi.delete(gi0.giBinPath);
  assert.equal(hasWorldArtifacts(withGi.meta, smallProduct.id, missingGi), false);
  const extraGi = new Map(noGi.files);
  extraGi.set(gi0.giBinPath, gi0.giBinBytes);
  assert.equal(hasWorldArtifacts(noGi.meta, smallProduct.id, extraGi), false);
  const badManifest = structuredClone(withGi.manifest);
  badManifest.chunks[0]!.giBinPath = '../bad.gi.bin';
  const badFiles = new Map(withGi.files).set(
    `${smallProduct.id}.world.json`,
    Buffer.from(JSON.stringify(badManifest)),
  );
  assert.throws(
    () => hasWorldArtifacts(withGi.meta, smallProduct.id, badFiles),
    /Invalid world GI path/,
  );
};

runTests()
  .then(() => {
    console.log('worldparallel bundle parity tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
