import { readGameAssetManifest } from './read';
import {
  readGlbAshfoxMeta,
  readGlbRequiredExtensions,
  GAME_ASSETS_FORMAT,
  GAME_ASSETS_VERSION,
  isStreamedSoundVariant,
  type GameAssetPack,
} from '@ashfox/engine-core';
import { compareText, encodeUtf8 } from '@ashfox/internal-contracts';
import {
  BuildFailure,
  type Artifact,
  type CatalogAsset,
  type PackEncoder,
} from '../../bundle/contract';
import type {
  GameAssetManifest,
  GameGlbStageTransform,
  GamePackOptions,
  RuntimeAsset,
} from './contract';
import { digest, json } from '../../shared/digest';
import { archivePack } from '../archive';
import { createPackBuilder, type PackBuilder } from '../builder';
import {
  projectSoundVariantBase,
  readCatalogCrowdMeta,
  readCatalogHooksMeta,
  type SoundVariantMeta,
} from '../runtimeProjector';
import { defaultGlbStageTransform } from './glbStage';
import { packGameSpriteAtlas, SPRITE_ATLAS_CAPACITY, type SpriteAtlasInput } from './spriteAtlas';
import { parseSpriteNineSlice } from '../../bundle/delivery/sprite';
import { type IndexedCatalogAssetFiles } from '../sourceIndex';
import { compileVfxGameAsset, compileWorldGameAsset } from './runtimeKinds';
type RuntimeAssetDetail =
  | Omit<Extract<RuntimeAsset, { kind: 'model' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'structure' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'sprite' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'sound' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'vfx' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'world' }>, 'files'>;

interface SoundEncodeContext {
  readonly readBytes: (path: string) => Uint8Array;
  readonly encoded: Map<string, Promise<Uint8Array>>;
  readonly add: (name: string, bytes: Uint8Array) => string;
  readonly encoder?: PackEncoder;
}

const encodeVariantBytes = (
  data: Uint8Array,
  codec: GameAssetPack['audio'],
  filePath: string,
  loopMeta: { readonly startSample: number; readonly lengthSamples: number } | undefined,
  encoded: Map<string, Promise<Uint8Array>>,
  encoder?: PackEncoder,
): Promise<Uint8Array> => {
  if (codec !== 'ogg') return Promise.resolve(data);
  if (!encoder) throw new BuildFailure('pack.encoder', 'OGG game assets require a Vorbis encoder');
  const cacheKey = loopMeta
    ? `${filePath}:${loopMeta.startSample}:${loopMeta.lengthSamples}`
    : filePath;
  const cached = encoded.get(cacheKey);
  if (cached) return cached;
  const task = encoder.encode(data, loopMeta);
  encoded.set(cacheKey, task);
  return task;
};

/**
 * Short one-shots preload in the pack codec; loops and long tracks stream and,
 * inside a wav pack with an available encoder, are transcoded to OGG Vorbis.
 */
const prepareSoundVariant = async (
  variant: SoundVariantMeta,
  filePath: string,
  packAudio: GameAssetPack['audio'],
  context: SoundEncodeContext,
) => {
  const stream = isStreamedSoundVariant(variant.playback.kind, variant.frames, variant.sampleRate);
  const transcode = stream && packAudio === 'wav' && context.encoder !== undefined;
  const codec = transcode ? 'ogg' : packAudio;
  const loopMeta =
    variant.playback.kind === 'loop'
      ? {
          startSample: variant.playback.startFrame,
          lengthSamples: variant.playback.endFrame - variant.playback.startFrame,
        }
      : undefined;
  const data = await encodeVariantBytes(
    context.readBytes(filePath),
    codec,
    filePath,
    loopMeta,
    context.encoded,
    context.encoder,
  );
  return { variant, codec, stream, transcode, data };
};

