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
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { buildStructureGltf } from '../../src/export/targets/gltf/structure/structureGltf';
import { testCameraResolver } from '../support/camera';
import { testStructureSource } from '../support/structuresource';

const relativePosix = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const compileStructure = (source: string, filePath: string): StructureProduct => {
  const units = new Map([[filePath, parseStructureSource(source, filePath)]]);
  return compileStructureUnits(testStructureCatalog, filePath, units, {}, relativePosix);
};

interface BinaryMaterializationStats {
  readonly totalCalls: number;
  readonly writerCount: number;
  readonly maxCallsPerWriter: number;
}

const trackBinaryMaterializations = <T>(
  run: () => T,
): { readonly value: T; readonly stats: BinaryMaterializationStats } => {
  const callsByWriter = new Map<GltfBinaryWriter, number>();
  const original = GltfBinaryWriter.prototype.toUint8Array;
  GltfBinaryWriter.prototype.toUint8Array = function toUint8ArrayTracked(
    this: GltfBinaryWriter,
  ): Uint8Array {
    callsByWriter.set(this, (callsByWriter.get(this) ?? 0) + 1);
    return original.call(this);
  };
  try {
    const value = run();
    let totalCalls = 0;
    let maxCallsPerWriter = 0;
    for (const count of callsByWriter.values()) {
      totalCalls += count;
      if (count > maxCallsPerWriter) maxCallsPerWriter = count;
    }
    return {
      value,
      stats: { totalCalls, writerCount: callsByWriter.size, maxCallsPerWriter },
    };
  } finally {
    GltfBinaryWriter.prototype.toUint8Array = original;
  }
};

// Multi-layer structure (K >= 2 materials: opaque stone + translucent glass + cutout bars).
const MULTI_LAYER_SOURCE = `ashfox 1
structure keep {
  size = (6b, 6b, 6b);
  palette {
    stone = "minecraft:stone_bricks";
    glass = "minecraft:glass";
    oak = "minecraft:oak_planks";
  }
  box { from = (0b, 0b, 0b); to = (5b, 0b, 5b); block = stone; }
  box { from = (0b, 1b, 0b); to = (5b, 4b, 0b); block = stone; }
  box { from = (0b, 1b, 5b); to = (5b, 4b, 5b); block = oak; }
  box { from = (2b, 2b, 0b); to = (3b, 3b, 0b); block = glass; }
}`;

const structure = compileStructure(MULTI_LAYER_SOURCE, 'keep.ashfox');
assert.ok(structure.bakedMesh.batches.length >= 2, 'fixture must span >= 2 material batches');
assert.ok(structure.lodLevels, 'fixture must include LOD levels');

// 1. Base structure GLTF finalization (includeLods: false) materializes the binary exactly once.
const noLod = trackBinaryMaterializations(() =>
  buildStructureGltf(structure, { includeLods: false }),
);
assert.equal(noLod.stats.writerCount, 1, 'base finalization uses one binary writer');
assert.equal(noLod.stats.totalCalls, 1, 'base finalization must call toUint8Array exactly once');
assert.equal(noLod.stats.maxCallsPerWriter, 1);
assert.ok(noLod.value.compiled.binary.byteLength > 0, 'nonempty structure emits binary bytes');
assert.deepEqual(noLod.value.compiled.document.buffers, [
  { byteLength: noLod.value.compiled.binary.byteLength },
]);

// 2. LOD-enabled structure finalization materializes each writer (base + LOD tail) at most once.
const withLod = trackBinaryMaterializations(() =>
  buildStructureGltf(structure, { includeLods: true }),
);
assert.equal(
  withLod.stats.maxCallsPerWriter,
  1,
  'no binary writer may be materialized more than once during LOD finalization',
);
assert.ok(
  withLod.stats.totalCalls >= 1 && withLod.stats.totalCalls === withLod.stats.writerCount,
  'each writer materializes once',
);
assert.ok(withLod.value.compiled.binary.byteLength >= noLod.value.compiled.binary.byteLength);
assert.deepEqual(withLod.value.compiled.document.buffers, [
  { byteLength: withLod.value.compiled.binary.byteLength },
]);

// 3. Full GLB byte assembly is deterministic and keeps single materialization per writer.
const glbRunA = trackBinaryMaterializations(() =>
  buildStructureGlbBytes(structure, { includeLods: true }),
);
const glbRunB = buildStructureGlbBytes(structure, { includeLods: true });
assert.equal(glbRunA.stats.maxCallsPerWriter, 1);
assert.equal(Buffer.from(glbRunA.value).subarray(0, 4).toString('utf8'), 'glTF');
assert.equal(Buffer.compare(glbRunA.value, glbRunB), 0, 'GLB bytes must be deterministic');

// 4. Empty-binary boundary: zero geometry/textures still materializes once and omits buffers.
const emptyStructure: StructureProduct = {
  ...structure,
  bakedMesh: {
    ...structure.bakedMesh,
    batches: [],
    textures: {},
    mergedQuadCount: 0,
  },
  lodLevels: undefined,
};
const emptyRun = trackBinaryMaterializations(() =>
  buildStructureGltf(emptyStructure, { includeLods: false }),
);
assert.equal(emptyRun.stats.writerCount, 1);
assert.equal(emptyRun.stats.totalCalls, 1);
assert.equal(emptyRun.value.compiled.binary.byteLength, 0);
assert.equal(emptyRun.value.compiled.document.buffers, undefined);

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

const pending = Promise.all([verifyBakedSnapshot(), verifyDigestBoundary()]);
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
bucket?.push(pending);
