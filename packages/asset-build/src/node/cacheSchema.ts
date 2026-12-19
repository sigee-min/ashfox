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
import { ASSET_BUILD_KINDS, type AssetBuildKind } from '../entries/table';
import { cacheShape, type Guard } from './cacheShape';
import type { TargetExportSpec, TargetOutput } from './workerCore';

/** Version of the derived metadata families, part of every disk-cache fingerprint. */
export const CACHE_SCHEMA_VERSION = 'ashfox-disk-cache:v5';

export interface BlobLayout {
  readonly count: number;
  readonly byteLength: (index: number) => number;
  readonly readBlobs: () => readonly Uint8Array[];
}

export type BinaryGuard<M> = (value: unknown, blobs: BlobLayout) => value is M;

const matchingBlobLengths = (blobs: BlobLayout, lengths: readonly number[]): boolean =>
  blobs.count === lengths.length && lengths.every((len, i) => blobs.byteLength(i) === len);

const uniqueLower = (items: readonly string[]): boolean =>
  new Set(items.map((s) => s.toLowerCase())).size === items.length;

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
  boolean,
} = cacheShape;

export const recordOf =
  <T>(check: Guard<T>): Guard<Readonly<Record<string, T>>> =>
  (value): value is Readonly<Record<string, T>> =>
    cacheShape.object(value) && Object.values(value).every(check);

/** Byte slice descriptor for packed typed-array buffers. */
export const bufferSlice = record({ offset: count, length: count });

const sourceMetadata = record({
  kind: union(cacheShape.kind, literal('module')),
  id: text,
  imports: array(text),
  outputs: array(cacheShape.output),
  cameraImports: optional(array(text)),
  structureImports: optional(array(text)),
  surfaceImports: optional(array(text)),
  needsStructureDesigns: optional(boolean),
  variantIds: optional(array(text)),
});

const validSourceMetadata = (value: unknown): value is NativeSourceMetadata => {
  if (!sourceMetadata(value)) return false;
  if (value.variantIds !== undefined && value.kind !== 'model') return false;
  if (value.needsStructureDesigns !== undefined && value.kind !== 'structure') return false;
  if (value.surfaceImports && value.kind !== 'module') return false;
  if (value.kind === 'module') return value.outputs.length === 0;
  validateAssetDeclarations(value.kind, value.outputs, [], value.id);
  return true;
};

export const cacheJson = {
  sourceMetadata: dictionary(validSourceMetadata),
  modularityIndex: dictionary(record({ inlineSchema: boolean, blocks: array(text) })),
  buildIdentity: record({ sourceHash: sha256Digest, buildKey: sha256Digest }),
};

const position = record({ offset: count, line: count, column: count });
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
  location: optional(
    record({
      file: text,
      line: count,
      column: count,
      span: optional(record({ start: position, end: position })),
    }),
  ),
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
  ...fields(boolean, 'hasLod1', 'hasLod2', 'skinned'),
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

export const cacheMetadata = { position, cueSummary, diagnostics: array(diagnostic) };

interface CachedFileMeta {
  readonly path: string;
  readonly byteCount: number;
  readonly sha256: string;
}
type CachedBuildKind = Exclude<AssetBuildKind, 'sound' | 'sprite'>;
const cachedBuildKinds = ASSET_BUILD_KINDS.filter(
  (kind): kind is CachedBuildKind => kind !== 'sound' && kind !== 'sprite',
);

