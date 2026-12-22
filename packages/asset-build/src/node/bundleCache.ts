import { isDeliveryPath, type AshfoxSettingsOverride } from '@ashfox/engine-core/exports/nonWorld';
import type { SoundProduct } from '@ashfox/audio-core';
import { compareText, encodeUtf8 } from '@ashfox/internal-contracts';
import {
  assertAssetFileCount,
  assertBundleFileSize,
  assertReceiptFileCount,
} from '../bundle/budget';
import {
  BuildFailure,
  type Artifact,
  type MetadataByKind,
  type CatalogMetadata,
  type CatalogAsset,
  type CompiledBundle,
  type Snapshot,
} from '../bundle/contract';
import type { ProductKind } from '../bundle/delivery/contract';
import { BUNDLE_CATALOG, BUNDLE_RECEIPT, bundleHashOf } from '../bundle/receipt';
import { buildSoundMetadata, compileSoundArtifacts } from '../bundle/delivery/sound';
import { SPRITE_ARTIFACT_SUFFIXES, type SpriteArtifactSuffix } from '../bundle/delivery/sprite';
import { structureArtifactPaths } from '../bundle/delivery/structure';
import { hasVfxArtifacts } from '../bundle/delivery/vfx';
import { hasWorldArtifacts } from '../bundle/delivery/worldArtifacts';
import { buildWorldDeliveryArtifacts } from '../bundle/delivery/worldDelivery';
import type { WorldAmbienceAdapter } from '../packs/game/contract';
import { assertJavaSoundNoLoop } from '../packs/minecraft/compile';
import { digest, json } from '../shared/digest';
import {
  readCacheBinary,
  readCacheJson,
  writeCacheBinary,
  writeCacheJson,
  type DiskCacheContext,
} from './diskCache';
import type { PlannedEntry, WorkspaceExecutionPlan } from './entryPlan';
import {
  checkBuildEntry,
  validateBuildEntry,
  validateSoundEntry,
  validateSpriteEntry,
  type CachedCheckBuildEntry,
  type CachedBuildEntry,
  type CachedSoundEntry,
  type CachedSpriteEntry,
} from './cacheSchema';
import { entrySelectorKey } from './planLayout';
import { compileNodePackWithCache, createLazyVorbisGetter } from './packCache';
import { VORBIS_FINGERPRINT } from './vorbis';
import type { TargetExportSpec, TargetOutput } from './workerCore';

interface TargetFileWithHash extends Artifact {
  readonly sha256?: string;
}

interface ResolvedCheckEntry extends CachedCheckBuildEntry {
  readonly state: 'checked';
  readonly entry: PlannedEntry;
  readonly metadata?: never;
  readonly targets?: never;
}

type ResolvedDeliveryEntry = {
  readonly [K in ProductKind]: Omit<CachedCheckBuildEntry, 'productKind'> & {
    readonly state: 'built';
    readonly entry: PlannedEntry;
    readonly productKind: K;
    readonly metadata: MetadataByKind[K];
    readonly targets: readonly (Omit<TargetOutput, 'files'> & {
      readonly files: readonly TargetFileWithHash[];
    })[];
  } & (K extends 'sound' ? { readonly sounds: readonly SoundProduct[] } : {});
}[ProductKind];

export type ResolvedBuildEntry = ResolvedCheckEntry | ResolvedDeliveryEntry;

const entryCacheKey = (prefix: string, closureHash: string, cache: DiskCacheContext): string =>
  `${prefix}-${closureHash}-${cache.fingerprint}`;

