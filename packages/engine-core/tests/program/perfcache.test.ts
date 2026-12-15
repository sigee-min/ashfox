import { STD_LOOK_LIBRARY } from '../support/look';
import {
  collectStructureDependencies,
  worldModelResolver,
} from '../../src/compiler/directory/worldDependencies';
import { resolveStructureImportPath } from '../../src/compiler/directory/structureCustom';
import { resolveStructureCatalog } from '../../src/compiler/structure/tiles/catalog';
import { createRecordScope } from '../../src/project/stdlib/records';

import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { seededCatalog } from '../support/recipes';
import { tileIdentity } from '../../src/compiler/structure/mesh/tile';
import assert from 'node:assert/strict';

import {
  canonicalJsonString,
  compileDirectoryWorkspace,
  evaluateStructureQuality,
  exportStructureGltfResolved,
  parseStructureSource,
  virtualLibraryLogicalPath,
  type DirectoryProduct,
} from '../../src/index';
import { exportDirectoryWorkspace as compileDirectoryWithMode } from '../../src/export/directory';

import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlasLayers';
import type { EvaluatedStructureResult } from '../../src/compiler/structure/contract';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import { collectLayerSources } from '../../src/export/targets/gltf/structure/atlasSlice';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { sha256ByteDigest } from '../../src/provenance/digest';
import {
  ownedCopy,
  publishReadonly,
  readonlyCache,
  type ReadonlyFloat32Array,
  type ReadonlyInt32Array,
  type ReadonlyUint8Array,
} from '../../src/readonlyBuffer';
import {
  compileShowcaseFullBenchOnly,
  loadShowcaseWorkspaceCached,
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
  sliceShowcaseWorkspaceCached,
} from '../support/workspacecache';
import { verifyPackedAtlasCache } from '../support/packedcache';
const STD_LIBS = loadStdLibsCached();
// Compile-only sealing tests. No writable view or backing store is exposed.
const assertReadonlyTypes = (
  texture: ReturnType<typeof buildStructureTileTextures>[string],
  grid: EvaluatedStructureResult['grid'],
): void => {
  const pixels = texture.pbr!.baseColor!.rgba;
  const voxels = grid.voxels;
  // @ts-expect-error Published pixel elements are read-only.
  pixels[0] = 1;
  // @ts-expect-error Published voxel elements are read-only.
  voxels[0] = 1;
  // @ts-expect-error Mutating typed-array methods are absent.
  pixels.fill(0);
  // @ts-expect-error A subarray cannot be used as a mutable alias.
  voxels.subarray(0, 1)[0] = 1;
  // @ts-expect-error The writable backing buffer is not exposed.
  pixels.buffer;
  // @ts-expect-error A builder cannot implicitly publish a writable buffer.
  const raw: ReadonlyUint8Array = new Uint8Array(1);
  void raw;
};
void assertReadonlyTypes;
const withMode = (mode: 'development' | 'test' | 'production', run: () => void): void => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = mode;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
};
const assertMutationDetected = (
  view: ReadonlyUint8Array | ReadonlyInt32Array,
  hit: () => unknown,
  key: string,
): void => {
  const original = view[0]!;
  // Simulate an untyped downstream consumer without adding a writable cast.
  assert.equal(Reflect.set(view, 0, original + 1), true);
  try {
    assert.throws(
      hit,
      (error: Error) => error.message === `Published cache buffer mutated: ${key}`,
    );
  } finally {
    Reflect.set(view, 0, original);
  }
  assert.doesNotThrow(hit);
};
const verifyPublicationBoundary = (): void => {
  withMode('test', () => {
    const raw = new Int32Array([0, 256, -1, 1024]);
    const view = publishReadonly(raw.subarray(1, 3));
    const cache = readonlyCache(new Map<string, ReadonlyInt32Array>(), (value) => [value]);
    cache.set('grid-subview', view);
    raw[0] = 99; // Adjacent bytes outside the view are not part of its check.
    assert.equal(cache.get('grid-subview'), view);
    raw[1] = 512; // Changes a non-first byte inside the view.
    assert.throws(() => cache.get('grid-subview'), /Published cache buffer mutated: grid-subview/);
    const float = new Float32Array([0.25, 0.5]);
    const floats = readonlyCache(new Map<string, ReadonlyFloat32Array>(), (value) => [value]);
    floats.set('surface', publishReadonly(float));
    float[1] = 0.75;
    assert.throws(() => floats.get('surface'), /Published cache buffer mutated: surface/);
  });
  withMode('production', () => {
    const raw = new Uint8Array(2 ** 20);
    const published = publishReadonly(raw);
    const cache = readonlyCache(new Map<string, ReadonlyUint8Array>(), (value) => [value]);
    // Digesting would access the backing store; neither release boundary may do so.
    Object.defineProperty(raw, 'buffer', {
      get: () => {
        throw new Error('Digest read in production');
      },
    });
    assert.equal(published, raw);
    cache.set('release', published);
    raw[0] = 17;
    for (let i = 0; i < 1024; i++) {
      const warm = cache.get('release')!;
      assert.equal(warm, raw, 'no read or write boundary copies the native view');
      assert.equal(warm[0], 17);
    }
  });
};
const verifyCompleteCacheChecks = (): void => {
  for (const mode of ['development', 'test'] as const) {
    withMode(mode, () => {
      const pixels = new Uint8Array(2 ** 20);
      const voxels = new Int32Array(2 ** 20);
      const views = [publishReadonly(pixels), publishReadonly(voxels)] as const;
      const entries = new Map<string, typeof views>();
      const cache = readonlyCache(entries, (value) => value);
      cache.set('large', views);
      assert.equal(cache.get('large'), views);
      // Neither index was covered by the former evenly spaced sample.
      pixels[12345] = 1;
      assert.throws(() => cache.get('large'), /Published cache buffer mutated: large/);
      pixels[12345] = 0;
      assert.equal(cache.get('large'), views);
      voxels[23456] = 256;
      assert.throws(() => cache.get('large'), /Published cache buffer mutated: large/);
      voxels[23456] = 0;
      assert.equal(cache.get('large'), views);
      Object.defineProperty(pixels, 'byteLength', { value: 0, configurable: true });
      assert.throws(() => cache.get('large'), /Published cache buffer mutated: large/);
      Reflect.deleteProperty(pixels, 'byteLength');
      entries.set('large', [publishReadonly(new Uint8Array(pixels.length)), views[1]]);
      assert.throws(() => cache.get('large'), /Published cache buffer mutated: large/);
    });
  }
};
const verifyAtlasSliceBoundary = (): void => {
  const tex = buildStructureTileTextures(
    [{ layer: 'opaque', tileId: 'oak_planks' }],
    seededCatalog('oak_planks', 901),
  ).struct_opaque_oak_planks!;
  const batch = {
    layer: 'opaque' as const,
    textureId: tex.id,
    pomBounds: [],
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const base = tex.pbr!.baseColor!.rgba;
  const original = base[0]!;
  let reads = 0;
  const textures = {
    get [tex.id]() {
      if (reads++ === 1) Reflect.set(base, 0, original ^ 1);
      return tex;
    },
  };
  try {
    assert.throws(() => collectLayerSources([batch, batch], [], textures), {
      message: `Published cache buffer mutated: ${tex.id}`,
    });
  } finally {
    Reflect.set(base, 0, original);
  }
};
const assertTypedEqual = (
  left: ArrayLike<number>,
  right: ArrayLike<number>,
  label: string,
): void => {
  assert.ok(ArrayBuffer.isView(left));
  assert.ok(ArrayBuffer.isView(right));
  assert.equal(left.length, right.length, `${label} length`);
  assert.equal(
    Buffer.compare(
      Buffer.from(left.buffer, left.byteOffset, left.byteLength),
      Buffer.from(right.buffer, right.byteOffset, right.byteLength),
    ),
    0,
    `${label} bytes`,
  );
};
const assertStructureBitExact = async (
  left: Extract<DirectoryProduct, { readonly kind: 'structure' }>,
  right: Extract<DirectoryProduct, { readonly kind: 'structure' }>,
): Promise<void> => {
  const id = left.entry.entryName;
  assert.equal(left.closureHash, right.closureHash, `${id}.closureHash`);
  const source = (product: typeof left) => ({
    packageName: product.entry.packageName,
    entryName: product.entry.entryName,
    path: product.sourcePath,
    closureHash: product.closureHash,
  });
  assertTypedEqual(
    exportStructureNbt(left.structure),
    exportStructureNbt(right.structure),
    `${id}.nbt`,
  );
  assertTypedEqual(left.structure.grid.voxels, right.structure.grid.voxels, `${id}.voxels`);
  assertTypedEqual(left.structure.lighting.sky, right.structure.lighting.sky, `${id}.sky`);
  assert.equal(
    canonicalJsonString(left.structure.grid),
    canonicalJsonString(right.structure.grid),
    `${id}.grid`,
  );
  assert.equal(
    canonicalJsonString(left.structure.bakedMesh),
    canonicalJsonString(right.structure.bakedMesh),
    `${id}.bakedMesh`,
  );
  assert.equal(
    canonicalJsonString(left.structure.playableMeta),
    canonicalJsonString(right.structure.playableMeta),
    `${id}.playableMeta`,
  );
  assert.equal(
    canonicalJsonString(left.structure.audit),
    canonicalJsonString(right.structure.audit),
    `${id}.audit`,
  );
  assert.equal(
    canonicalJsonString(left.structure.customModels),
    canonicalJsonString(right.structure.customModels),
    `${id}.customModels`,
  );
  const glbA = await exportStructureGltfResolved(left.structure, id, source(left));
  const glbB = await exportStructureGltfResolved(right.structure, id, source(right));
  assert.equal(glbA.files.length, glbB.files.length, `${id}.glbFileCount`);
  for (let i = 0; i < glbA.files.length; i += 1) {
    const fa = glbA.files[i]!;
    const fb = glbB.files[i]!;
    assert.equal(fa.path, fb.path);
    assert.equal(fa.kind, fb.kind);
    if (fa.kind === 'binary' && fb.kind === 'binary') {
      assertTypedEqual(fa.data, fb.data, `${id}.${fa.path}`);
    } else if (fa.kind === 'json' && fb.kind === 'json') {
      assert.equal(fa.text, fb.text, `${id}.${fa.path}`);
    }
  }
};
const assertSpriteBitExact = (
  left: Extract<DirectoryProduct, { readonly kind: 'sprite' }>,
  right: Extract<DirectoryProduct, { readonly kind: 'sprite' }>,
): void => {
  const id = left.entry.entryName;
  assertTypedEqual(left.sprite.png, right.sprite.png, `${id}.png`);
  assert.equal(
    canonicalJsonString(left.sprite.receipt),
    canonicalJsonString(right.sprite.receipt),
    `${id}.receipt`,
  );
  assertTypedEqual(left.sprite.raster.rgba.copy(), right.sprite.raster.rgba.copy(), `${id}.rgba`);
  assertTypedEqual(
    left.sprite.stages.silhouette.rgba.copy(),
    right.sprite.stages.silhouette.rgba.copy(),
    `${id}.silhouette`,
  );
  assertTypedEqual(
    left.sprite.stages.shade.rgba.copy(),
    right.sprite.stages.shade.rgba.copy(),
    `${id}.shade`,
  );
  assertTypedEqual(
    left.sprite.stages.grain.rgba.copy(),
    right.sprite.stages.grain.rgba.copy(),
    `${id}.grain`,
  );
};
const BIT_EXACT_SLICE_TARGETS = {
  models: ['gliding_ray', 'tideline_heron'],
  sprites: ['wayfinder_dial', 'seed_pouch'],
  structures: ['cliff_archive', 'kiln_hall'],
};

const verifyShowcaseBitExact = async (): Promise<void> => {
  const fullBench = process.env.ASHFOX_FULL_BENCH === '1';
  const { cfg, files } = fullBench
    ? loadShowcaseWorkspaceCached()
    : loadSlicedShowcaseWorkspace(BIT_EXACT_SLICE_TARGETS);
  const uncached = compileDirectoryWithMode(cfg, files, evaluateStructureQuality, false, STD_LIBS);
  const cached = fullBench
    ? compileShowcaseFullBenchOnly()
    : sliceShowcaseWorkspaceCached(BIT_EXACT_SLICE_TARGETS);
  assert.equal(uncached.ok, true, 'showcase uncached ok');
  assert.equal(cached.ok, true, 'showcase cached ok');
  if (!uncached.ok || !cached.ok) return;

  assert.equal(cached.sourceHash, uncached.sourceHash, 'showcase.sourceHash');
  assert.equal(cached.buildKey, uncached.buildKey, 'showcase.buildKey');
  assert.equal(
    canonicalJsonString(cached.config),
    canonicalJsonString(uncached.config),
    'showcase.config',
  );
  assert.equal(cached.products.length, uncached.products.length, 'showcase.products.length');

  for (let i = 0; i < uncached.products.length; i += 1) {
    const a: DirectoryProduct = uncached.products[i]!;
    const b: DirectoryProduct = cached.products[i]!;
    assert.equal(a.kind, b.kind);
    assert.equal(a.sourcePath, b.sourcePath);
    assert.equal(canonicalJsonString(a.entry), canonicalJsonString(b.entry));
    assert.equal(canonicalJsonString(a.declarations), canonicalJsonString(b.declarations));
    if (a.kind === 'structure' && b.kind === 'structure') {
      await assertStructureBitExact(a, b);
    } else if (a.kind === 'sprite' && b.kind === 'sprite') {
      assertSpriteBitExact(a, b);
    } else if (a.kind === 'model' && b.kind === 'model') {
      assert.equal(canonicalJsonString(a.model), canonicalJsonString(b.model));
    }
  }
};

const structureEvaluators = () => {
  const { files } = loadSlicedShowcaseWorkspace({ structures: BIT_EXACT_SLICE_TARGETS.structures });
  const sources = new Map(files.map((f) => [f.path, f.source]));
  for (const [spec, source] of STD_LIBS) sources.set(virtualLibraryLogicalPath(spec), source);
  const readSource = (path: string) => sources.get(path);
  const resolveModel = worldModelResolver(readSource, [], new Set());
  return (path: string) => {
    const root = parseStructureSource(sources.get(path)!, path);
    const { units, profiles } = collectStructureDependencies(path, root, {
      readSource,
      resolveModel,
      units: undefined,
    });
    const paths = [...[...STD_LOOK_LIBRARY.keys()].map(virtualLibraryLogicalPath), ...units.keys()];
    const catalog = {
      ...resolveStructureCatalog(createRecordScope(paths, readSource).records),
      profiles,
    };
    return (cache?: Map<string, EvaluatedStructureResult>) =>
      evaluateStructure(catalog, path, units, resolveStructureImportPath, cache);
  };
};
const verifyEvalCacheIsolation = (): void => {
  const prepare = structureEvaluators();
  const gridCache = new Map<string, EvaluatedStructureResult>();
  const archivePath = 'assets/structures/cliff_archive.ashfox';
  const kilnPath = 'assets/structures/kiln_hall.ashfox';
  const archive = prepare(archivePath);
  const uncachedArchive = archive();
  const cachedArchive = archive(gridCache);
  prepare(kilnPath)(gridCache);
  assert.equal(cachedArchive.prefabUses, uncachedArchive.prefabUses);
  assert.equal(canonicalJsonString(cachedArchive.grid), canonicalJsonString(uncachedArchive.grid));
  assert.ok(gridCache.has(archivePath));
  assert.ok(gridCache.has(kilnPath));
  const frozenArchive = gridCache.get(archivePath)!;
  assert.equal(Object.isFrozen(frozenArchive), true);
  assert.equal(Object.isFrozen(frozenArchive.grid), true);
  assert.equal(Object.isFrozen(frozenArchive.grid.states), true);

  const cachedArchiveDirect = archive(gridCache);
  assert.equal(cachedArchiveDirect, cachedArchive);
  assert.equal(cachedArchiveDirect.grid.voxels, cachedArchive.grid.voxels);
  const originalGrid = canonicalJsonString(cachedArchive.grid);
  const changedGrid = ownedCopy(cachedArchive.grid.voxels);
  changedGrid.fill(0);
  assert.equal(canonicalJsonString(archive(gridCache).grid), originalGrid);
  assertMutationDetected(cachedArchive.grid.voxels, () => archive(gridCache), archivePath);
};
const verifyTileCacheIsolation = () => {
  const tileCache = new Map<string, ReturnType<typeof buildStructureTileTextures>[string]>();
  const reqs = [
    { layer: 'opaque' as const, tileId: 'timber_trim' },
    { layer: 'emissive' as const, tileId: 'window_glow' },
    { layer: 'opaque' as const, tileId: 'oak_planks' },
  ];
  const uncached101 = buildStructureTileTextures(reqs, seededCatalog('oak_planks', 101));
  const uncached202 = buildStructureTileTextures(reqs, seededCatalog('oak_planks', 202));
  const cached101 = buildStructureTileTextures(reqs, seededCatalog('oak_planks', 101), tileCache);
  const cached202 = buildStructureTileTextures(reqs, seededCatalog('oak_planks', 202), tileCache);
  assert.equal(canonicalJsonString(cached101), canonicalJsonString(uncached101));
  assert.equal(canonicalJsonString(cached202), canonicalJsonString(uncached202));
  assert.equal(cached101.struct_opaque_timber_trim, cached202.struct_opaque_timber_trim);
  assert.equal(cached101.struct_emissive_window_glow, cached202.struct_emissive_window_glow);
  assert.notEqual(cached101.struct_opaque_oak_planks, cached202.struct_opaque_oak_planks);
  for (const [seed, textures] of [
    [101, cached101],
    [202, cached202],
  ] as const) {
    const tex = textures.struct_opaque_oak_planks!;
    const base = tex.pbr!.baseColor!.rgba;
    const digest = sha256ByteDigest(base);
    assert.equal(digest, tex.source.contentHash);
    const copy = ownedCopy(base);
    copy[0] = copy[0]! ^ 1;
    assert.notEqual(sha256ByteDigest(copy), digest);
    const warm = buildStructureTileTextures(
      reqs,
      seededCatalog('oak_planks', seed),
      tileCache,
    ).struct_opaque_oak_planks!;
    assert.equal(warm.pbr!.baseColor!.rgba, base);
    assert.equal(sha256ByteDigest(warm.pbr!.baseColor!.rgba), digest);
    assert.equal(warm.source.contentHash, digest);
    const independent = buildStructureTileTextures(
      reqs,
      seededCatalog('oak_planks', seed),
    ).struct_opaque_oak_planks!;
    assert.equal(sha256ByteDigest(independent.pbr!.baseColor!.rgba), digest);
    assertMutationDetected(
      base,
      () => buildStructureTileTextures(reqs, seededCatalog('oak_planks', seed), tileCache),
      `struct_opaque_oak_planks\u0000${tex.width}\u0000${tileIdentity(seededCatalog('oak_planks', seed), 'oak_planks')}`,
    );
  }
};

const medianMs = (fn: () => void, iterations = 5): number => {
  fn();
  const times: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
};

// Wall-clock speedups are only meaningful on a quiet runner, so they run on the main-branch
// full benchmark; pull requests keep the bit-exact and cache-isolation correctness checks.
const runBenchmarks = (): void => {
  if (process.env.ASHFOX_FULL_BENCH !== '1') return;
  const target = { label: 'showcase', input: loadShowcaseWorkspaceCached(), iterations: 5 };
  const { cfg, files } = target.input;
  const beforeMs = medianMs(() => {
    const res = compileDirectoryWithMode(cfg, files, evaluateStructureQuality, false, STD_LIBS);
    assert.equal(res.ok, true);
  }, target.iterations);
  const afterMs = medianMs(() => {
    const res = compileDirectoryWorkspace(cfg, files, STD_LIBS);
    assert.equal(res.ok, true);
  }, target.iterations);
  const row = {
    workspace: target.label,
    beforeMs: Number(beforeMs.toFixed(2)),
    afterMs: Number(afterMs.toFixed(2)),
    speedup: `${(beforeMs / afterMs).toFixed(2)}x`,
  };
  console.log('perfcache benchmark (median ms):', JSON.stringify([row]));
  assert.ok(row.afterMs < row.beforeMs, `${target.label} cached must be faster`);
};

const main = async (): Promise<void> => {
  verifyPublicationBoundary();
  verifyCompleteCacheChecks();
  verifyAtlasSliceBoundary();
  withMode('test', verifyPackedAtlasCache);
  await waitForMeshoptEncoder();
  await verifyShowcaseBitExact();
  verifyEvalCacheIsolation();
  verifyTileCacheIsolation();
  runBenchmarks();
  console.log('ashfox perfcache tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
