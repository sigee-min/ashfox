import { readBakedPlayback, SOUND_PROFILES, type SoundProduct } from '@ashfox/audio-core';
import {
  SPRITE_PROFILES,
  validateAssetDeclarations,
  type NativeSourceMetadata,
  type Sha256Digest,
  type WorkspaceCueModelTarget,
  type GlbPerformanceMetrics,
} from '@ashfox/engine-core';
import { isClosedContractRecord } from '@ashfox/internal-contracts';
import type { AssetMetadata, FailureDiagnostic } from '../bundle/contract';
import { spriteArtifactPaths } from '../bundle/delivery/sprite';
import { safeRelative } from '../shared/path';
import type { PackageInterfaceDigest, TargetExportSpec, TargetOutput } from './workerTask';

/** Version of the derived metadata families, part of every disk-cache fingerprint. */
export const CACHE_SCHEMA_VERSION = 'ashfox-disk-cache:v2';

export interface BlobLayout {
  readonly count: number;
  readonly byteLength: (index: number) => number;
  readonly readBlobs: () => readonly Uint8Array[];
}

export type BinaryGuard<M> = (value: unknown, blobs: BlobLayout) => value is M;

const matchingBlobLengths = (blobs: BlobLayout, lengths: readonly number[]): boolean =>
  blobs.count === lengths.length &&
  lengths.every((length, index) => blobs.byteLength(index) === length);

export type Guard<T> = (value: unknown) => value is T;
type GuardResult<G> = G extends Guard<infer T> ? T : never;
type Shape<S> = { readonly [K in keyof S]: GuardResult<S[K]> };

const text = (value: unknown): value is string => typeof value === 'string';
const number = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const count = (value: unknown): value is number =>
  number(value) && Number.isSafeInteger(value) && value >= 0;
const hash = (value: unknown): value is string => text(value) && /^[a-f0-9]{64}$/u.test(value);
const sha256Digest = (value: unknown): value is Sha256Digest =>
  text(value) && /^sha256:[a-f0-9]{64}$/u.test(value);
const safePath = (value: unknown): value is string => text(value) && safeRelative(value);

