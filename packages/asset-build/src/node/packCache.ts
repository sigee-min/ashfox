import { libraryPackages, readDirectoryWorkspace } from '@ashfox/engine-core/exports/nonWorld';
import type {
  DirectoryExport,
  DirectoryFile,
  DirectoryPack,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { assertAssetArtifactBudget } from '../bundle/budget';
import type {
  Artifact,
  CatalogAsset,
  LoopAudioMetadata,
  PackEncoder,
  DiskCacheContext,
} from '../bundle/contract';
import { compilePack } from '../packs/compile';
import { defaultGlbStageTransform } from '../packs/game/glbStage';
import type {
  GameGlbStageResult,
  GamePackOptions,
  WorldAmbienceAdapter,
} from '../packs/game/contract';
import { digest, json } from '../shared/digest';
import {
  CACHE_SCHEMA_VERSION,
  validateOggEntry,
  validateGlbStageEntry,
  validatePackEntry,
} from './cacheSchema';
import { readCacheBinary, writeCacheBinary } from './diskCache';
import { createVorbisEncoder, VORBIS_FINGERPRINT } from './vorbis';
import type { PlannedEntry } from './entryPlan';

type PackArtifactWithHash = ReturnType<typeof hashedArtifact>;

export const packInputRefs = (pack: DirectoryPack): readonly string[] => {
  if (pack.format === 'minecraft_java') {
    const refs = [
      ...(pack.icon ? [pack.icon] : []),
      ...pack.models,
      ...pack.items.map((item) => item.source),
      ...pack.sounds.map((sound) => sound.source),
    ];
    return [...new Set(refs)].sort(compareText);
  }
  return [...new Set(pack.assets.map((asset) => asset.source))].sort(compareText);
};

const packUsesVorbis = (pack: DirectoryPack, allowWavTranscode: boolean): boolean =>
  pack.format === 'minecraft_java'
    ? pack.sounds.length > 0
    : pack.audio === 'ogg' || allowWavTranscode;

const packCacheKey = (
  pack: DirectoryPack,
  assetsById: ReadonlyMap<string, CatalogAsset>,
  usesVorbis: boolean,
  cache: DiskCacheContext,
  ambienceHash: string | undefined,
  hasWorldAmbience: boolean,
): string => {
  const inputs = packInputRefs(pack).map((id) => assetsById.get(id));
  const identity = {
    pack,
    inputs,
    vorbis: usesVorbis ? VORBIS_FINGERPRINT : '',
    hasWorldAmbience,
    ...(ambienceHash ? { ambienceHash } : {}),
  };
  return `pack-${digest(json(identity))}-${cache.fingerprint}`;
};

const wrapEncoderWithCache = (
  getEncoder: () => Promise<PackEncoder>,
  fingerprint: string,
  cache: DiskCacheContext,
): PackEncoder => ({
  fingerprint,
  encode: async (wav, loop?: LoopAudioMetadata) => {
    const loopTag = loop ? `-loop-${loop.startSample}-${loop.lengthSamples}` : '';
    const oggKey = `ogg-${digest(wav)}-${fingerprint}-${CACHE_SCHEMA_VERSION}${loopTag}`;
    const hit = readCacheBinary(cache, oggKey, validateOggEntry);
    if (hit) return hit.blobs[0]!.bytes;
    const encoder = await getEncoder();
    const encoded = await encoder.encode(wav, loop);
    writeCacheBinary(cache, oggKey, { ok: true, byteCount: encoded.byteLength }, [encoded]);
    return encoded;
  },
});

const collectGlbStageInputs = (
  files: readonly Artifact[],
  propGlbPaths: ReadonlySet<string>,
  deduplicate: boolean,
  packAtlases: boolean,
  fingerprint: string,
): { readonly glbIndices: readonly number[]; readonly key: string } => {
  const glbIndices: number[] = [];
  const glbInputs: { readonly path: string; readonly sha256: string }[] = [];
  const nonGlbPathsLower: string[] = [];
  files.forEach((f, idx) => {
    if (f.path.endsWith('.glb')) {
      glbIndices.push(idx);
      glbInputs.push({ path: f.path, sha256: digest(f.bytes) });
    } else {
      nonGlbPathsLower.push(f.path.toLowerCase());
    }
  });
  const key = `glb-stage-${digest(
    json({
      glbInputs,
      nonGlbPathsLower: nonGlbPathsLower.sort(compareText),
      propGlbPaths: [...propGlbPaths].sort(compareText),
      deduplicate,
      packAtlases,
    }),
  )}-${fingerprint}`;
  return { glbIndices, key };
};

const restoreCachedGlbStage = (
  files: readonly Artifact[],
  glbIndices: readonly number[],
  cache: DiskCacheContext,
  key: string,
): GameGlbStageResult | null => {
  const occupied = new Set(files.map((file) => file.path.toLowerCase()));
  const hit = readCacheBinary(cache, key, validateGlbStageEntry(glbIndices.length, occupied));
  if (!hit) return null;
  const nextFiles = [...files];
  glbIndices.forEach((fileIdx, i) => {
    nextFiles[fileIdx] = { path: files[fileIdx]!.path, bytes: hit.blobs[i]!.bytes };
  });
  const sharedTextures = hit.meta.sharedPaths.map((p, i) => ({
    path: p,
    bytes: hit.blobs[glbIndices.length + i]!.bytes,
  }));
  return { files: nextFiles, sharedTextures };
};

const createCachedGlbTransform =
  (cache: DiskCacheContext): GamePackOptions['transformGlbs'] =>
  (files, propGlbPaths, deduplicate, packAtlases) => {
    const { glbIndices, key } = collectGlbStageInputs(
      files,
      propGlbPaths,
      deduplicate,
      packAtlases,
      cache.fingerprint,
    );
    if (glbIndices.length < 2) return { files, sharedTextures: [] };
    const cached = restoreCachedGlbStage(files, glbIndices, cache, key);
    if (cached) return cached;
    const result = defaultGlbStageTransform(files, propGlbPaths, deduplicate, packAtlases);
    const glbBlobs = glbIndices.map((fileIdx) => result.files[fileIdx]!.bytes);
    const sharedBlobs = result.sharedTextures.map((s) => s.bytes);
    writeCacheBinary(
      cache,
      key,
      {
        glbCount: glbIndices.length,
        sharedPaths: result.sharedTextures.map((s) => s.path),
        byteCounts: [...glbBlobs, ...sharedBlobs].map((blob) => blob.byteLength),
      },
      [...glbBlobs, ...sharedBlobs],
    );
    return result;
  };

const collectWorldSourceFiles = (
  worlds: readonly PlannedEntry[],
): ReadonlyMap<string, DirectoryFile> => {
  const sources = new Map<string, DirectoryFile>();
  for (const world of worlds) {
    for (const file of world.files) sources.set(file.path, file);
  }
  if (!worlds.length) return sources;
  const config = readDirectoryWorkspace(worlds[0]!.subConfigJson);
  return Object.assign(sources, { packages: libraryPackages(config, sources.keys()) });
};

// Keep the getter independent of the cache envelope and the worker batch.
export const hashedArtifact = (
  file: Artifact,
  sha256: string,
  path: string,
  byteLength: number,
) => ({
  path,
  sha256,
  byteLength,
  get bytes() {
    return file.bytes;
  },
});

const readCachedPack = (
  cache: DiskCacheContext,
  key: string,
  precedingAssetFiles: number,
  packName: string,
  store?: GamePackOptions['stageAudio'],
): readonly PackArtifactWithHash[] | null => {
  const cached = readCacheBinary(cache, key, validatePackEntry, store);
  if (!cached) return null;
  const files = cached.meta.files.map((entry, idx) =>
    hashedArtifact(cached.blobs[idx]!, entry.sha256, entry.path, entry.byteCount),
  );
  assertAssetArtifactBudget(files, precedingAssetFiles, 0, packName);
  return files;
};

export const compileNodePackWithCache = async (
  pack: DirectoryPack,
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
  exports: readonly DirectoryExport[],
  cache: DiskCacheContext,
  getEncoder: () => Promise<PackEncoder>,
  allowWavTranscode: boolean,
  entriesByExport: ReadonlyMap<string, PlannedEntry>,
  impacts: GamePackOptions['impacts'],
  fontSources: GamePackOptions['fontSources'],
  worldAmbience?: WorldAmbienceAdapter,
  store?: GamePackOptions['stageAudio'],
): Promise<readonly PackArtifactWithHash[]> => {
  const assetsById = new Map(assets.map((a) => [a.id, a]));
  const usesVorbis = packUsesVorbis(pack, allowWavTranscode);
  const worlds = packInputRefs(pack).flatMap((id) => {
    const world = entriesByExport.get(id);
    return world?.kind === 'world' ? [world] : [];
  });
  const ambienceHash = worlds.length
    ? digest(json(worlds.map((world) => world.closureHash)))
    : undefined;
  const closure = impacts
    ? digest(json([ambienceHash ?? null, impacts.matrix, impacts.sockets]))
    : ambienceHash;
  const ui = pack.format === 'game_assets' && pack.ui;
  const inputHash = ui
    ? digest(
        json([
          closure ?? null,
          [...(fontSources?.values() ?? [])],
          packInputRefs(pack).map((id) => entriesByExport.get(id)?.closureHash ?? null),
        ]),
      )
    : closure;
  const key = packCacheKey(pack, assetsById, usesVorbis, cache, inputHash, !!worldAmbience);
  const cached = readCachedPack(cache, key, artifacts.length, pack.name, store);
  if (cached) return cached;
  const encoder = usesVorbis
    ? wrapEncoderWithCache(getEncoder, VORBIS_FINGERPRINT, cache)
    : undefined;
  const gameOptions: GamePackOptions | undefined =
    pack.format === 'game_assets'
      ? {
          stageAudio: store,
          ...(impacts ? { impacts } : {}),
          ...(ui ? { uiEntries: entriesByExport, fontSources } : {}),
          ambienceSources: collectWorldSourceFiles(worlds),
          ...(worldAmbience ? { worldAmbience } : {}),
          ...(cache.enabled ? { transformGlbs: createCachedGlbTransform(cache) } : {}),
        }
      : undefined;
  const compiled = await compilePack(pack, assets, artifacts, exports, encoder, gameOptions);
  const withHashes = compiled.map((file) => {
    const bytes = file.bytes;
    return hashedArtifact(file, digest(bytes), file.path, bytes.byteLength);
  });
  writeCacheBinary(
    cache,
    key,
    {
      files: withHashes.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        byteCount: file.byteLength,
      })),
    },
    withHashes,
  );
  return withHashes;
};

export const createLazyVorbisGetter = (signal?: AbortSignal): (() => Promise<PackEncoder>) => {
  let promise: Promise<PackEncoder> | null = null;
  return () => {
    if (!promise) promise = createVorbisEncoder(signal);
    return promise;
  };
};