const compileSoundGameAsset = async (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  variantsMeta: readonly SoundVariantMeta[],
  packAudio: GameAssetPack['audio'],
  context: SoundEncodeContext,
): Promise<RuntimeAssetDetail> => {
  const prepared = await Promise.all(
    variantsMeta.map((variant) => {
      const filePath = sourceFiles.wavPaths.get(variant.id);
      if (!filePath) throw new BuildFailure('pack.source', `${source.id}/${variant.id}`);
      return prepareSoundVariant(variant, filePath, packAudio, context);
    }),
  );
  const variants = prepared.map(({ variant, codec, stream, transcode, data }) => ({
    ...projectSoundVariantBase(variant, context.add(`${variant.id}.${codec}`, data)),
    frames: variant.frames,
    stream,
    ...(transcode ? { codec: 'ogg' as const } : {}),
  }));
  return { id: bindingId, kind: 'sound', codec: packAudio, variants };
};

const compileModelGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  clips: Extract<CatalogAsset['metadata'], { readonly clips: readonly unknown[] }>['clips'],
  unitsPerMeter: number,
  builder: PackBuilder,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const filePath = sourceFiles.glbPath;
  if (!filePath) throw new BuildFailure('pack.source', source.id + ': expected embedded GLB');
  const data = builder.bytes(filePath);
  const { colliders, damageState } = readCatalogHooksMeta(
    sourceFiles.hooksPath,
    builder.maybeBytes,
  );
  const crowd = readCatalogCrowdMeta(
    source.id,
    sourceFiles,
    builder.maybeBytes,
    (catalogPath, targetName) =>
      catalogPath ? add(targetName, builder.bytes(catalogPath)) : undefined,
  );
  const { rig, armor } = readGlbAshfoxMeta(data);
  return {
    id: bindingId,
    kind: 'model',
    model: add(`${source.id}.glb`, data),
    requiredExtensions: readGlbRequiredExtensions(data),
    coordinateSystem: 'gltf2',
    unitsPerMeter,
    clips,
    ...(colliders ? { colliders } : {}),
    ...(damageState ? { damageState } : {}),
    ...(rig ? { rig } : {}),
    ...(armor ? { armor } : {}),
    ...(crowd ? { crowd } : {}),
  };
};

const compileStructureGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  meta: Extract<CatalogAsset['metadata'], { readonly blockCount: number }>,
  builder: PackBuilder,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const glbPath = sourceFiles.glbPath;
  if (!glbPath) throw new BuildFailure('pack.source', source.id + ': expected embedded GLB');
  const metaPath = sourceFiles.structureMetaPath;
  if (!metaPath) throw new BuildFailure('pack.source', source.id + ': expected structure metadata');
  const glbBytes = builder.bytes(glbPath);
  const metaBytes = builder.bytes(metaPath);
  return {
    id: bindingId,
    kind: 'structure',
    model: add(`${source.id}.glb`, glbBytes),
    meta: add(`${source.id}.structure.json`, metaBytes),
    coordinateSystem: 'gltf2',
    unitsPerBlock: 1,
    requiredExtensions: readGlbRequiredExtensions(glbBytes),
    size: meta.size,
    zoneCount: meta.zoneCount ?? 0,
    lightCount: meta.lightCount ?? 0,
    interactableCount: meta.interactableCount ?? 0,
  };
};

const compileSpriteGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  meta: Extract<CatalogAsset['metadata'], { readonly width: number }>,
  pack: GameAssetPack,
  builder: PackBuilder,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const filePath = sourceFiles.pngPath;
  if (!filePath) throw new BuildFailure('pack.source', source.id);
  const nineSlice = sourceFiles.spriteMetaPath
    ? parseSpriteNineSlice(builder.bytes(sourceFiles.spriteMetaPath))
    : undefined;
  return {
    id: bindingId,
    kind: 'sprite',
    image: add(`${source.id}.png`, builder.bytes(filePath)),
    width: meta.width,
    height: meta.height,
    pixelsPerUnit: pack.pixelsPerUnit,
    filter: pack.spriteFilter,
    ...(nineSlice ? { nineSlice } : {}),
  };
};

