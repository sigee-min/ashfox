import { readBakedPlayback, SOUND_PROFILES, type SoundProduct } from '@ashfox/audio-core';
import {
  validateAssetDeclarations,
  type NativeSourceMetadata,
  type WorkspaceCueModelTarget,
  type GlbPerformanceMetrics,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type MetadataByKind, type FailureDiagnostic } from '../bundle/contract';
import type { ProductKind } from '../bundle/delivery/contract';
import { verifyAssetMetadata } from './verifyMeta';
import { SPRITE_ARTIFACT_SUFFIXES, type SpriteArtifactSuffix } from '../bundle/delivery/sprite';
import { cacheShape, type Guard } from './cacheShape';
import type { PackageInterfaceDigest, TargetExportSpec, TargetOutput } from './workerCore';

/** Version of the derived metadata families, part of every disk-cache fingerprint. */
export const CACHE_SCHEMA_VERSION = 'ashfox-disk-cache:v4';

export interface BlobLayout {
  readonly count: number;
  readonly byteLength: (index: number) => number;
  readonly readBlobs: () => readonly Uint8Array[];
}

export type BinaryGuard<M> = (value: unknown, blobs: BlobLayout) => value is M;

const matchingBlobLengths = (blobs: BlobLayout, lengths: readonly number[]): boolean =>
  blobs.count === lengths.length &&
  lengths.every((length, index) => blobs.byteLength(index) === length);

const {
  text,
  number,
  count,
  hash,
  sha256Digest,
  safePath,
  fields,
  record,
  array,
  dictionary,
  literal,
  optional,
  union,
} = cacheShape;

const sourceMetadata = cacheShape.record({
  kind: cacheShape.union(cacheShape.kind, cacheShape.literal('module')),
  id: cacheShape.text,
  imports: cacheShape.array(cacheShape.text),
  outputs: cacheShape.array(cacheShape.output),
  cameraImports: optional(array(text)),
  structureImports: optional(array(text)),
  surfaceImports: optional(array(text)),
  needsStructureDesigns: optional(cacheShape.boolean),
  variantIds: optional(array(text)),
});
const validSourceMetadata = (value: unknown): value is NativeSourceMetadata => {
  if (!sourceMetadata(value)) return false;
  if (value.variantIds !== undefined && value.kind !== 'model') return false;
  if ((value.kind === 'structure') !== (value.needsStructureDesigns !== undefined)) return false;
  if (value.surfaceImports && value.kind !== 'module') return false;
  if (value.kind === 'module') return value.outputs.length === 0;
  validateAssetDeclarations(value.kind, value.outputs, [], value.id);
  return true;
};

export const cacheJson = {
  sourceMetadata: dictionary(validSourceMetadata),
  modularityIndex: dictionary(record({ inlineSchema: cacheShape.boolean, blocks: array(text) })),
  packageInterface: record({ interfaceHash: sha256Digest }),
  modelWorkspace: record({ hash: sha256Digest }),
  buildIdentity: record({ sourceHash: sha256Digest, buildKey: sha256Digest }),
};

const position = record({ offset: count, line: count, column: count });
const span = record({ start: position, end: position });
const cueSummary: Guard<WorkspaceCueModelTarget> = record({
  modelId: text,
  filePath: text,
  anchors: array(text),
  cues: array(
    record({
      clip: text,
      time: number,
      kind: literal('sound', 'vfx', 'event'),
      name: text,
      anchor: optional(text),
    }),
  ),
});
const diagnostic: Guard<FailureDiagnostic> = record({
  severity: optional(literal('error', 'warning')),
  code: text,
  file: optional(text),
  message: text,
  hint: optional(text),
  location: optional(record({ file: text, line: count, column: count, span: optional(span) })),
});

