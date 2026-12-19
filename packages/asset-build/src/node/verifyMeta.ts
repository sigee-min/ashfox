import { diagnosticDetails } from '@ashfox/internal-contracts';
import {
  isDeliveryPath,
  SPRITE_PROFILES,
  validateDirectoryCueLinks,
  type DirectoryWorkspace,
  type SpriteProfile,
  type WorkspaceCueModelTarget,
} from '@ashfox/engine-core/exports/nonWorld';
import { isClosedContractRecord } from '@ashfox/internal-contracts';
import { readPlayback } from '../bundle/audio';
import {
  BuildFailure,
  type CatalogMetadata,
  type MetadataByKind,
  type FailureDiagnostic,
} from '../bundle/contract';
import type { GlbPerformanceMetrics } from '@ashfox/engine-core/exports/nonWorld';
import { readClosedRecord } from '../packs/game/read';
import { fail, record } from './verifyIo';

const PERF_KEYS = [
  'glbBytes',
  'drawCalls',
  'triangles',
  'lod1Triangles',
  'lod2Triangles',
  'lod2DrawCalls',
  'hasLod1',
  'hasLod2',
  'skinned',
  'textureCount',
  'materialCount',
  'samplerCount',
  'estimatedVramBytes',
  'unquantizedPrimitives',
  'extensionsUsed',
] as const;

const verifyPerformanceMetrics = (value: unknown): GlbPerformanceMetrics => {
  const failPerf = (message: string): never => {
    throw new BuildFailure('output.integrity', message, 3);
  };
  const r = readClosedRecord(value, PERF_KEYS, failPerf);
  const reqInt = (v: unknown): number => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
      failPerf('Invalid performance metadata');
    return v as number;
  };
  const reqBool = (v: unknown): boolean => {
    if (typeof v !== 'boolean') failPerf('Invalid performance metadata');
    return v as boolean;
  };
  if (!Array.isArray(r.extensionsUsed) || r.extensionsUsed.some((e) => typeof e !== 'string')) {
    failPerf('Invalid performance metadata');
  }
  return {
    glbBytes: reqInt(r.glbBytes),
    drawCalls: reqInt(r.drawCalls),
    triangles: reqInt(r.triangles),
    lod1Triangles: reqInt(r.lod1Triangles),
    lod2Triangles: reqInt(r.lod2Triangles),
    lod2DrawCalls: reqInt(r.lod2DrawCalls),
    hasLod1: reqBool(r.hasLod1),
    hasLod2: reqBool(r.hasLod2),
    skinned: reqBool(r.skinned),
    textureCount: reqInt(r.textureCount),
    materialCount: reqInt(r.materialCount),
    samplerCount: reqInt(r.samplerCount),
    estimatedVramBytes: reqInt(r.estimatedVramBytes),
    unquantizedPrimitives: reqInt(r.unquantizedPrimitives),
    extensionsUsed: r.extensionsUsed as string[],
  };
};

const isArchiveField = (archive: unknown): archive is string | null =>
  archive === null || (isDeliveryPath(archive) && archive.endsWith('.zip'));

const verifyPackMetadata = (value: unknown): MetadataByKind['pack'] => {
  if (isClosedContractRecord(value) && value.resourceRoot === 'game-assets') {
    const r = record(value, ['resourceRoot', 'manifest', 'archive']);
    if (r.manifest !== 'manifest.json' || !isArchiveField(r.archive))
      fail('Invalid game pack metadata');
    return {
      resourceRoot: 'game-assets',
      manifest: 'manifest.json',
      archive: r.archive as string | null,
    };
  }
  const r = record(value, ['minecraftVersion', 'resourceRoot', 'archive']);
  if (
    typeof r.minecraftVersion !== 'string' ||
    !r.minecraftVersion ||
    r.resourceRoot !== 'resource-pack' ||
    !isArchiveField(r.archive)
  )
    fail('Invalid pack metadata');
  return {
    minecraftVersion: r.minecraftVersion as string,
    resourceRoot: 'resource-pack',
    archive: r.archive as string | null,
  };
};