const readCachedSpriteEntry = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  cache: DiskCacheContext,
): ResolvedBuildEntry | null => {
  const hit = readCacheBinary<CachedSpriteEntry>(
    cache,
    entryCacheKey('b-spr', entry.closureHash, cache),
    validateSpriteEntry,
  );
  if (!hit) return null;
  const { files, ...meta } = hit.meta;
  return {
    ...meta,
    entry,
    state: 'built',
    targets: targets.map((t) => ({
      targetName: t.name,
      files: files.map((f, idx) => ({
        path: `${t.name}${f.suffix}`,
        bytes: hit.blobs[idx]!,
        sha256: f.sha256,
      })),
    })),
  };
};
const BUILD_CACHE_PREFIX: Partial<Record<ResolvedBuildEntry['productKind'], string>> = {
  structure: 'b-str',
  world: 'b-wld',
};
export const resolveSoundDeliveryEntry = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  sounds: readonly SoundProduct[],
  wavHashes?: readonly string[],
): Extract<ResolvedDeliveryEntry, { productKind: 'sound' }> => {
  if (entry.kind !== 'sound' || !entry.preparedSound) {
    throw new BuildFailure('build.worker', 'Missing prepared sound for delivery', 3);
  }
  const hooksJson = entry.preparedSound.hooksJson ?? undefined;
  return {
    entry,
    state: 'built',
    productKind: 'sound',
    metadata: buildSoundMetadata(sounds),
    sounds,
    targets: targets.map((target) => ({
      targetName: target.name,
      files: compileSoundArtifacts(target.name, sounds, hooksJson).map((file, index) => {
        const sha256 = wavHashes?.[index];
        return sha256 === undefined ? file : { ...file, sha256 };
      }),
    })),
  };
};

const readCachedSoundEntry = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  cache: DiskCacheContext,
): ResolvedBuildEntry | null => {
  const hit = readCacheBinary<CachedSoundEntry>(
    cache,
    entryCacheKey('b-snd', entry.closureHash, cache),
    validateSoundEntry,
  );
  if (!hit) return null;
  return resolveSoundDeliveryEntry(
    entry,
    targets,
    hit.meta.sounds.map((s, idx) => ({ ...s, wav: hit.blobs[idx]! })),
    hit.meta.wavHashes,
  );
};

const readCachedCheckEntry = (
  entry: PlannedEntry,
  cache: DiskCacheContext,
): ResolvedBuildEntry | null => {
  const hit = readCacheJson<CachedCheckBuildEntry>(
    cache,
    entryCacheKey('b-chk', entry.closureHash, cache),
    checkBuildEntry(entry.kind),
  );
  return hit ? { ...hit, entry, state: 'checked' } : null;
};
const hasRequiredArtifacts = (
  entry: CachedBuildEntry,
  { name, format }: Pick<TargetExportSpec, 'name' | 'format'>,
  files: ReadonlyMap<string, Uint8Array>,
): boolean => {
  switch (entry.productKind) {
    case 'model':
      return true; // Checked against the canonical lineage.
    case 'structure': {
      const required = structureArtifactPaths(name);
      return format === 'java_structure'
        ? files.has(required.nbt)
        : format === 'glb' && files.has(required.glb) && files.has(required.sidecar);
    }
    case 'vfx':
      return format === 'glb' && hasVfxArtifacts(name, files);
    case 'world':
      return format === 'glb' && hasWorldArtifacts(entry.metadata, name, files);
    default:
      return false;
  }
};

export const readCachedBuildEntry = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  cache: DiskCacheContext,
): ResolvedBuildEntry | null => {
  if (targets.length === 0) return readCachedCheckEntry(entry, cache);
  if (entry.kind === 'sprite') return readCachedSpriteEntry(entry, targets, cache);
  if (entry.kind === 'sound') return readCachedSoundEntry(entry, targets, cache);
  const prefix = BUILD_CACHE_PREFIX[entry.kind] ?? 'b-mod';
  const hit = readCacheBinary<CachedBuildEntry>(
    cache,
    `${prefix}-${entry.closureHash}-${digest(json(targets))}-${cache.fingerprint}`,
    validateBuildEntry(entry.kind, targets, hasRequiredArtifacts),
  );
  if (!hit) return null;
  let offset = 0;
  const targetOutputs = hit.meta.targets.map((t) => ({
    targetName: t.targetName,
    files: t.files.map((f) => ({ path: f.path, bytes: hit.blobs[offset++]!, sha256: f.sha256 })),
    lineageTemplate: t.lineageTemplate,
    performance: t.performance,
    diagnostics: t.diagnostics,
  }));
  return {
    ...hit.meta,
    entry,
    state: 'built',
    targets: targetOutputs,
  };
};
const writeCachedSoundEntry = (
  resolved: Extract<ResolvedDeliveryEntry, { productKind: 'sound' }>,
  cache: DiskCacheContext,
): void => {
  const meta: CachedSoundEntry = {
    sounds: resolved.sounds.map(({ wav: _wav, ...rest }) => rest),
    wavHashes: resolved.sounds.map((s) => digest(s.wav)),
  };
  writeCacheBinary(
    cache,
    `b-snd-${resolved.entry.closureHash}-${cache.fingerprint}`,
    meta,
    resolved.sounds.map((s) => s.wav),
  );
};
const writeCachedCheckEntry = (resolved: ResolvedCheckEntry, cache: DiskCacheContext): void => {
  const { state: _state, entry: _entry, ...meta } = resolved;
  writeCacheJson(cache, `b-chk-${resolved.entry.closureHash}-${cache.fingerprint}`, meta);
};