const performance: Guard<GlbPerformanceMetrics> = record({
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
  ...fields(cacheShape.boolean, 'hasLod1', 'hasLod2', 'skinned'),
  extensionsUsed: array(text),
});
const nullableText = union(text, literal(null));
const nullableCount = union(count, literal(null));
const lineage = record({
  policy: literal('ashfox-export-lineage'),
  target: record({
    id: literal('minecraft.java_block', 'minecraft.bedrock', 'minecraft.java.geckolib5', 'gltf.2'),
    version: text,
  }),
  ...fields(
    text,
    'projectId',
    'revision',
    'rootPath',
    'packageName',
    'entryName',
    'entryPath',
    'workspaceHash',
    'closureHash',
    'buildKey',
    'compilerFingerprint',
    'productHash',
  ),
  entrypoints: array(text),
  textures: array(
    record({
      id: text,
      path: nullableText,
      coverageIds: array(text),
      embeddedImageIndex: nullableCount,
      embeddedSha256: nullableText,
      pngSha256: nullableText,
      byteLength: nullableCount,
    }),
  ),
  files: array(
    record({
      kind: literal('json', 'binary', 'blob-copy'),
      role: literal(
        'model',
        'blockstate',
        'geometry',
        'animation',
        'texture',
        'buffer',
        'manifest',
      ),
      path: safePath,
      contentType: text,
      sha256: nullableText,
      byteLength: nullableCount,
    }),
  ),
});

const targetMetadata = record({
  targetName: text,
  files: array(record({ path: safePath, byteCount: count, sha256: hash })),
  lineageTemplate: optional(lineage),
  performance: optional(performance),
  diagnostics: optional(array(diagnostic)),
});

export const cacheMetadata = {
  position,
  cueSummary,
  diagnostics: array(diagnostic),
};

interface CachedFileMeta {
  readonly path: string;
  readonly byteCount: number;
  readonly sha256: string;
}

type CachedBuildKind = Exclude<ProductKind, 'sound' | 'sprite'>;

interface CachedSpriteFileMeta {
  readonly suffix: SpriteArtifactSuffix;
  readonly byteCount: number;
  readonly sha256: string;
}

export type CachedSpriteEntry = Omit<CachedCheckBuildEntry, 'productKind'> & {
  readonly productKind: 'sprite';
  readonly metadata: MetadataByKind['sprite'];
  readonly files: readonly CachedSpriteFileMeta[];
};

export type CachedBuildEntry<K extends CachedBuildKind = CachedBuildKind> = {
  readonly [P in K]: Omit<CachedCheckBuildEntry, 'productKind'> & {
    readonly productKind: P;
    readonly metadata: MetadataByKind[P];
    readonly targets: readonly (Omit<TargetOutput, 'files'> & {
      readonly files: readonly CachedFileMeta[];
    })[];
  };
}[K];

export interface CachedSoundEntry {
  readonly sounds: readonly Omit<SoundProduct, 'wav'>[];
  readonly wavHashes: readonly string[];
}

export interface CachedCheckBuildEntry {
  readonly productKind: ProductKind;
  readonly pkgInterfaces?: readonly PackageInterfaceDigest[];
  readonly cueSummary?: WorkspaceCueModelTarget;
  readonly warnings?: readonly FailureDiagnostic[];
}

const entryExtras = {
  pkgInterfaces: optional(array(record({ name: text, interfaceHash: sha256Digest }))),
  cueSummary: optional(cueSummary),
  warnings: optional(cacheMetadata.diagnostics),
};
const playback = union(
  record({ kind: literal('oneshot') }),
  record({ kind: literal('loop'), startFrame: count, endFrame: count }),
);
const soundStats = fields(number, 'peak', 'rms', 'dc', 'seamDelta', 'maxAdjacentDelta');
const validMetadata = (kind: ProductKind, metadata: unknown): boolean => {
  try {
    verifyAssetMetadata(kind, metadata);
    return true;
  } catch (error) {
    if (error instanceof BuildFailure) return false;
    throw error;
  }
};
const validSpriteMetadata = (metadata: unknown): metadata is MetadataByKind['sprite'] =>
  validMetadata('sprite', metadata);