const verifyModelMetadata = (value: unknown): MetadataByKind['model'] => {
  const hasPerf = isClosedContractRecord(value) && 'performance' in value;
  const r = record(value, hasPerf ? ['clips', 'performance'] : ['clips']);
  if (!Array.isArray(r.clips)) return fail('Invalid clips');
  return {
    clips: r.clips.map((raw) => {
      const clip = record(raw, ['name', 'durationSeconds']);
      if (
        typeof clip.name !== 'string' ||
        typeof clip.durationSeconds !== 'number' ||
        !Number.isFinite(clip.durationSeconds) ||
        clip.durationSeconds < 0
      )
        fail('Invalid clip');
      return { name: clip.name as string, durationSeconds: clip.durationSeconds as number };
    }),
    ...(hasPerf ? { performance: verifyPerformanceMetrics(r.performance) } : {}),
  };
};

const verifyAudioVariantMetadata = (raw: unknown) => {
  const variant = record(raw, [
    'id',
    'frames',
    'sampleRate',
    'channels',
    'playback',
    'peak',
    'rms',
    'dc',
    'seamDelta',
    'maxAdjacentDelta',
  ]);
  if (
    typeof variant.id !== 'string' ||
    !Number.isSafeInteger(variant.frames) ||
    (variant.frames as number) <= 0 ||
    variant.sampleRate !== 48000 ||
    (variant.channels !== 1 && variant.channels !== 2)
  )
    fail('Invalid audio metadata');
  for (const key of ['peak', 'rms', 'dc', 'seamDelta', 'maxAdjacentDelta']) {
    if (typeof variant[key] !== 'number' || !Number.isFinite(variant[key]))
      fail('Invalid audio statistics');
  }
  return {
    id: variant.id as string,
    frames: variant.frames as number,
    sampleRate: 48000 as const,
    channels: variant.channels as 1 | 2,
    peak: variant.peak as number,
    rms: variant.rms as number,
    dc: variant.dc as number,
    seamDelta: variant.seamDelta as number,
    maxAdjacentDelta: variant.maxAdjacentDelta as number,
    playback: readPlayback(variant.playback, variant.frames as number),
  };
};

const requireNonNegativeInt = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    fail('Invalid structure metadata');
  return value as number;
};

const requireNonNegativeInts = <K extends string>(
  r: Record<string, unknown>,
  keys: readonly K[],
): Record<K, number> => {
  const out = {} as Record<K, number>;
  for (const k of keys) out[k] = requireNonNegativeInt(r[k]);
  return out;
};

const STRUCTURE_INT_KEYS = [
  'blockCount',
  'interiorCells',
  'zoneCount',
  'lightCount',
  'interactableCount',
] as const;

const verifyStructureMetadata = (value: unknown): MetadataByKind['structure'] => {
  const hasPerf = isClosedContractRecord(value) && 'performance' in value;
  const keys = ['size', ...STRUCTURE_INT_KEYS];
  const r = record(value, hasPerf ? [...keys, 'performance'] : keys);
  if (
    !Array.isArray(r.size) ||
    r.size.length !== 3 ||
    r.size.some((n) => !Number.isSafeInteger(n) || (n as number) < 1)
  ) {
    fail('Invalid structure metadata');
  }
  const s = r.size as [number, number, number];
  return {
    size: [s[0], s[1], s[2]],
    ...requireNonNegativeInts(r, STRUCTURE_INT_KEYS),
    ...(hasPerf && { performance: verifyPerformanceMetrics(r.performance) }),
  };
};

const VFX_INT_KEYS = ['drawCalls', 'triangles', 'particleCount'] as const;

