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
import { buildSoundMetadata } from '../bundle/delivery/sound';
import { structureArtifactPaths } from '../bundle/delivery/structure';
import { hasVfxArtifacts } from '../bundle/delivery/vfx';
import { hasWorldArtifacts } from '../bundle/delivery/world';
import { digest, json } from '../shared/digest';
import { safeRelative } from '../shared/path';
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
} from './cacheSchema';
import { entrySelectorKey } from './planLayout';
import { compileNodePackWithCache, createLazyVorbisGetter } from './packCache';
import { VORBIS_FINGERPRINT } from './vorbis';
import type { TargetExportSpec, TargetOutput } from './workerTask';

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
  } & (K extends 'sound'
      ? { readonly sounds: readonly SoundProduct[]; readonly hooksJson?: string }
      : {});
}[ProductKind];

export type ResolvedBuildEntry = ResolvedCheckEntry | ResolvedDeliveryEntry;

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

const readCachedSpriteEntry = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  cache: DiskCacheContext,
): ResolvedBuildEntry | null => {
  const hit = readCacheBinary<CachedBuildEntry<'sprite'>>(
    cache,
    `b-spr-${entry.closureHash}-${cache.fingerprint}`,
    validateSpriteEntry,
  );
  if (!hit) return null;
  const firstTarget = hit.meta.targets[0]!;
  return {
    ...hit.meta,
    entry,
    state: 'built',
    targets: targets.map((t) => ({
      targetName: t.name,
      files: firstTarget.files.map((f, idx) => {
        const suffix = f.path.slice(firstTarget.targetName.length);
        return { path: `${t.name}${suffix}`, bytes: hit.blobs[idx]!, sha256: f.sha256 };
      }),
    })),
  };
};
const BUILD_CACHE_PREFIX: Partial<Record<ResolvedBuildEntry['productKind'], string>> = {
  sprite: 'b-spr',
  structure: 'b-str',
  world: 'b-wld',
};
const readCachedSoundEntry = (
  entry: PlannedEntry,
  targets: readonly TargetExportSpec[],
  cache: DiskCacheContext,
): ResolvedBuildEntry | null => {
  const hit = readCacheBinary<CachedSoundEntry>(
    cache,
    `b-snd-${entry.closureHash}-${cache.fingerprint}`,
    validateSoundEntry,
  );
  if (!hit) return null;
  const sounds: SoundProduct[] = hit.meta.sounds.map((s, idx) => ({
    ...s,
    wav: hit.blobs[idx]!,
  }));
  return {
    entry,
    state: 'built',
    productKind: 'sound',
    metadata: buildSoundMetadata(sounds),
    sounds,
    ...(hit.meta.hooksJson ? { hooksJson: hit.meta.hooksJson } : {}),
    targets: targets.map((t) => ({
      targetName: t.name,
      files: [
        ...sounds.map((s, idx) => ({
          path: `${t.name}/${s.variant}.wav`,
          bytes: s.wav,
          sha256: hit.meta.wavHashes[idx],
        })),
        ...(hit.meta.hooksJson
          ? [{ path: `${t.name}.hooks.json`, bytes: encodeUtf8(hit.meta.hooksJson) }]
          : []),
      ],
    })),
  };
};