const compileBindingDetail = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  pack: GameAssetPack,
  builder: PackBuilder,
  encoded: Map<string, Promise<Uint8Array>>,
  add: (name: string, bytes: Uint8Array) => string,
  encoder?: PackEncoder,
): Promise<RuntimeAssetDetail> | RuntimeAssetDetail => {
  if (source.kind === 'sound' && 'variants' in source.metadata) {
    return compileSoundGameAsset(
      bindingId,
      source,
      sourceFiles,
      source.metadata.variants,
      pack.audio,
      { readBytes: builder.bytes, encoded, add, encoder },
    );
  }
  if (source.kind === 'sprite' && 'width' in source.metadata) {
    return compileSpriteGameAsset(
      bindingId,
      source,
      sourceFiles,
      source.metadata,
      pack,
      builder,
      add,
    );
  }
  if (source.kind === 'model' && 'clips' in source.metadata) {
    return compileModelGameAsset(
      bindingId,
      source,
      sourceFiles,
      source.metadata.clips,
      pack.unitsPerMeter,
      builder,
      add,
    );
  }
  if (source.kind === 'structure' && 'blockCount' in source.metadata) {
    return compileStructureGameAsset(bindingId, source, sourceFiles, source.metadata, builder, add);
  }
  if (source.kind === 'vfx')
    return compileVfxGameAsset(bindingId, source, sourceFiles, builder.bytes, add);
  if (source.kind === 'world')
    return compileWorldGameAsset(bindingId, source, sourceFiles, builder.bytes, add);
  throw new BuildFailure('pack.source', source.id + ': unsupported metadata');
};

const toFileRecord = (f: Artifact) => ({
  path: f.path,
  sha256: digest(f.bytes),
  byteLength: f.bytes.length,
});

const resolveSpriteAtlasPaths = (occupiedLower: ReadonlySet<string>) => {
  for (let idx = 0; ; idx += 1) {
    const suffix = idx === 0 ? '' : `_${idx}`;
    const atlasImagePath = `sprites/atlas${suffix}.png`;
    const atlasManifestPath = `sprites/atlas${suffix}.json`;
    if (
      !occupiedLower.has(atlasImagePath.toLowerCase()) &&
      !occupiedLower.has(atlasManifestPath.toLowerCase())
    ) {
      return { atlasImagePath, atlasManifestPath };
    }
  }
};

const tryBuildSpriteAtlas = (
  spriteInputs: readonly SpriteAtlasInput[],
  occupiedLower: ReadonlySet<string>,
) => {
  if (spriteInputs.length < 2) return null;
  // Defects (unreadable PNG, bad 9-slice margins, duplicate ids) fail the build. Only an atlas
  // over its edge limit is skipped: every sprite record already carries its own image and slice.
  try {
    return packGameSpriteAtlas(spriteInputs, {
      padding: 2,
      ...resolveSpriteAtlasPaths(occupiedLower),
    });
  } catch (error) {
    if (error instanceof BuildFailure && error.code === SPRITE_ATLAS_CAPACITY) return null;
    throw error;
  }
};