const verifyVfxMetadata = (value: unknown): MetadataByKind['vfx'] => {
  const r = record(value, ['durationSeconds', 'fps', ...VFX_INT_KEYS]);
  if (
    typeof r.durationSeconds !== 'number' ||
    !Number.isFinite(r.durationSeconds) ||
    r.durationSeconds <= 0 ||
    !Number.isSafeInteger(r.fps) ||
    (r.fps as number) <= 0
  ) {
    fail('Invalid vfx metadata');
  }
  return {
    durationSeconds: r.durationSeconds as number,
    fps: r.fps as number,
    ...requireNonNegativeInts(r, VFX_INT_KEYS),
  };
};

const WORLD_INT_KEYS = [
  'size',
  'chunkSize',
  'chunkCount',
  'settlementCount',
  'roadCount',
  'riverCount',
  'scatterCount',
] as const;

const verifyWorldMetadata = (value: unknown): MetadataByKind['world'] => {
  const r = record(value, [...WORLD_INT_KEYS, 'seaLevel']);
  if (typeof r.seaLevel !== 'number' || !Number.isFinite(r.seaLevel)) {
    return fail('Invalid world metadata');
  }
  return {
    seaLevel: r.seaLevel as number,
    ...requireNonNegativeInts(r, WORLD_INT_KEYS),
  };
};

const SPRITE_PROFILE_SET = new Set<string>(SPRITE_PROFILES);

const verifySpriteMetadata = (value: unknown): MetadataByKind['sprite'] => {
  const r = record(value, ['width', 'height', 'profile']);
  if (![64, 128, 256].includes(r.width as number) || r.width !== r.height) {
    fail('Invalid sprite dimensions');
  }
  if (typeof r.profile !== 'string' || !SPRITE_PROFILE_SET.has(r.profile)) {
    fail('Invalid sprite profile');
  }
  return {
    width: r.width as number,
    height: r.height as number,
    profile: r.profile as SpriteProfile,
  };
};

const verifySoundMetadata = (value: unknown): MetadataByKind['sound'] => {
  const r = record(value, ['variants']);
  if (!Array.isArray(r.variants)) return fail('Invalid variants');
  return { variants: r.variants.map(verifyAudioVariantMetadata) };
};

/** Validate closed metadata and return its correlated kind. */
export const verifyAssetMetadata = (kind: unknown, value: unknown): CatalogMetadata => {
  switch (kind) {
    case 'pack':
      return { kind, metadata: verifyPackMetadata(value) };
    case 'sprite':
      return { kind, metadata: verifySpriteMetadata(value) };
    case 'model':
      return { kind, metadata: verifyModelMetadata(value) };
    case 'structure':
      return { kind, metadata: verifyStructureMetadata(value) };
    case 'vfx':
      return { kind, metadata: verifyVfxMetadata(value) };
    case 'world':
      return { kind, metadata: verifyWorldMetadata(value) };
    case 'sound':
      return { kind, metadata: verifySoundMetadata(value) };
    default:
      return fail('Invalid asset');
  }
};

/** Validates cross-domain cue references across workspace sound, vfx, and model entries. */
export const verifyWorkspaceCueLinks = (
  config: DirectoryWorkspace,
  sounds: readonly string[],
  vfx: readonly string[],
  models: readonly WorkspaceCueModelTarget[],
): readonly FailureDiagnostic[] => {
  const diagnostics = validateDirectoryCueLinks(config, { sounds, vfx, models });
  const mapped: FailureDiagnostic[] = diagnostics.map((d) => ({
    severity: d.severity,
    ...diagnosticDetails(d),
    code: d.code,
    file: d.source?.path ?? '.ashfoxworkspace',
    message: d.message,
    ...(d.hint !== undefined ? { hint: d.hint } : {}),
  }));
  const errors = mapped.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    const first = errors[0]!;
    throw new BuildFailure(first.code, first.message, 1, errors, first.hint);
  }
  return mapped;
};