const buildEntry = record({
  productKind: literal('model', 'structure', 'vfx', 'world'),
  metadata: cacheShape.object,
  ...entryExtras,
  targets: array(targetMetadata),
});
const spriteFileMetadata = record({
  suffix: literal(
    SPRITE_ARTIFACT_SUFFIXES.png,
    SPRITE_ARTIFACT_SUFFIXES.nineSlice,
    SPRITE_ARTIFACT_SUFFIXES.hooks,
  ),
  byteCount: count,
  sha256: hash,
});
const spriteEntry = record({
  productKind: literal('sprite'),
  metadata: cacheShape.object,
  ...entryExtras,
  files: array(spriteFileMetadata),
});
const checkEntry = record({ productKind: cacheShape.kind, ...entryExtras });
const soundEntry = record({
  sounds: array(
    record({
      id: text,
      profile: literal(...SOUND_PROFILES),
      variant: safePath,
      ...fields(count, 'frames', 'rawFrames'),
      sample_rate: literal(48000),
      channels: literal(1, 2),
      playback,
      ...soundStats,
    }),
  ),
  wavHashes: array(hash),
});

const validTargetFiles = (target: CachedBuildEntry['targets'][number]): boolean =>
  target.files.length > 0 &&
  new Set(target.files.map((file) => file.path.toLowerCase())).size === target.files.length &&
  !target.files.some((file) => file.byteCount === 0);
// The extracted export lineage is the canonical inventory for model and structure exports.
const hasLineageArtifacts = (
  target: CachedBuildEntry['targets'][number],
  paths: ReadonlyMap<string, Uint8Array>,
): boolean =>
  lineage(target.lineageTemplate) &&
  target.lineageTemplate.entrypoints.length > 0 &&
  target.lineageTemplate.files.length > 0 &&
  target.lineageTemplate.entrypoints.every((path) => paths.has(path)) &&
  target.lineageTemplate.files.every((file) => paths.has(file.path));

const hasSpriteArtifacts = (
  metadata: MetadataByKind['sprite'],
  files: readonly CachedSpriteFileMeta[],
): boolean => {
  const suffixes = new Set(files.map((file) => file.suffix));
  return (
    files.length > 0 &&
    suffixes.size === files.length &&
    !files.some((file) => file.byteCount === 0) &&
    suffixes.has(SPRITE_ARTIFACT_SUFFIXES.png) &&
    (metadata.profile !== 'ui_9slice' || suffixes.has(SPRITE_ARTIFACT_SUFFIXES.nineSlice))
  );
};

const validEntryExtras = (value: CachedCheckBuildEntry): boolean =>
  value.productKind !== 'model' ||
  (value.pkgInterfaces !== undefined &&
    value.pkgInterfaces.length > 0 &&
    value.cueSummary !== undefined);
const validBuildEntry = <K extends ProductKind>(
  value: unknown,
  kind: K,
): value is CachedBuildEntry<Extract<K, CachedBuildKind>> =>
  buildEntry(value) &&
  value.productKind === kind &&
  validMetadata(value.productKind, value.metadata) &&
  validEntryExtras(value) &&
  value.targets.length > 0 &&
  value.targets.every(validTargetFiles) &&
  new Set(value.targets.map((target) => target.targetName)).size === value.targets.length;
const validSoundEntry = (value: unknown): value is CachedSoundEntry =>
  soundEntry(value) &&
  value.sounds.length > 0 &&
  value.sounds.length === value.wavHashes.length &&
  value.sounds.every(
    (sound) =>
      readBakedPlayback(sound.playback, sound.frames) !== null && sound.rawFrames >= sound.frames,
  ) &&
  new Set(value.sounds.map((sound) => sound.variant)).size === value.sounds.length;

export const validateSpriteEntry: BinaryGuard<CachedSpriteEntry> = (
  value,
  blobs,
): value is CachedSpriteEntry =>
  spriteEntry(value) &&
  validSpriteMetadata(value.metadata) &&
  hasSpriteArtifacts(value.metadata, value.files) &&
  matchingBlobLengths(
    blobs,
    value.files.map((file) => file.byteCount),
  );