const record = <S extends Record<string, Guard<unknown>>>(fields: S): Guard<Shape<S>> => {
  const entries = Object.entries(fields);
  return (value): value is Shape<S> =>
    isClosedContractRecord(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    entries.every(([key, check]) => check(Object.hasOwn(value, key) ? value[key] : undefined));
};

const array =
  <T>(check: Guard<T>): Guard<readonly T[]> =>
  (value): value is readonly T[] =>
    Array.isArray(value) && value.every(check);

const dictionary =
  <T>(check: Guard<T>): Guard<Record<string, T>> =>
  (value): value is Record<string, T> =>
    isClosedContractRecord(value) &&
    Object.entries(value).every(([key, item]) => hash(key) && check(item));

const literal =
  <const T extends readonly (string | number | boolean | null)[]>(...values: T): Guard<T[number]> =>
  (value): value is T[number] =>
    values.some((item) => value === item);

const optional =
  <T>(check: Guard<T>): Guard<T | undefined> =>
  (value): value is T | undefined =>
    value === undefined || check(value);

const union =
  <const G extends readonly Guard<unknown>[]>(...checks: G): Guard<GuardResult<G[number]>> =>
  (value): value is GuardResult<G[number]> =>
    checks.some((check) => check(value));

const tuple =
  <const G extends readonly Guard<unknown>[]>(...checks: G): Guard<Shape<G>> =>
  (value): value is Shape<G> =>
    Array.isArray(value) &&
    value.length === checks.length &&
    checks.every((check, index) => check(value[index]));

const fields = <T, const K extends readonly string[]>(
  check: Guard<T>,
  ...keys: K
): Record<K[number], Guard<T>> =>
  Object.fromEntries(keys.map((key) => [key, check])) as Record<K[number], Guard<T>>;

/** Closed readers for derived JSON data. Only dictionaries have dynamic, content-hash keys. */
export const cacheShape = {
  text,
  number,
  count,
  record,
  array,
  dictionary,
  literal,
  optional,
  union,
  tuple,
  boolean: (value: unknown): value is boolean => typeof value === 'boolean',
  object: isClosedContractRecord,
  kind: literal('model', 'sprite', 'sound', 'structure', 'vfx', 'world'),
  success: record({ ok: literal(true) }),
  output: record({ format: text, attributes: isClosedContractRecord }),
};

const sourceMetadata = cacheShape.record({
  kind: cacheShape.union(cacheShape.kind, cacheShape.literal('module')),
  id: cacheShape.text,
  imports: cacheShape.array(cacheShape.text),
  outputs: cacheShape.array(cacheShape.output),
});
const validSourceMetadata = (value: unknown): value is NativeSourceMetadata => {
  if (!sourceMetadata(value)) return false;
  if (value.kind === 'module') return value.outputs.length === 0;
  validateAssetDeclarations(value.kind, value.outputs, [], value.id);
  return true;
};

export const cacheJson = {
  sourceMetadata: dictionary(validSourceMetadata),
  modularityIndex: dictionary(record({ inlineSchema: cacheShape.boolean, blocks: array(text) })),
  stdImports: dictionary(array(text)),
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

export interface CachedBuildEntry extends Omit<CachedCheckBuildEntry, 'productKind'> {
  readonly productKind: Exclude<CachedCheckBuildEntry['productKind'], 'sound'>;
  readonly metadata: AssetMetadata;
  readonly targets: readonly (Omit<TargetOutput, 'files'> & {
    readonly files: readonly CachedFileMeta[];
  })[];
}

export interface CachedSoundEntry {
  readonly hooksJson?: string;
  readonly sounds: readonly Omit<SoundProduct, 'wav'>[];
  readonly wavHashes: readonly string[];
}

export interface CachedCheckBuildEntry {
  readonly productKind: 'model' | 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';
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
const metadataByKind = {
  model: record({
    clips: array(record({ name: text, durationSeconds: number })),
    performance: optional(performance),
  }),
  sprite: record({
    width: count,
    height: count,
    profile: literal(...SPRITE_PROFILES),
  }),
  structure: record({
    size: tuple(count, count, count),
    ...fields(count, 'blockCount', 'interiorCells', 'zoneCount', 'lightCount', 'interactableCount'),
    performance: optional(performance),
  }),
  vfx: record({
    ...fields(number, 'durationSeconds', 'fps'),
    ...fields(count, 'drawCalls', 'triangles', 'particleCount'),
  }),
  world: record({
    ...fields(
      count,
      'size',
      'chunkSize',
      'chunkCount',
      'settlementCount',
      'roadCount',
      'riverCount',
      'scatterCount',
    ),
    seaLevel: number,
  }),
};
const buildEntry = record({
  productKind: literal('model', 'sprite', 'structure', 'vfx', 'world'),
  metadata: cacheShape.object,
  ...entryExtras,
  targets: array(targetMetadata),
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
  hooksJson: optional(text),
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
  metadata: AssetMetadata,
  target: CachedBuildEntry['targets'][number],
): boolean => {
  const paths = new Set(target.files.map((file) => file.path));
  const required = spriteArtifactPaths(target.targetName);
  return (
    metadataByKind.sprite(metadata) &&
    paths.has(required.png) &&
    (metadata.profile !== 'ui_9slice' || paths.has(required.nineSlice)) &&
    target.files.every((file) => file.path.startsWith(`${target.targetName}.`))
  );
};

const validEntryExtras = (value: CachedCheckBuildEntry): boolean =>
  value.productKind !== 'model' ||
  (value.pkgInterfaces !== undefined &&
    value.pkgInterfaces.length > 0 &&
    value.cueSummary !== undefined);
const validBuildEntry = (
  value: unknown,
  kind: CachedCheckBuildEntry['productKind'],
): value is CachedBuildEntry =>
  buildEntry(value) &&
  value.productKind === kind &&
  metadataByKind[value.productKind](value.metadata) &&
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

export const validateSpriteEntry: BinaryGuard<CachedBuildEntry> = (
  value,
  blobs,
): value is CachedBuildEntry =>
  validBuildEntry(value, 'sprite') &&
  value.targets.every((target) => hasSpriteArtifacts(value.metadata, target)) &&
  matchingBlobLengths(
    blobs,
    value.targets.flatMap((target) => target.files.map((file) => file.byteCount)),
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
