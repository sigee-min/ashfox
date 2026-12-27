import {
  GAME_ASSETS_FORMAT,
  GAME_ASSETS_VERSION,
  GAME_WIRE_LIMITS,
  isStreamedSoundVariant,
  readGameAssetsManifest,
  type CrowdBatMetadata,
  type GameSoundVariant,
  type ModelColliderSet,
  type ModelDamageStateMeta,
} from '@ashfox/engine-core/exports/nonWorld';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type CatalogAsset } from '../bundle/contract';
import type { IndexedCatalogAssetFiles } from './sourceIndex';
import type { RuntimeAsset } from './game/contract';

export type SoundVariantMeta = CatalogAsset<'sound'>['metadata']['variants'][number];

const validateModelMeta = (
  source: string,
  filePath: string,
  byteLength: number,
  extra: Readonly<Record<string, unknown>>,
): void => {
  readGameAssetsManifest(
    {
      format: GAME_ASSETS_FORMAT,
      version: GAME_ASSETS_VERSION,
      assets: [
        {
          id: 'meta',
          kind: 'model',
          files: [{ path: filePath, sha256: '0'.repeat(64), byteLength }],
          model: 'model.glb',
          coordinateSystem: 'gltf2',
          unitsPerMeter: 1,
          clips: [],
          requiredExtensions: [],
          ...extra,
        },
      ],
    },
    (message) => {
      throw new BuildFailure('pack.source', `${source}: ${message}`);
    },
  );
};

export const readCatalogHooksMeta = (
  hooksPath: string | undefined,
  clips: CatalogAsset<'model'>['metadata']['clips'],
  readBytes: (path: string) => Uint8Array | undefined,
): { readonly colliders?: ModelColliderSet; readonly damageState?: ModelDamageStateMeta } => {
  if (!hooksPath) return {};
  const bytes = readBytes(hooksPath);
  if (!bytes) throw new BuildFailure('pack.source', `${hooksPath}: missing hooks input`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(bytes));
  } catch {
    throw new BuildFailure('pack.source', `${hooksPath}: malformed hooks JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BuildFailure('pack.source', `${hooksPath}: invalid hooks document`);
  }
  const record = parsed as Readonly<Record<string, unknown>>;
  const hooks = {
    ...(Object.hasOwn(record, 'colliders') ? { colliders: record.colliders } : {}),
    ...(Object.hasOwn(record, 'damageState') ? { damageState: record.damageState } : {}),
  };
  if (Object.hasOwn(hooks, 'colliders') || Object.hasOwn(hooks, 'damageState')) {
    validateModelMeta(hooksPath, hooksPath, bytes.byteLength, { ...hooks, clips });
  }
  return hooks as {
    readonly colliders?: ModelColliderSet;
    readonly damageState?: ModelDamageStateMeta;
  };
};

export const readCatalogCrowdMeta = (
  sourceId: string,
  sourceFiles: IndexedCatalogAssetFiles,
  readBytes: (path: string) => Uint8Array | undefined,
  emitAssetPath: (catalogPath: string | undefined, targetName: string) => string | undefined,
): Extract<RuntimeAsset, { kind: 'model' }>['crowd'] => {
  const { batBinPath, batJsonPath } = sourceFiles;
  if (!batBinPath && !batJsonPath) return undefined;
  if (!batBinPath || !batJsonPath)
    throw new BuildFailure('pack.source', `${sourceId}: incomplete BAT pair`);
  const binBytes = readBytes(batBinPath);
  const jsonBytes = readBytes(batJsonPath);
  if (!binBytes || !jsonBytes)
    throw new BuildFailure('pack.source', `${sourceId}: missing BAT input`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(jsonBytes));
  } catch {
    throw new BuildFailure('pack.source', `${sourceId}: malformed BAT metadata JSON`);
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.hasOwn(parsed, 'texture') ||
    Object.hasOwn(parsed, 'meta')
  ) {
    throw new BuildFailure('pack.source', `${sourceId}: invalid BAT metadata`);
  }
  const batBinTarget = `${sourceId}.bat.bin`;
  const batJsonTarget = `${sourceId}.bat.json`;
  validateModelMeta(sourceId, batBinTarget, binBytes.byteLength, {
    crowd: { ...parsed, texture: batBinTarget, meta: batJsonTarget },
  });
  const meta = parsed as CrowdBatMetadata;
  const maxAxis = GAME_WIRE_LIMITS.crowdBatMaxAxis;
  const expectedBytes = meta.width * meta.height * GAME_WIRE_LIMITS.crowdBatBytesPerTexel;
  if (
    meta.width > maxAxis ||
    meta.height > maxAxis ||
    expectedBytes > GAME_WIRE_LIMITS.crowdBatMaxBytes ||
    binBytes.byteLength !== expectedBytes
  ) {
    throw new BuildFailure('pack.source', `${sourceId}: invalid BAT binary size`);
  }
  const binPath = emitAssetPath(batBinPath, batBinTarget);
  const metaPath = emitAssetPath(batJsonPath, batJsonTarget);
  if (!binPath || !metaPath)
    throw new BuildFailure('pack.source', `${sourceId}: failed to emit BAT pair`);
  return {
    schemaVersion: meta.schemaVersion,
    texture: binPath,
    meta: metaPath,
    boneCount: meta.boneCount,
    texelsPerBone: meta.texelsPerBone,
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    format: meta.format,
    ...(meta.normalScale ? { normalScale: meta.normalScale } : {}),
    clips: meta.clips,
  };
};

export const readCatalogVfxSpec = (
  sourceId: string,
  specPath: string | undefined,
  readBytes: (path: string) => Uint8Array | undefined,
):
  | {
      readonly loop: 'once' | 'loop';
      readonly durationSeconds: number;
      readonly markStartSeconds: number;
    }
  | undefined => {
  if (!specPath) return undefined;
  const bytes = readBytes(specPath);
  if (!bytes) return undefined;
  const spec = JSON.parse(decodeUtf8(bytes)) as {
    loop?: unknown;
    durationSeconds?: unknown;
    markStartSeconds?: unknown;
  };
  if (
    (spec.loop !== 'once' && spec.loop !== 'loop') ||
    typeof spec.durationSeconds !== 'number' ||
    typeof spec.markStartSeconds !== 'number'
  ) {
    throw new BuildFailure(
      'pack.source',
      `${sourceId}: VFX spec lacks loop, durationSeconds or markStartSeconds`,
    );
  }
  return {
    loop: spec.loop,
    durationSeconds: spec.durationSeconds,
    markStartSeconds: spec.markStartSeconds,
  };
};

export const planSoundVariantCodec = (
  variant: SoundVariantMeta,
  filePath: string,
  packAudio: 'wav' | 'ogg',
  canEncode: boolean,
) => {
  const sampleRate = GAME_WIRE_LIMITS.soundSampleRate;
  if (variant.sampleRate !== sampleRate)
    throw new BuildFailure('pack.source', `${variant.id}: expected ${sampleRate} Hz sound`);
  const projected: GameSoundVariant = {
    id: variant.id,
    file: filePath,
    durationSeconds: variant.frames / sampleRate,
    sampleRate,
    channels: variant.channels,
    frames: variant.frames,
    playback: variant.playback,
    stream: isStreamedSoundVariant(variant.playback.kind, variant.frames, sampleRate),
  };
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
