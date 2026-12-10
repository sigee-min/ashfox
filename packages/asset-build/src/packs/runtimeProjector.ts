import {
  readGlbAshfoxMeta,
  GAME_WIRE_LIMITS,
  isStreamedSoundVariant,
  type GameSoundVariant,
  type CrowdBatMetadata,
  type ModelColliderSet,
  type ModelDamageStateMeta,
  type SdkManifestAsset,
} from '@ashfox/engine-core';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type CatalogAsset } from '../bundle/contract';
import type { IndexedCatalogAssetFiles } from './sourceIndex';

interface CatalogHooksMeta {
  readonly colliders?: ModelColliderSet;
  readonly damageState?: ModelDamageStateMeta;
}

export type SoundVariantMeta = Extract<
  CatalogAsset['metadata'],
  { readonly variants: readonly unknown[] }
>['variants'][number];

interface RuntimeAssetResolveAdapter {
  readonly readBytes: (path: string) => Uint8Array | undefined;
  readonly emitAssetPath: (
    catalogPath: string | undefined,
    targetName: string,
  ) => string | undefined;
}

export const readCatalogHooksMeta = (
  hooksPath: string | undefined,
  readBytes: (path: string) => Uint8Array | undefined,
): CatalogHooksMeta => {
  if (!hooksPath) return {};
  const bytes = readBytes(hooksPath);
  if (!bytes) return {};
  try {
    const parsed = JSON.parse(decodeUtf8(bytes)) as {
      colliders?: ModelColliderSet;
      damageState?: ModelDamageStateMeta;
    };
    return {
      ...(parsed.colliders !== undefined ? { colliders: parsed.colliders } : {}),
      ...(parsed.damageState !== undefined ? { damageState: parsed.damageState } : {}),
    };
  } catch {
    return {};
  }
};

export const readCatalogCrowdMeta = (
  sourceId: string,
  sourceFiles: IndexedCatalogAssetFiles,
  readBytes: (path: string) => Uint8Array | undefined,
  emitAssetPath: (catalogPath: string | undefined, targetName: string) => string | undefined,
): SdkManifestAsset['crowd'] => {
  if (!sourceFiles.batBinPath || !sourceFiles.batJsonPath) return undefined;
  const binPath = emitAssetPath(sourceFiles.batBinPath, `${sourceId}.bat.bin`);
  const jsonBytes = readBytes(sourceFiles.batJsonPath);
  const metaPath = emitAssetPath(sourceFiles.batJsonPath, `${sourceId}.bat.json`);
  if (!binPath || !metaPath || !jsonBytes) return undefined;
  try {
    const parsed = JSON.parse(decodeUtf8(jsonBytes)) as CrowdBatMetadata;
    return {
      texture: binPath,
      meta: metaPath,
      boneCount: parsed.boneCount,
      texelsPerBone: parsed.texelsPerBone,
      width: parsed.width,
      height: parsed.height,
      fps: parsed.fps,
      format: parsed.format,
      ...(parsed.normalScale ? { normalScale: parsed.normalScale } : {}),
      clips: parsed.clips,
    };
  } catch {
    return undefined;
  }
};

export const readCatalogVfxSpec = (
  sourceId: string,
  specPath: string | undefined,
  readBytes: (path: string) => Uint8Array | undefined,
): { readonly loop: 'once' | 'loop'; readonly durationSeconds: number } | undefined => {
  if (!specPath) return undefined;
  const bytes = readBytes(specPath);
  if (!bytes) return undefined;
  const spec = JSON.parse(decodeUtf8(bytes)) as { loop?: unknown; durationSeconds?: unknown };
  if ((spec.loop !== 'once' && spec.loop !== 'loop') || typeof spec.durationSeconds !== 'number') {
    throw new BuildFailure('pack.source', `${sourceId}: VFX spec lacks loop or durationSeconds`);
  }
  return { loop: spec.loop, durationSeconds: spec.durationSeconds };
};

