import assert from 'node:assert/strict';
import path from 'node:path';
import {
  canonicalJsonString,
  compileDirectoryWorkspace,
  evaluateStructureQuality,
  exportStructureGltfResolved,
  isVirtualLibrarySpecifier,
  parseStructureSource,
  virtualLibraryLogicalPath,
  type DirectoryFile,
  type DirectoryProduct,
  type StructureSourceUnit,
} from '../../src/index';
import { exportDirectoryWorkspace as compileDirectoryWithMode } from '../../src/export/directory';
import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlas';
import type { EvaluatedStructureResult } from '../../src/compiler/structure/contract';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import {
  compileShowcaseFullBenchOnly,
  loadShowcaseWorkspaceCached,
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
  sliceShowcaseWorkspaceCached,
} from '../support/workspacecache';

const STD_LIBS = loadStdLibsCached();

const assertTypedEqual = (
  left: Uint8Array | Int32Array,
  right: Uint8Array | Int32Array,
  label: string,
): void => {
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
  assertTypedEqual(left.structure.nbt, right.structure.nbt, `${id}.nbt`);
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
  const glbA = await exportStructureGltfResolved(left.structure, id, source(left), {
    encoding: 'portable',
  });
  const glbB = await exportStructureGltfResolved(right.structure, id, source(right), {
    encoding: 'portable',
  });
  assert.equal(glbA.files.length, glbB.files.length, `${id}.glbFileCount`);
  for (let i = 0; i < glbA.files.length; i += 1) {
    const fa = glbA.files[i]!;
    const fb = glbB.files[i]!;
    assert.equal(fa.path, fb.path);
    assert.equal(fa.kind, fb.kind);
    if (fa.kind === 'binary' && fb.kind === 'binary') {
      assertTypedEqual(fa.data, fb.data, `${id}.${fa.path}`);
    } else if (fa.kind === 'json' && fb.kind === 'json') {
      assert.equal(canonicalJsonString(fa.data), canonicalJsonString(fb.data), `${id}.${fa.path}`);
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
  models: ['goblin_raider', 'wall_lantern'],
  sprites: ['iron_sword', 'ruby_potion'],
  structures: ['tavern', 'blacksmith'],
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

const verifyEvalAndTileCacheIsolation = (): void => {
  const { files } = loadShowcaseWorkspaceCached();
  const units = new Map<string, StructureSourceUnit>();
  for (const f of files) {
    if (f.path.startsWith('assets/structures/')) {
      units.set(f.path, parseStructureSource(f.source, f.path));
    }
  }
  for (const [spec, source] of STD_LIBS) {
    if (spec.startsWith('std/structure/')) {
      const logical = virtualLibraryLogicalPath(spec);
      units.set(logical, parseStructureSource(source, logical));
    }
  }
  const compoundSource = `ashfox 1
structure compound_test {
  import "./tavern.ashfox" as tavern_part;
  import "./blacksmith.ashfox" as smith_part;
  size = (40b, 24b, 20b);
  seed = 99;
  density = 2;
  compound_place tavern_part { at = (0b, 0b, 0b); rotate = 0; }
  compound_place smith_part { at = (22b, 0b, 0b); rotate = 0; }
}`;
  const compoundEntry = 'assets/structures/compound_test.ashfox';
  units.set(compoundEntry, parseStructureSource(compoundSource, compoundEntry));
  const rel = (owner: string, spec: string): string =>
    isVirtualLibrarySpecifier(spec)
      ? virtualLibraryLogicalPath(spec)
      : path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

  const gridCache = new Map<string, EvaluatedStructureResult>();
  const uncachedCompound = evaluateStructure(compoundEntry, units, rel);
  const cachedCompound = evaluateStructure(compoundEntry, units, rel, gridCache);
  assert.equal(cachedCompound.prefabUses, uncachedCompound.prefabUses);
  assert.equal(
    canonicalJsonString(cachedCompound.grid),
    canonicalJsonString(uncachedCompound.grid),
  );
  assert.ok(gridCache.has('assets/structures/tavern.ashfox'));
  assert.ok(gridCache.has('assets/structures/blacksmith.ashfox'));
  const cachedTavern = gridCache.get('assets/structures/tavern.ashfox')!;
  assert.equal(Object.isFrozen(cachedTavern), true);
  assert.equal(Object.isFrozen(cachedTavern.grid), true);
  assert.equal(Object.isFrozen(cachedTavern.grid.states), true);

  const cachedTavernDirect = evaluateStructure(
    'assets/structures/tavern.ashfox',
    units,
    rel,
    gridCache,
  );
  assert.equal(cachedTavernDirect, cachedTavern);

  const tileCache = new Map<string, ReturnType<typeof buildStructureTileTextures>[string]>();
  const reqs = [
    { layer: 'opaque' as const, tileId: 'timber_trim' },
    { layer: 'emissive' as const, tileId: 'window_glow' },
    { layer: 'opaque' as const, tileId: 'oak_planks' },
  ];
  const uncached101 = buildStructureTileTextures(reqs, 2, 101);
  const uncached202 = buildStructureTileTextures(reqs, 2, 202);
  const cached101 = buildStructureTileTextures(reqs, 2, 101, tileCache);
  const cached202 = buildStructureTileTextures(reqs, 2, 202, tileCache);
  assert.equal(canonicalJsonString(cached101), canonicalJsonString(uncached101));
  assert.equal(canonicalJsonString(cached202), canonicalJsonString(uncached202));
  assert.equal(cached101.struct_opaque_timber_trim, cached202.struct_opaque_timber_trim);
  assert.equal(cached101.struct_emissive_window_glow, cached202.struct_emissive_window_glow);
  assert.notEqual(cached101.struct_opaque_oak_planks, cached202.struct_opaque_oak_planks);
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
  await verifyShowcaseBitExact();
  verifyEvalAndTileCacheIsolation();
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