const spriteFileSuffix = (targetName: string, filePath: string): SpriteArtifactSuffix => {
  const suffix = filePath.startsWith(targetName) ? filePath.slice(targetName.length) : '';
  if (
    suffix === SPRITE_ARTIFACT_SUFFIXES.png ||
    suffix === SPRITE_ARTIFACT_SUFFIXES.nineSlice ||
    suffix === SPRITE_ARTIFACT_SUFFIXES.hooks
  ) {
    return suffix;
  }
  throw new BuildFailure('build.worker', `Unexpected sprite artifact path: ${filePath}`, 3);
};

const writeCachedSpriteEntry = (
  resolved: Extract<ResolvedDeliveryEntry, { productKind: 'sprite' }>,
  cache: DiskCacheContext,
): void => {
  const firstTarget = resolved.targets[0];
  if (!firstTarget) return;
  const blobs: Uint8Array[] = [];
  const files = firstTarget.files.map((f) => {
    blobs.push(f.bytes);
    return {
      suffix: spriteFileSuffix(firstTarget.targetName, f.path),
      byteCount: f.bytes.byteLength,
      sha256: f.sha256 ?? digest(f.bytes),
    };
  });
  const { state: _state, entry: _entry, targets: _targets, ...fields } = resolved;
  const meta: CachedSpriteEntry = { ...fields, files };
  writeCacheBinary(cache, `b-spr-${resolved.entry.closureHash}-${cache.fingerprint}`, meta, blobs);
};

export const writeCachedBuildEntry = (
  resolved: ResolvedBuildEntry,
  targets: readonly TargetExportSpec[],
  cache: DiskCacheContext,
): void => {
  if (!cache.enabled) return;
  if (resolved.state === 'checked') {
    writeCachedCheckEntry(resolved, cache);
    return;
  }
  if (resolved.productKind === 'sound') {
    writeCachedSoundEntry(resolved, cache);
    return;
  }
  if (resolved.productKind === 'sprite') {
    writeCachedSpriteEntry(resolved, cache);
    return;
  }
  const prefix = BUILD_CACHE_PREFIX[resolved.productKind] ?? 'b-mod';
  const blobs: Uint8Array[] = [];
  const cachedTargets = resolved.targets.map((t) => ({
    targetName: t.targetName,
    lineageTemplate: t.lineageTemplate,
    performance: t.performance,
    diagnostics: t.diagnostics,
    files: t.files.map((f) => {
      blobs.push(f.bytes);
      return { path: f.path, byteCount: f.bytes.byteLength, sha256: f.sha256 ?? digest(f.bytes) };
    }),
  }));
  const { state: _state, entry: _entry, targets: _targets, ...fields } = resolved;
  const meta: CachedBuildEntry = { ...fields, targets: cachedTargets };
  writeCacheBinary(
    cache,
    `${prefix}-${resolved.entry.closureHash}-${digest(json(targets))}-${cache.fingerprint}`,
    meta,
    blobs,
  );
};

/** Model lineage is cached per entry and re-keyed to the workspace build; structure lineage is final. */
const finalizeLineageBytes = (
  template: Record<string, unknown>,
  kind: 'model' | 'structure',
  buildKey: string,
  modelWorkspaceHash: string,
): Uint8Array =>
  encodeUtf8(
    json(
      kind === 'structure'
        ? template
        : { ...template, revision: buildKey, workspaceHash: modelWorkspaceHash },
    ),
  );