const finalizeGamePack = (
  pack: GameAssetPack,
  pending: ReadonlyArray<{
    readonly detail: RuntimeAssetDetail;
    readonly paths: readonly string[];
  }>,
  files: readonly Artifact[],
  deduplicate: boolean,
  packAtlases: boolean,
  propGlbPaths: ReadonlySet<string>,
  spriteInputs: readonly SpriteAtlasInput[],
  transformGlbs: GameGlbStageTransform = defaultGlbStageTransform,
): readonly Artifact[] => {
  const transformed = transformGlbs(files, propGlbPaths, deduplicate, packAtlases);
  const fileByPath = new Map(transformed.files.map((f) => [f.path, f]));
  const runtime: RuntimeAsset[] = pending.map(({ detail, paths }) => ({
    ...detail,
    files: paths.map((p) => toFileRecord(fileByPath.get(p)!)),
  }));
  const sharedFiles = [...transformed.sharedTextures].sort((a, b) => compareText(a.path, b.path));
  const sharedRecords = sharedFiles.map(toFileRecord);
  const occupiedLower = new Set([
    ...transformed.files.map((f) => f.path.toLowerCase()),
    ...sharedFiles.map((f) => f.path.toLowerCase()),
  ]);
  const spritePacked = packAtlases ? tryBuildSpriteAtlas(spriteInputs, occupiedLower) : null;
  const spriteAtlasRecord =
    spritePacked?.imageArtifact && spritePacked.manifestArtifact
      ? {
          image: toFileRecord(spritePacked.imageArtifact),
          manifest: toFileRecord(spritePacked.manifestArtifact),
        }
      : undefined;
  const manifest: GameAssetManifest = {
    format: GAME_ASSETS_FORMAT,
    version: GAME_ASSETS_VERSION,
    ...(sharedRecords.length > 0 ? { sharedTextures: sharedRecords } : {}),
    ...(spriteAtlasRecord ? { spriteAtlas: spriteAtlasRecord } : {}),
    assets: runtime,
  };
  readGameAssetManifest(manifest);
  const outputFiles: Artifact[] = [
    ...transformed.files,
    ...sharedFiles,
    ...(spritePacked ? spritePacked.files : []),
    { path: 'assets.json', bytes: encodeUtf8(json(manifest)) },
  ];
  return archivePack(pack.name, 'game-assets', pack.archive, outputFiles);
};

const compileOneBinding = async (
  binding: GameAssetPack['assets'][number],
  pack: GameAssetPack,
  builder: PackBuilder,
  encoded: Map<string, Promise<Uint8Array>>,
  encoder?: PackEncoder,
) => {
  const source = builder.asset(binding.source);
  const sourceFiles = builder.sourceFiles(binding.source);
  if (source.kind === 'pack') {
    throw new BuildFailure('pack.source', binding.source);
  }
  const localFiles: Artifact[] = [];
  const paths: string[] = [];
  const add = (name: string, bytes: Uint8Array): string => {
    const path = `${binding.path}/${name}`;
    localFiles.push({ path, bytes });
    paths.push(path);
    return path;
  };
  const detail = await compileBindingDetail(
    binding.id,
    source,
    sourceFiles,
    pack,
    builder,
    encoded,
    add,
    encoder,
  );
  return { binding, sourceFiles, localFiles, paths, detail };
};

export const compileGamePack = async (
  pack: GameAssetPack,
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
  encoder?: PackEncoder,
  options: GamePackOptions = {},
): Promise<readonly Artifact[]> => {
  const files: Artifact[] = [],
    pending: Array<{ readonly detail: RuntimeAssetDetail; readonly paths: readonly string[] }> = [],
    encoded = new Map<string, Promise<Uint8Array>>(),
    propGlbPaths = new Set<string>(),
    spriteInputs: SpriteAtlasInput[] = [],
    builder = createPackBuilder(pack.name, assets, artifacts);
  const sortedBindings = [...pack.assets].sort((a, b) => compareText(a.id, b.id));
  const compiledBindings = await Promise.all(
    sortedBindings.map((binding) => compileOneBinding(binding, pack, builder, encoded, encoder)),
  );
  for (const { binding, sourceFiles, localFiles, paths, detail } of compiledBindings) {
    files.push(...localFiles);
    if (detail.kind === 'model' && detail.clips.length === 0) propGlbPaths.add(detail.model);
    if (detail.kind === 'sprite' && sourceFiles.pngPath) {
      spriteInputs.push({
        id: binding.id,
        png: builder.bytes(sourceFiles.pngPath),
        ...(sourceFiles.spriteMetaPath
          ? { spriteMetaBytes: builder.bytes(sourceFiles.spriteMetaPath) }
          : {}),
      });
    }
    pending.push({ detail, paths });
  }
  return finalizeGamePack(
    pack,
    pending,
    files,
    options.deduplicateTextures ?? true,
    options.packAtlases ?? true,
    propGlbPaths,
    spriteInputs,
    options.transformGlbs,
  );
};