const readCachedCheckEntry = (
  entry: PlannedEntry,
  cache: DiskCacheContext,
): ResolvedBuildEntry | null => {
  const hit = readCacheJson<CachedCheckBuildEntry>(
    cache,
    `b-chk-${entry.closureHash}-${cache.fingerprint}`,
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
    ...(resolved.hooksJson ? { hooksJson: resolved.hooksJson } : {}),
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
  const prefix = BUILD_CACHE_PREFIX[resolved.productKind] ?? 'b-mod';
  const suffix = resolved.productKind === 'sprite' ? '' : `-${digest(json(targets))}`;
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
    `${prefix}-${resolved.entry.closureHash}${suffix}-${cache.fingerprint}`,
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
): CatalogMetadata<ProductKind> => {
  switch (item.productKind) {
    case 'model':
      return {
        kind: item.productKind,
        metadata: { ...item.metadata, ...(performance ? { performance } : {}) },
      };
    case 'structure':
      return {
        kind: item.productKind,
        metadata: { ...item.metadata, ...(performance ? { performance } : {}) },
      };
    case 'sprite':
      return { kind: item.productKind, metadata: item.metadata };
    case 'sound':
      return { kind: item.productKind, metadata: item.metadata };
    case 'vfx':
      return { kind: item.productKind, metadata: item.metadata };
    case 'world':
      return { kind: item.productKind, metadata: item.metadata };
  }
};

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
    const files: TargetFileWithHash[] = [...out.files];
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
    assertAssetFileCount(artifacts.length + files.length, target.name);
    const records = files
      .map((file) => {
        if (!safeRelative(file.path)) throw new BuildFailure('export.path', file.path);
        const relative = `assets/${target.name}/${file.path}`;
        assertBundleFileSize(file.bytes.byteLength, relative);
        const sha256 = file.sha256 ?? digest(file.bytes);
        artifacts.push({ path: relative, bytes: file.bytes });
        hashesByPath.set(relative, sha256);
        return { path: relative, sha256, byteLength: file.bytes.length };
      })
      .sort((a, b) => compareText(a.path, b.path));
    assets.push({
      id: target.name,
      ...catalogMetadataForTarget(item, out.performance),
      directory: target.directory,
      files: records,
    });
  }
  return { assets, artifacts, hashesByPath };
};
const buildPackAssetMetadata = (
  pack: NonNullable<Snapshot['config']['packs']>[number],
): MetadataByKind['pack'] =>
  pack.format === 'minecraft_java'
    ? {
        minecraftVersion: pack.minecraftVersion,
        resourceRoot: 'resource-pack',
        archive: pack.archive ? `${pack.name}.zip` : null,
      }
    : {
        resourceRoot: 'game-assets',
        manifest: 'assets.json',
        archive: pack.archive ? `${pack.name}.zip` : null,
      };

const assertBindingNoLoop = (
  format: string,
  sourceName: string,
  config: Snapshot['config'],
  entriesByKey: ReadonlyMap<string, ResolvedBuildEntry>,
): void => {
  const target = config.exports.find((e) => e.name === sourceName);
  const resolved = target ? entriesByKey.get(entrySelectorKey(target.entry)) : undefined;
  if (
    resolved?.state !== 'built' ||
    resolved.productKind !== 'sound' ||
    !resolved.sounds.some((s) => s.playback.kind === 'loop')
  )
    return;
  throw new BuildFailure(
    format === 'minecraft_java' ? 'sound.loop.target' : 'sound.loop.codec',
    `${sourceName}: loop audio requires WAV game delivery`,
  );
};

export const assertNoLoopPackBindings = (
  config: Snapshot['config'],
  entriesByKey: ReadonlyMap<string, ResolvedBuildEntry>,
): void => {
  for (const pack of config.packs ?? []) {
    const bindings = pack.format === 'minecraft_java' ? pack.sounds : [];
    for (const binding of bindings) {
      assertBindingNoLoop(pack.format, binding.source, config, entriesByKey);
    }
  }
};

const compileNodePacks = async (
  snapshot: Snapshot,
  plan: WorkspaceExecutionPlan,
  assets: CatalogAsset[],
  artifacts: Artifact[],
  hashesByPath: Map<string, string>,
  cache: DiskCacheContext,
  signal?: AbortSignal,
): Promise<boolean> => {
  const hasVorbis = requiresVorbisEncoder(snapshot);
  const getEncoder = createLazyVorbisGetter(signal);
  for (const pack of [...(plan.config.packs ?? [])].sort((a, b) => compareText(a.name, b.name))) {
    const packFiles = await compileNodePackWithCache(
      pack,
      assets,
      artifacts,
      plan.config.exports,
      cache,
      getEncoder,
      hasVorbis,
    );
    const records = packFiles
      .map((file) => {
        const relative = `assets/${pack.name}/${file.path}`;
        const sha256 = file.sha256 ?? digest(file.bytes);
        artifacts.push({ path: relative, bytes: file.bytes });
        hashesByPath.set(relative, sha256);
        return { path: relative, sha256, byteLength: file.bytes.length };
      })
      .sort((a, b) => compareText(a.path, b.path));
    assets.push({
      id: pack.name,
      kind: 'pack',
      directory: pack.directory,
      files: records,
      metadata: buildPackAssetMetadata(pack),
    });
  }
  return hasVorbis;
};

export const finalizeNodeBundle = async (
  snapshot: Snapshot,
  plan: WorkspaceExecutionPlan,
  resolved: ReadonlyMap<string, ResolvedBuildEntry>,
  modelWorkspaceHash: string,
  toolchain: string,
  cache: DiskCacheContext,
  signal?: AbortSignal,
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
    requestKey: digest(json({ buildKey: plan.buildKey, toolchain: effectiveToolchain })),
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
