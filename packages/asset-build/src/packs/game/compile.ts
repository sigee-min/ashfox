import { isStreamedVariant, readGameAssetManifest } from './read';
import {
  readGlbRequiredExtensions,
  type CrowdBatMetadata,
  type GameAssetPack,
  type ModelColliderSet,
  type ModelDamageStateMeta,
} from '@ashfox/engine-core';
import { compareText, decodeUtf8, encodeUtf8 } from '@ashfox/internal-contracts';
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
import { defaultGlbStageTransform } from './glbStage';
import { packGameSpriteAtlas, SPRITE_ATLAS_CAPACITY, type SpriteAtlasInput } from './spriteAtlas';
import { parseSpriteNineSlice } from '../../bundle/delivery/sprite';
import { indexCatalogAssetFiles, type IndexedCatalogAssetFiles } from '../sourceIndex';
import { compileVfxGameAsset, compileWorldGameAsset, readArtifactBytes } from './runtimeKinds';
type RuntimeAssetDetail =
  | Omit<Extract<RuntimeAsset, { kind: 'model' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'structure' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'sprite' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'sound' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'vfx' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'world' }>, 'files'>;

interface GamePackContext {
  readonly assetMap: ReadonlyMap<string, CatalogAsset>;
  readonly artifactMap: ReadonlyMap<string, Uint8Array>;
  readonly sourceFiles: ReadonlyMap<string, IndexedCatalogAssetFiles>;
}

const createGamePackContext = (
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
): GamePackContext => ({
  assetMap: new Map(assets.map((asset) => [asset.id, asset])),
  artifactMap: new Map(artifacts.map((artifact) => [artifact.path, artifact.bytes])),
  sourceFiles: new Map(assets.map((asset) => [asset.id, indexCatalogAssetFiles(asset)])),
});

type SoundVariantMeta = Extract<
  CatalogAsset['metadata'],
  { readonly variants: readonly unknown[] }
>['variants'][number];

interface SoundEncodeContext {
  readonly artifactMap: ReadonlyMap<string, Uint8Array>;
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
  const stream = isStreamedVariant(variant.playback.kind, variant.frames, variant.sample_rate);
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
    readArtifactBytes(context.artifactMap, filePath),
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
    id: variant.id,
    file: context.add(`${variant.id}.${codec}`, data),
    durationSeconds: variant.frames / variant.sample_rate,
    sampleRate: variant.sample_rate,
    channels: variant.channels,
    frames: variant.frames,
    playback: variant.playback,
    stream,
    ...(transcode ? { codec: 'ogg' as const } : {}),
  }));
  return { id: bindingId, kind: 'sound', codec: packAudio, variants };
};

const readModelHooksMeta = (
  sourceFiles: IndexedCatalogAssetFiles,
  artifactMap: ReadonlyMap<string, Uint8Array>,
): { readonly colliders?: ModelColliderSet; readonly damageState?: ModelDamageStateMeta } => {
  if (!sourceFiles.hooksPath) return {};
  const bytes = artifactMap.get(sourceFiles.hooksPath);
  if (!bytes) return {};
  const hooks = JSON.parse(decodeUtf8(bytes)) as {
    colliders?: ModelColliderSet;
    damageState?: ModelDamageStateMeta;
  };
  return {
    ...(hooks.colliders ? { colliders: hooks.colliders } : {}),
    ...(hooks.damageState ? { damageState: hooks.damageState } : {}),
  };
};