export const projectSoundVariantBase = (
  variant: SoundVariantMeta,
  file: string,
): GameSoundVariant => {
  const sampleRate = GAME_WIRE_LIMITS.soundSampleRate;
  if (variant.sampleRate !== sampleRate)
    throw new BuildFailure('pack.source', `${variant.id}: expected ${sampleRate} Hz sound`);
  return {
    id: variant.id,
    file,
    durationSeconds: variant.frames / sampleRate,
    sampleRate,
    channels: variant.channels,
    frames: variant.frames,
    playback: variant.playback,
    stream: isStreamedSoundVariant(variant.playback.kind, variant.frames, sampleRate),
  };
};

const projectSoundSdkAsset = (
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  resolve: RuntimeAssetResolveAdapter,
): SdkManifestAsset => {
  const variantsMeta = 'variants' in source.metadata ? source.metadata.variants : [];
  const variants = variantsMeta.map((variant) =>
    projectSoundVariantBase(
      variant,
      resolve.emitAssetPath(sourceFiles.wavPaths.get(variant.id), `${variant.id}.wav`) ?? '',
    ),
  );
  return {
    id: source.id,
    kind: 'sound',
    codec: 'wav',
    variants,
    ...(sourceFiles.hooksPath ? { hooks: sourceFiles.hooksPath } : {}),
  };
};

const projectWorldSdkAsset = (
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
): SdkManifestAsset => {
  const worldJsonPath = sourceFiles.worldMetaPath;
  const horizonPath =
    source.files.find((f) => f.path.endsWith('world_horizon.glb'))?.path ?? sourceFiles.glbPath;
  return {
    id: source.id,
    kind: 'world',
    ...(worldJsonPath ? { path: worldJsonPath, meta: worldJsonPath } : {}),
    ...(horizonPath ? { model: horizonPath } : {}),
  };
};

const readCatalogGlbMeta = (
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  readBytes: (path: string) => Uint8Array | undefined,
): { readonly rig?: SdkManifestAsset['rig']; readonly armor?: SdkManifestAsset['armor'] } => {
  if (source.kind !== 'model' || !sourceFiles.glbPath) return {};
  const glbBytes = readBytes(sourceFiles.glbPath);
  return glbBytes ? readGlbAshfoxMeta(glbBytes) : {};
};

/** Single canonical CatalogAsset -> RuntimeManifestAsset projector shared by game packs and runtime SDKs. */
export const projectCatalogRuntimeAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  resolve: RuntimeAssetResolveAdapter,
): SdkManifestAsset | null => {
  if (source.kind === 'pack') return null;
  if (source.kind === 'world') return projectWorldSdkAsset(source, sourceFiles);
  if (source.kind === 'sound') return projectSoundSdkAsset(source, sourceFiles, resolve);
  if (source.kind === 'sprite') {
    const image = resolve.emitAssetPath(sourceFiles.pngPath, `${source.id}.png`);
    return { id: bindingId, kind: 'sprite', ...(image ? { image } : {}) };
  }
  const model = resolve.emitAssetPath(sourceFiles.glbPath, `${source.id}.glb`);
  const meta = resolve.emitAssetPath(sourceFiles.structureMetaPath, `${source.id}.structure.json`);
  const vfxSpec = resolve.emitAssetPath(sourceFiles.vfxSpecPath, `${source.id}.vfx.json`);
  const hooksMeta = readCatalogHooksMeta(sourceFiles.hooksPath, resolve.readBytes);
  const crowd = readCatalogCrowdMeta(
    source.id,
    sourceFiles,
    resolve.readBytes,
    resolve.emitAssetPath,
  );
  const glbMeta = readCatalogGlbMeta(source, sourceFiles, resolve.readBytes);
  const clips = 'clips' in source.metadata ? source.metadata.clips : undefined;
  return {
    id: bindingId,
    kind: source.kind,
    ...(model ? { model } : {}),
    ...(meta ? { meta } : {}),
    ...(vfxSpec ? { vfxSpec } : {}),
    ...(sourceFiles.hooksPath ? { hooks: sourceFiles.hooksPath } : {}),
    ...(clips ? { clips } : {}),
    ...(hooksMeta.colliders !== undefined ? { colliders: hooksMeta.colliders } : {}),
    ...(hooksMeta.damageState !== undefined ? { damageState: hooksMeta.damageState } : {}),
    ...glbMeta,
    ...(crowd ? { crowd } : {}),
  };
};