const catalogMetadataForTarget = (
  item: ResolvedDeliveryEntry,
  performance: TargetOutput['performance'],
): CatalogMetadata<ProductKind> =>
  item.productKind === 'model' || item.productKind === 'structure'
    ? ({
        kind: item.productKind,
        metadata: { ...item.metadata, ...(performance && { performance }) },
      } as CatalogMetadata<ProductKind>)
    : ({ kind: item.productKind, metadata: item.metadata } as CatalogMetadata<ProductKind>);

const assembleCatalogAndArtifacts = (
  plan: WorkspaceExecutionPlan,
  resolved: ReadonlyMap<string, ResolvedBuildEntry>,
  modelWorkspaceHash: string,
): {
  readonly assets: CatalogAsset[];
  readonly artifacts: Artifact[];
  readonly hashesByPath: Map<string, string>;
} => {
  const assets: CatalogAsset[] = [];
  const artifacts: Artifact[] = [];
  const hashesByPath = new Map<string, string>();
  for (const target of [...plan.config.exports].sort((a, b) => compareText(a.name, b.name))) {
    const item = resolved.get(entrySelectorKey(target.entry));
    const out = item?.targets?.find((t) => t.targetName === target.name);
    if (item?.state !== 'built' || !out) {
      throw new BuildFailure('build.worker', `Missing build output for "${target.name}".`, 3);
    }
    let files: TargetFileWithHash[] = [...out.files];
    if (out.lineageTemplate && (item.productKind === 'model' || item.productKind === 'structure')) {
      files.push({
        path: 'ashfox-lineage.json',
        bytes: finalizeLineageBytes(
          out.lineageTemplate,
          item.productKind,
          plan.buildKey,
          modelWorkspaceHash,
        ),
      });
    }
    if (item.productKind === 'world') {
      files = [...buildWorldDeliveryArtifacts(target.name, files).files];
    }
    assertAssetFileCount(artifacts.length + files.length, target.name);
    const records = recordAssetFiles(target.name, files, artifacts, hashesByPath, true);
    assets.push({
      id: target.name,
      ...catalogMetadataForTarget(item, out.performance),
      directory: target.directory,
      files: records,
    });
  }
  return { assets, artifacts, hashesByPath };
};

const recordAssetFiles = (
  owner: string,
  files: readonly TargetFileWithHash[],
  artifacts: Artifact[],
  hashesByPath: Map<string, string>,
  validatePath = false,
) =>
  files
    .map((file) => {
      if (validatePath && !isDeliveryPath(file.path))
        throw new BuildFailure('export.path', file.path);
      const relative = `assets/${owner}/${file.path}`;
      if (validatePath) assertBundleFileSize(file.bytes.byteLength, relative);
      const sha256 = file.sha256 ?? digest(file.bytes);
      artifacts.push({ path: relative, bytes: file.bytes });
      hashesByPath.set(relative, sha256);
      return { path: relative, sha256, byteLength: file.bytes.length };
    })
    .sort((a, b) => compareText(a.path, b.path));

const requiresVorbisEncoder = (snapshot: Snapshot): boolean =>
  Boolean(
    snapshot.config.packs?.some((pack) =>
      pack.format === 'minecraft_java'
        ? pack.sounds.length > 0
        : pack.audio === 'ogg' &&
          pack.assets.some((a) =>
            snapshot.config.exports.some((e) => e.name === a.source && e.format === 'wav'),
          ),
    ),
  );