const readModelCrowdMeta = (
  sourceId: string,
  sourceFiles: IndexedCatalogAssetFiles,
  artifactMap: ReadonlyMap<string, Uint8Array>,
  add: (name: string, bytes: Uint8Array) => string,
): Extract<RuntimeAsset, { kind: 'model' }>['crowd'] | undefined => {
  if (!sourceFiles.batBinPath || !sourceFiles.batJsonPath) return undefined;
  const binBytes = readArtifactBytes(artifactMap, sourceFiles.batBinPath);
  const jsonBytes = readArtifactBytes(artifactMap, sourceFiles.batJsonPath);
  const meta = JSON.parse(decodeUtf8(jsonBytes)) as CrowdBatMetadata;
  return {
    texture: add(`${sourceId}.bat.bin`, binBytes),
    meta: add(`${sourceId}.bat.json`, jsonBytes),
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

const compileModelGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  clips: Extract<CatalogAsset['metadata'], { readonly clips: readonly unknown[] }>['clips'],
  unitsPerMeter: number,
  artifactMap: ReadonlyMap<string, Uint8Array>,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const filePath = sourceFiles.glbPath;
  if (!filePath) throw new BuildFailure('pack.source', source.id + ': expected embedded GLB');
  const data = readArtifactBytes(artifactMap, filePath);
  const { colliders, damageState } = readModelHooksMeta(sourceFiles, artifactMap);
  const crowd = readModelCrowdMeta(source.id, sourceFiles, artifactMap, add);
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
    ...(crowd ? { crowd } : {}),
  };
};

const compileStructureGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  meta: Extract<CatalogAsset['metadata'], { readonly blockCount: number }>,
  artifactMap: ReadonlyMap<string, Uint8Array>,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const glbPath = sourceFiles.glbPath;
  if (!glbPath) throw new BuildFailure('pack.source', source.id + ': expected embedded GLB');
  const metaPath = sourceFiles.structureMetaPath;
  if (!metaPath) throw new BuildFailure('pack.source', source.id + ': expected structure metadata');
  const glbBytes = readArtifactBytes(artifactMap, glbPath);
  const metaBytes = readArtifactBytes(artifactMap, metaPath);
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
  artifactMap: ReadonlyMap<string, Uint8Array>,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const filePath = sourceFiles.pngPath;
  if (!filePath) throw new BuildFailure('pack.source', source.id);
  const nineSlice = sourceFiles.spriteMetaPath
    ? parseSpriteNineSlice(readArtifactBytes(artifactMap, sourceFiles.spriteMetaPath))
    : undefined;
  return {
    id: bindingId,
    kind: 'sprite',
    image: add(`${source.id}.png`, readArtifactBytes(artifactMap, filePath)),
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
  artifactMap: ReadonlyMap<string, Uint8Array>,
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
      { artifactMap, encoded, add, encoder },
    );
  }
  if (source.kind === 'sprite' && 'width' in source.metadata) {
    return compileSpriteGameAsset(
      bindingId,
      source,
      sourceFiles,
      source.metadata,
      pack,
      artifactMap,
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
      artifactMap,
      add,
    );
  }
  if (source.kind === 'structure' && 'blockCount' in source.metadata) {
    return compileStructureGameAsset(
      bindingId,
      source,
      sourceFiles,
      source.metadata,
      artifactMap,
      add,
    );
  }
  if (source.kind === 'vfx')
    return compileVfxGameAsset(bindingId, source, sourceFiles, artifactMap, add);
  if (source.kind === 'world')
    return compileWorldGameAsset(bindingId, source, sourceFiles, artifactMap, add);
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
    format: 'ashfox-game-assets',
    version: 1,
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
  context: GamePackContext,
  encoded: Map<string, Promise<Uint8Array>>,
  encoder?: PackEncoder,
) => {
  const source = context.assetMap.get(binding.source);
  const sourceFiles = context.sourceFiles.get(binding.source);
  if (!source || !sourceFiles || source.kind === 'pack') {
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
    context.artifactMap,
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
    context = createGamePackContext(assets, artifacts);
  const sortedBindings = [...pack.assets].sort((a, b) => compareText(a.id, b.id));
  const compiledBindings = await Promise.all(
    sortedBindings.map((binding) => compileOneBinding(binding, pack, context, encoded, encoder)),
  );
  for (const { binding, sourceFiles, localFiles, paths, detail } of compiledBindings) {
    files.push(...localFiles);
    if (detail.kind === 'model' && detail.clips.length === 0) propGlbPaths.add(detail.model);
    if (detail.kind === 'sprite' && sourceFiles.pngPath) {
      spriteInputs.push({
        id: binding.id,
        png: readArtifactBytes(context.artifactMap, sourceFiles.pngPath),
        ...(sourceFiles.spriteMetaPath
          ? { spriteMetaBytes: readArtifactBytes(context.artifactMap, sourceFiles.spriteMetaPath) }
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
