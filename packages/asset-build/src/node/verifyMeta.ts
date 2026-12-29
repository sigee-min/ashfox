import { diagnosticDetails } from '@ashfox/internal-contracts';
import {
  isDeliveryPath,
  SPRITE_PROFILES,
  SPRITE_CANVAS_MAX,
  validateDirectoryCueLinks,
  type DirectoryWorkspace,
  type GlbPerformanceMetrics,
  type WorkspaceCueModelTarget,
} from '@ashfox/engine-core/exports/nonWorld';
import { readPlayback } from '../bundle/audio';
import {
  BuildFailure,
  type CatalogMetadata,
  type MetadataByKind,
  type FailureDiagnostic,
} from '../bundle/contract';
import { cacheShape, type Guard } from './cacheShape';
import { fail, record } from './verifyIo';

const {
  text,
  number,
  count,
  boolean,
  array,
  literal,
  tuple,
  union,
  fields,
  record: shape,
} = cacheShape;

const positiveCount: Guard<number> = (value): value is number => count(value) && value > 0;
const nonNegativeNumber: Guard<number> = (value): value is number => number(value) && value >= 0;
const positiveNumber: Guard<number> = (value): value is number => number(value) && value > 0;
const nonEmptyText: Guard<string> = (value): value is string => text(value) && value.length > 0;
const isArchiveField: Guard<string | null> = (value): value is string | null =>
  value === null || (isDeliveryPath(value) && value.endsWith('.zip'));
const isSpriteAxis: Guard<number> = (value): value is number =>
  positiveCount(value) && value <= SPRITE_CANVAS_MAX;

export const performanceMetrics: Guard<GlbPerformanceMetrics> = shape({
  ...fields(
    count,
    'glbBytes',
    'drawCalls',
    'triangles',
    'lod1Triangles',
    'lod2Triangles',
    'lod2DrawCalls',
    'textureCount',
    'materialCount',
    'samplerCount',
    'estimatedVramBytes',
    'unquantizedPrimitives',
  ),
  ...fields(boolean, 'hasLod1', 'hasLod2', 'skinned'),
  extensionsUsed: array(text),
});

const packMetadata: Guard<MetadataByKind['pack']> = union(
  shape({
    resourceRoot: literal('game-assets'),
    manifest: literal('manifest.json'),
    archive: isArchiveField,
  }),
  shape({
    minecraftVersion: nonEmptyText,
    resourceRoot: literal('resource-pack'),
    archive: isArchiveField,
  }),
);

const modelClip = shape({ name: text, clipId: text, durationSeconds: nonNegativeNumber });
const modelMetadata: Guard<MetadataByKind['model']> = union(
  shape({ clips: array(modelClip) }),
  shape({ clips: array(modelClip), performance: performanceMetrics }),
);

const structureFields = {
  size: tuple(positiveCount, positiveCount, positiveCount),
  ...fields(count, 'blockCount', 'interiorCells', 'zoneCount', 'lightCount', 'interactableCount'),
};
const structureMetadata: Guard<MetadataByKind['structure']> = union(
  shape(structureFields),
  shape({ ...structureFields, performance: performanceMetrics }),
);

const vfxMetadata: Guard<MetadataByKind['vfx']> = shape({
  durationSeconds: positiveNumber,
  fps: positiveCount,
  ...fields(count, 'drawCalls', 'triangles', 'particleCount'),
});

const spriteMetadata: Guard<MetadataByKind['sprite']> = shape({
  width: isSpriteAxis,
  height: isSpriteAxis,
  profile: literal(...SPRITE_PROFILES),
});

const worldMetadata: Guard<MetadataByKind['world']> = shape({});

const audioVariantShape = shape({
  id: text,
  frames: positiveCount,
  sampleRate: literal(48000),
  channels: literal(1, 2),
  playback: cacheShape.object,
  ...fields(number, 'peak', 'rms', 'dc', 'seamDelta', 'maxAdjacentDelta'),
});

const requireShape = <T>(guard: Guard<T>, value: unknown, message: string): T =>
  guard(value) ? value : fail(message);

const verifySoundMetadata = (value: unknown): MetadataByKind['sound'] => {
  const r = record(value, ['variants']);
  if (!Array.isArray(r.variants)) return fail('Invalid variants');
  return {
    variants: r.variants.map((raw) => {
      const variant = requireShape(audioVariantShape, raw, 'Invalid audio metadata');
      return { ...variant, playback: readPlayback(variant.playback, variant.frames) };
    }),
  };
};

/** Validate closed metadata and return its correlated kind. */
export const verifyAssetMetadata = (kind: unknown, value: unknown): CatalogMetadata => {
  switch (kind) {
    case 'pack':
      return { kind, metadata: requireShape(packMetadata, value, 'Invalid pack metadata') };
    case 'sprite':
      return { kind, metadata: requireShape(spriteMetadata, value, 'Invalid sprite metadata') };
    case 'model':
      return { kind, metadata: requireShape(modelMetadata, value, 'Invalid model metadata') };
    case 'structure':
      return {
        kind,
        metadata: requireShape(structureMetadata, value, 'Invalid structure metadata'),
      };
    case 'vfx':
      return { kind, metadata: requireShape(vfxMetadata, value, 'Invalid vfx metadata') };
    case 'world':
      return { kind, metadata: requireShape(worldMetadata, value, 'Invalid world metadata') };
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