export const validateSoundEntry: BinaryGuard<CachedSoundEntry> = (
  value,
  blobs,
): value is CachedSoundEntry =>
  validSoundEntry(value) &&
  matchingBlobLengths(
    blobs,
    value.sounds.map((sound) => 44 + sound.frames * sound.channels * 2),
  );

export const checkBuildEntry =
  (kind: CachedCheckBuildEntry['productKind']): Guard<CachedCheckBuildEntry> =>
  (value): value is CachedCheckBuildEntry =>
    checkEntry(value) && kind === value.productKind && validEntryExtras(value);

export const validateBuildEntry =
  (
    kind: CachedCheckBuildEntry['productKind'],
    targets: readonly Pick<TargetExportSpec, 'name' | 'format'>[],
    hasRequiredArtifacts: (
      entry: CachedBuildEntry,
      target: Pick<TargetExportSpec, 'name' | 'format'>,
      files: ReadonlyMap<string, Uint8Array>,
    ) => boolean,
  ): BinaryGuard<CachedBuildEntry> =>
  (value, blobs): value is CachedBuildEntry => {
    if (
      !validBuildEntry(value, kind) ||
      value.targets.length !== targets.length ||
      !matchingBlobLengths(
        blobs,
        value.targets.flatMap((target) => target.files.map((file) => file.byteCount)),
      )
    )
      return false;
    const content = blobs.readBlobs();
    let offset = 0;
    return value.targets.every((target, index) => {
      const expected = targets[index]!;
      const files = new Map(target.files.map((file) => [file.path, content[offset++]!]));
      return (
        target.targetName === expected.name &&
        hasRequiredArtifacts(value, expected, files) &&
        ((value.productKind !== 'model' &&
          (value.productKind !== 'structure' || expected.format !== 'glb')) ||
          hasLineageArtifacts(target, files))
      );
    });
  };

const stageMeta = record({
  glbCount: count,
  sharedPaths: array(safePath),
  byteCounts: array(count),
});
const packMeta = record({
  files: array(record({ path: safePath, sha256: hash, byteCount: count })),
});
const oggMeta = record({ ok: literal(true), byteCount: count });

interface CachedGlbStageMeta {
  readonly glbCount: number;
  readonly sharedPaths: readonly string[];
  readonly byteCounts: readonly number[];
}

export const validateOggEntry: BinaryGuard<{ readonly ok: true; readonly byteCount: number }> = (
  value,
  blobs,
): value is { readonly ok: true; readonly byteCount: number } =>
  oggMeta(value) && value.byteCount > 0 && matchingBlobLengths(blobs, [value.byteCount]);

export const validateGlbStageEntry =
  (glbCount: number, occupied: ReadonlySet<string>): BinaryGuard<CachedGlbStageMeta> =>
  (value, blobs): value is CachedGlbStageMeta =>
    stageMeta(value) &&
    value.glbCount === glbCount &&
    value.byteCounts.length === value.glbCount + value.sharedPaths.length &&
    value.byteCounts.every((length) => length > 0) &&
    new Set(value.sharedPaths.map((path) => path.toLowerCase())).size ===
      value.sharedPaths.length &&
    value.sharedPaths.every((path) => !occupied.has(path.toLowerCase())) &&
    matchingBlobLengths(blobs, value.byteCounts);

interface CachedPackMeta {
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly byteCount: number;
  }[];
}

export const validatePackEntry: BinaryGuard<CachedPackMeta> = (
  value,
  blobs,
): value is CachedPackMeta =>
  packMeta(value) &&
  value.files.length > 0 &&
  new Set(value.files.map((file) => file.path.toLowerCase())).size === value.files.length &&
  matchingBlobLengths(
    blobs,
    value.files.map((file) => file.byteCount),
  );
