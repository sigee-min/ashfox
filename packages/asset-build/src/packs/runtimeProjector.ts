import {
  GAME_WIRE_LIMITS,
  isStreamedSoundVariant,
  type GameSoundVariant,
  type CrowdBatMetadata,
  type ModelColliderSet,
  type ModelDamageStateMeta,
} from '@ashfox/engine-core/exports/nonWorld';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type CatalogAsset } from '../bundle/contract';
import type { IndexedCatalogAssetFiles } from './sourceIndex';
import type { RuntimeAsset } from './game/contract';

interface CatalogHooksMeta {
  readonly colliders?: ModelColliderSet;
  readonly damageState?: ModelDamageStateMeta;
}

export type SoundVariantMeta = CatalogAsset<'sound'>['metadata']['variants'][number];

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
): Extract<RuntimeAsset, { kind: 'model' }>['crowd'] => {
  if (!sourceFiles.batBinPath || !sourceFiles.batJsonPath) return undefined;
  const binPath = emitAssetPath(sourceFiles.batBinPath, `${sourceId}.bat.bin`);
  const jsonBytes = readBytes(sourceFiles.batJsonPath);
  const metaPath = emitAssetPath(sourceFiles.batJsonPath, `${sourceId}.bat.json`);
  if (!binPath || !metaPath || !jsonBytes) return undefined;
  try {
    const parsed = JSON.parse(decodeUtf8(jsonBytes)) as CrowdBatMetadata;
    if (parsed.schemaVersion !== GAME_WIRE_LIMITS.crowdBatVersion)
      throw new BuildFailure('pack.source', `${sourceId}: unsupported BAT schemaVersion`);
    return {
      schemaVersion: parsed.schemaVersion,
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
  } catch (error) {
    if (error instanceof BuildFailure) throw error;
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

const projectSoundVariantBase = (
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

export const planSoundVariantCodec = (
  variant: SoundVariantMeta,
  filePath: string,
  packAudio: 'wav' | 'ogg',
  canEncode: boolean,
) => {
  const projected = projectSoundVariantBase(variant, filePath);
  const transcode = projected.stream && packAudio === 'wav' && canEncode;
  const codec = transcode ? 'ogg' : packAudio;
  const loopMeta =
    variant.playback.kind === 'loop'
      ? {
          startSample: variant.playback.startFrame,
          lengthSamples: variant.playback.endFrame - variant.playback.startFrame,
        }
      : undefined;
  return { projected, transcode, codec, loopMeta };
};