export interface CachedCheckBuildEntry {
  readonly productKind: ProductKind;
  readonly cueSummary?: WorkspaceCueModelTarget;
  readonly warnings?: readonly FailureDiagnostic[];
}
export type CachedSpriteEntry = Omit<CachedCheckBuildEntry, 'productKind'> & {
  readonly productKind: 'sprite';
  readonly metadata: MetadataByKind['sprite'];
  readonly files: readonly {
    readonly suffix: SpriteArtifactSuffix;
    readonly byteCount: number;
    readonly sha256: string;
  }[];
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

const entryExtras = {
  cueSummary: optional(cueSummary),
  warnings: optional(cacheMetadata.diagnostics),
};
const fileMeta = record({ path: safePath, byteCount: count, sha256: hash });
const checkEntry = record({ productKind: cacheShape.kind, ...entryExtras });
const buildEntry = record({
  productKind: literal(...cachedBuildKinds),
  metadata: cacheShape.object,
  ...entryExtras,
  targets: array(
    record({
      targetName: text,
      files: array(fileMeta),
      lineageTemplate: optional(lineage),
      performance: optional(performance),
      diagnostics: optional(array(diagnostic)),
    }),
  ),
});
const spriteEntry = record({
  productKind: literal('sprite'),
  metadata: cacheShape.object,
  ...entryExtras,
  files: array(
    record({
      suffix: literal(...Object.values(SPRITE_ARTIFACT_SUFFIXES)),
      byteCount: count,
      sha256: hash,
    }),
  ),
});
const soundEntry = record({
  sounds: array(
    record({
      id: text,
      profile: literal(...SOUND_PROFILES),
      variant: safePath,
      ...fields(count, 'frames', 'rawFrames'),
      sample_rate: literal(48000),
      channels: literal(1, 2),
      playback: union(
        record({ kind: literal('oneshot') }),
        record({ kind: literal('loop'), startFrame: count, endFrame: count }),
      ),
      ...fields(number, 'peak', 'rms', 'dc', 'seamDelta', 'maxAdjacentDelta'),
    }),
  ),
  wavHashes: array(hash),
});
const stageMeta = record({
  glbCount: count,
  sharedPaths: array(safePath),
  byteCounts: array(count),
});
const packMeta = record({ files: array(fileMeta) });
const oggMeta = record({ ok: literal(true), byteCount: count });
type GuardValue<G> = G extends Guard<infer T> ? T : never;

const validMetadata = (kind: ProductKind, metadata: unknown): boolean => {
  try {
    verifyAssetMetadata(kind, metadata);
    return true;
  } catch (error) {
    if (error instanceof BuildFailure) return false;
    throw error;
  }
};
const validEntryExtras = (v: CachedCheckBuildEntry): boolean =>
  v.productKind !== 'model' || v.cueSummary !== undefined;

export const validateSpriteEntry: BinaryGuard<CachedSpriteEntry> = (
  value,
  blobs,
): value is CachedSpriteEntry => {
  if (!spriteEntry(value) || !validMetadata('sprite', value.metadata)) return false;
  const meta = value.metadata as MetadataByKind['sprite'];
  const suffixes = new Set(value.files.map((f) => f.suffix));
  return (
    value.files.length > 0 &&
    suffixes.size === value.files.length &&
    !value.files.some((f) => f.byteCount === 0) &&
    suffixes.has(SPRITE_ARTIFACT_SUFFIXES.png) &&
    (meta.profile !== 'ui_9slice' || suffixes.has(SPRITE_ARTIFACT_SUFFIXES.nineSlice)) &&
    matchingBlobLengths(
      blobs,
      value.files.map((f) => f.byteCount),
    )
  );
};

export const validateSoundEntry: BinaryGuard<CachedSoundEntry> = (
  value,
  blobs,
): value is CachedSoundEntry =>
  soundEntry(value) &&
  value.sounds.length > 0 &&
  value.sounds.length === value.wavHashes.length &&
  value.sounds.every(
    (s) => readBakedPlayback(s.playback, s.frames) !== null && s.rawFrames >= s.frames,
  ) &&
  new Set(value.sounds.map((s) => s.variant)).size === value.sounds.length &&
  matchingBlobLengths(
    blobs,
    value.sounds.map((s) => 44 + s.frames * s.channels * 2),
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
      !buildEntry(value) ||
      value.productKind !== kind ||
      !validMetadata(value.productKind, value.metadata) ||
      !validEntryExtras(value) ||
      value.targets.length !== targets.length ||
      new Set(value.targets.map((t) => t.targetName)).size !== value.targets.length ||
      !value.targets.every(
        (t) =>
          t.files.length > 0 &&
          uniqueLower(t.files.map((f) => f.path)) &&
          !t.files.some((f) => f.byteCount === 0),
      ) ||
      !matchingBlobLengths(
        blobs,
        value.targets.flatMap((t) => t.files.map((f) => f.byteCount)),
      )
    )
      return false;
    const content = blobs.readBlobs();
    let offset = 0;
    return value.targets.every((target, index) => {
      const expected = targets[index]!;
      const files = new Map(target.files.map((file) => [file.path, content[offset++]!]));
      const needsLineage =
        value.productKind === 'model' ||
        (value.productKind === 'structure' && expected.format === 'glb');
      return (
        target.targetName === expected.name &&
        hasRequiredArtifacts(value as CachedBuildEntry, expected, files) &&
        (!needsLineage ||
          (lineage(target.lineageTemplate) &&
            target.lineageTemplate.entrypoints.length > 0 &&
            target.lineageTemplate.files.length > 0 &&
            target.lineageTemplate.entrypoints.every((p) => files.has(p)) &&
            target.lineageTemplate.files.every((f) => files.has(f.path))))
      );
    });
  };

export const validateOggEntry: BinaryGuard<GuardValue<typeof oggMeta>> = (
  value,
  blobs,
): value is GuardValue<typeof oggMeta> =>
  oggMeta(value) && value.byteCount > 0 && matchingBlobLengths(blobs, [value.byteCount]);

export const validateGlbStageEntry =
  (glbCount: number, occupied: ReadonlySet<string>) =>
  (value: unknown, blobs: BlobLayout): value is GuardValue<typeof stageMeta> =>
    stageMeta(value) &&
    value.glbCount === glbCount &&
    value.byteCounts.length === value.glbCount + value.sharedPaths.length &&
    value.byteCounts.every((len) => len > 0) &&
    uniqueLower(value.sharedPaths) &&
    value.sharedPaths.every((p) => !occupied.has(p.toLowerCase())) &&
    matchingBlobLengths(blobs, value.byteCounts);

export const validatePackEntry: BinaryGuard<{ readonly files: readonly CachedFileMeta[] }> = (
  value,
  blobs,
): value is { readonly files: readonly CachedFileMeta[] } =>
  packMeta(value) &&
  value.files.length > 0 &&
  uniqueLower(value.files.map((f) => f.path)) &&
  matchingBlobLengths(
    blobs,
    value.files.map((f) => f.byteCount),
  );