const compileNodePacks = async (
  snapshot: Snapshot,
  plan: WorkspaceExecutionPlan,
  assets: CatalogAsset[],
  artifacts: Artifact[],
  hashesByPath: Map<string, string>,
  cache: DiskCacheContext,
  signal?: AbortSignal,
  worldAmbience?: WorldAmbienceAdapter,
): Promise<boolean> => {
  const hasVorbis = requiresVorbisEncoder(snapshot);
  const getEncoder = createLazyVorbisGetter(signal);
  const worldEntries = new Map(
    plan.entries.filter((e) => e.kind === 'world').map((w) => [entrySelectorKey(w.entry), w]),
  );
  const worldsByExport = new Map<string, PlannedEntry>();
  for (const target of plan.config.exports) {
    const world = worldEntries.get(entrySelectorKey(target.entry));
    if (world) worldsByExport.set(target.name, world);
  }
  for (const pack of [...(plan.config.packs ?? [])].sort((a, b) => compareText(a.name, b.name))) {
    const packFiles = await compileNodePackWithCache(
      pack,
      assets,
      artifacts,
      plan.config.exports,
      cache,
      getEncoder,
      hasVorbis,
      worldsByExport,
      worldAmbience,
    );
    assets.push({
      id: pack.name,
      kind: 'pack',
      directory: pack.directory,
      files: recordAssetFiles(pack.name, packFiles, artifacts, hashesByPath),
      metadata:
        pack.format === 'minecraft_java'
          ? {
              minecraftVersion: pack.minecraftVersion,
              resourceRoot: 'resource-pack',
              archive: pack.archive ? `${pack.name}.zip` : null,
            }
          : {
              resourceRoot: 'game-assets',
              manifest: 'manifest.json',
              archive: pack.archive ? `${pack.name}.zip` : null,
            },
    });
  }
  return hasVorbis;
};

const assertBindingNoLoop = (
  sourceName: string,
  config: Snapshot['config'],
  entriesByKey: ReadonlyMap<string, ResolvedBuildEntry>,
): void => {
  const target = config.exports.find((e) => e.name === sourceName);
  const resolved = target ? entriesByKey.get(entrySelectorKey(target.entry)) : undefined;
  if (resolved?.state === 'built' && resolved.productKind === 'sound')
    assertJavaSoundNoLoop(sourceName, resolved.sounds);
};

export const assertNoLoopPackBindings = (
  config: Snapshot['config'],
  entriesByKey: ReadonlyMap<string, ResolvedBuildEntry>,
): void => {
  for (const pack of config.packs ?? []) {
    if (pack.format !== 'minecraft_java') continue;
    for (const binding of pack.sounds) {
      assertBindingNoLoop(binding.source, config, entriesByKey);
    }
  }
};

export const finalizeNodeBundle = async (
  snapshot: Snapshot,
  plan: WorkspaceExecutionPlan,
  resolved: ReadonlyMap<string, ResolvedBuildEntry>,
  modelWorkspaceHash: string,
  toolchain: string,
  cache: DiskCacheContext,
  signal?: AbortSignal,
  settings?: AshfoxSettingsOverride,
  worldAmbience?: WorldAmbienceAdapter,
): Promise<CompiledBundle> => {
  const { assets, artifacts, hashesByPath } = assembleCatalogAndArtifacts(
    plan,
    resolved,
    modelWorkspaceHash,
  );
  const hasVorbis = await compileNodePacks(
    snapshot,
    plan,
    assets,
    artifacts,
    hashesByPath,
    cache,
    signal,
    worldAmbience,
  );
  const effectiveToolchain = hasVorbis
    ? json({ compiler: toolchain, vorbis: VORBIS_FINGERPRINT })
    : toolchain;
  const catalog = { ...BUNDLE_CATALOG, assets };
  const catalogBytes = encodeUtf8(json(catalog));
  assertBundleFileSize(catalogBytes.byteLength, 'catalog.json');
  artifacts.push({ path: 'catalog.json', bytes: catalogBytes });
  assertReceiptFileCount(artifacts.length, 'Bundle');
  hashesByPath.set('catalog.json', digest(catalogBytes));
  artifacts.sort((a, b) => compareText(a.path, b.path));
  if (new Set(artifacts.map((file) => file.path.toLowerCase())).size !== artifacts.length) {
    throw new BuildFailure('export.collision', 'Duplicate output path');
  }
  const receipt = {
    ...BUNDLE_RECEIPT,
    sourceHash: plan.sourceHash,
    requestKey: digest(
      json({
        buildKey: plan.buildKey,
        toolchain: effectiveToolchain,
        ...(settings ? { settings } : {}),
      }),
    ),
    toolchain: effectiveToolchain,
    catalogHash: hashesByPath.get('catalog.json')!,
    files: artifacts.map((file) => ({
      path: file.path,
      sha256: hashesByPath.get(file.path)!,
      byteLength: file.bytes.length,
    })),
  };
  return { receipt, catalog, artifacts, bundleHash: bundleHashOf(receipt) };
};
