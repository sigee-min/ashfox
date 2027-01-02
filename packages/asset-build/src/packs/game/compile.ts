import type { AmbienceCompiledSound } from '@ashfox/engine-core';
import type { GltfDocument } from '@ashfox/engine-core/exports/atlas';
import { bakeUi, spriteFrameId } from './ui';
import { readGameAssetManifest } from './read';
import {
  compileModelBlock,
  parseGlbContainer,
  readImpactMatrix,
  readGlbAshfoxMeta,
  readGlbRequiredExtensions,
  GAME_ASSETS_FORMAT,
  GAME_ASSETS_VERSION,
  motionDependency,
  type GameMotionSet,
  type GameAssetPack,
  type SpriteAtlasClip,
  readPngBytesDimensions,
  validatePngBytes,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  compareText,
  encodeUtf8,
  decodeUtf8,
  isClosedContractRecord,
  hasExactContractKeys,
} from '@ashfox/internal-contracts';
import {
  BuildFailure,
  type Artifact,
  type CatalogAsset,
  type LoopAudioMetadata,
  type PackEncoder,
} from '../../bundle/contract';
import type {
  GameAssetManifest,
  GameGlbStageTransform,
  GamePackOptions,
  GameSpriteProduct,
  RuntimeAsset,
} from './contract';
import { assertBundleFileSize } from '../../bundle/budget';
import { checkWorldFiles } from '../../bundle/regional/files';
import { digest, json } from '../../shared/digest';
import { archivePack } from '../archive';
import { createPackBuilder, type PackBuilder } from '../builder';
import {
  planSoundVariantCodec,
  readCatalogCrowdMeta,
  readCatalogHooksMeta,
  type SoundVariantMeta,
} from '../runtimeProjector';
import { defaultGlbStageTransform } from './glbStage';
import { packGameSpriteAtlas, type SpriteAtlasInput } from './spriteAtlas';

import { type IndexedCatalogAssetFiles } from '../sourceIndex';
import { compileWorldAmbienceSounds } from './ambienceSounds';
import { readCatalogVfxSpec } from '../runtimeProjector';
const compileVfxGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  readBytes: (path: string) => Uint8Array,
  add: (name: string, bytes: Uint8Array) => string,
): Omit<Extract<RuntimeAsset, { kind: 'vfx' }>, 'files'> => {
  const { glbPath, vfxSpecPath } = sourceFiles;
  if (!glbPath || !vfxSpecPath)
    throw new BuildFailure('pack.source', `${source.id}: expected VFX GLB and .vfx.json spec`);
  const glb = readBytes(glbPath);
  const specBytes = readBytes(vfxSpecPath);
  const spec = readCatalogVfxSpec(source.id, vfxSpecPath, readBytes);
  if (!spec) throw new BuildFailure('pack.source', `${source.id}: expected .vfx.json spec`);
  return {
    id: bindingId,
    kind: 'vfx',
    model: add(`${source.id}.glb`, glb),
    vfxSpec: add(`${source.id}.vfx.json`, specBytes),
    coordinateSystem: 'gltf2',
    requiredExtensions: readGlbRequiredExtensions(glb),
    loop: spec.loop,
    durationSeconds: spec.durationSeconds,
    markStartSeconds: spec.markStartSeconds,
  };
};

const assetPrefix = (source: CatalogAsset): string => `assets/${source.id}/`;

/** A world is packed whole: every file its index names, and no other. */
const assertWholeWorld = (source: CatalogAsset, readBytes: (path: string) => Uint8Array): void => {
  const prefix = assetPrefix(source);
  const names = source.files.map(({ path }) => {
    if (!path.startsWith(prefix)) throw new BuildFailure('pack.source', path);
    return path.slice(prefix.length);
  });
  try {
    checkWorldFiles(names, (name) => readBytes(prefix + name));
  } catch (error) {
    throw new BuildFailure('pack.source', `${source.id}: ${(error as Error).message}`);
  }
};

const compileWorldGameAsset = (
  bindingId: string,
  source: CatalogAsset<'world'>,
  sourceFiles: IndexedCatalogAssetFiles,
  readBytes: (path: string) => Uint8Array,
  add: (name: string, bytes: Uint8Array) => string,
  carry: (name: string, read: () => Uint8Array) => void,
): Omit<Extract<RuntimeAsset, { kind: 'world' }>, 'files'> => {
  const metaPath = sourceFiles.worldMetaPath;
  if (!metaPath)
    throw new BuildFailure('pack.source', `${source.id}: expected a regional world's current.json`);
  const prefix = assetPrefix(source);
  let meta: string | undefined;
  for (const file of source.files) {
    const name = file.path.slice(prefix.length);
    // The index of the generation lists the other files, so the manifest does not.
    if (file.path === metaPath) meta = add(name, readBytes(file.path));
    else carry(name, () => readBytes(file.path));
  }
  return { id: bindingId, kind: 'world', meta: meta!, coordinateSystem: 'gltf2' };
};

type RuntimeAssetDetail =
  | Omit<Extract<RuntimeAsset, { kind: 'model' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'structure' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'sprite' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'sound' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'vfx' }>, 'files'>
  | Omit<Extract<RuntimeAsset, { kind: 'world' }>, 'files'>;

const MAX_SOUND_ENCODERS = 2;
const EMPTY_BYTES = new Uint8Array(0);

/** Start only distinct, planned encodes; drain active work before propagating an error. */
const runSoundEncodes = async (jobs: readonly (() => Promise<void>)[]): Promise<void> => {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < jobs.length) {
      try {
        await jobs[next++]!();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(MAX_SOUND_ENCODERS, jobs.length) }, worker),
  );
  for (const result of results) if (result.status === 'rejected') throw result.reason;
};

const createSoundEncodeQueue = (
  encoder?: PackEncoder,
  stageAudio?: GamePackOptions['stageAudio'],
) => {
  const encoded = new Map<string, () => Uint8Array>();
  const jobs: Array<() => Promise<void>> = [];
  const prepare = (
    load: () => Uint8Array,
    filePath: string,
    loopMeta: LoopAudioMetadata | undefined,
  ) => {
    if (!encoder)
      throw new BuildFailure('pack.encoder', 'OGG game assets require a Vorbis encoder');
    const cacheKey = loopMeta
      ? `${filePath}:${loopMeta.startSample}:${loopMeta.lengthSamples}`
      : filePath;
    const cached = encoded.get(cacheKey);
    if (cached) return cached;
    let output: Artifact | undefined;
    const read = () => {
      if (!output) throw new BuildFailure('pack.encoder', 'Sound encoding has not completed');
      return output.bytes;
    };
    jobs.push(async () => {
      const file = {
        path: filePath,
        bytes: await encoder.encode(load(), loopMeta),
      };
      output = stageAudio?.(file) ?? file;
    });
    encoded.set(cacheKey, read);
    return read;
  };
  return { prepare, run: () => runSoundEncodes(jobs), canEncode: encoder !== undefined };
};

const deferredFile = (path: string, read: () => Uint8Array): Artifact => ({
  path,
  get bytes() {
    return read();
  },
});

const planSoundGameAsset = (
  id: string,
  directory: string,
  source: CatalogAsset<'sound'> | AmbienceCompiledSound,
  packAudio: GameAssetPack['audio'],
  builder: PackBuilder,
  queue: ReturnType<typeof createSoundEncodeQueue>,
  minimumSoundFiles: Artifact[],
) => {
  const prepare = (variant: SoundVariantMeta, filePath: string, load: () => Uint8Array) => {
    const { projected, transcode, codec, loopMeta } = planSoundVariantCodec(
      variant,
      filePath,
      packAudio,
      queue.canEncode,
    );
    const file = `${directory}/${variant.id}.${codec}`;
    const read = codec === 'ogg' ? queue.prepare(load, filePath, loopMeta) : load;
    minimumSoundFiles.push(deferredFile(file, codec === 'ogg' ? () => EMPTY_BYTES : load));
    return {
      variant: { ...projected, file, ...(transcode ? { codec: 'ogg' as const } : {}) },
      read,
    };
  };
  const generated = 'sounds' in source;
  const prepared = generated
    ? source.sounds.map((sound) =>
        prepare(
          { ...sound, id: sound.variant, sampleRate: sound.sample_rate },
          `${id}/${sound.variant}.wav`,
          () => sound.wav,
        ),
      )
    : source.metadata.variants.map((variant) => {
        const path = builder.wav(source.id, variant.id);
        if (!path) throw new BuildFailure('pack.source', `${source.id}/${variant.id}`);
        return prepare(variant, path, () => builder.bytes(path));
      });
  return () => ({
    localFiles: prepared.map(({ variant: { file: path }, read }) =>
      generated ? { path, bytes: read() } : deferredFile(path, read),
    ),
    carried: [],
    detail: {
      id,
      kind: 'sound' as const,
      codec: packAudio,
      variants: prepared.map(({ variant }) => variant),
    },
  });
};

const compileModelGameAsset = (
  bindingId: string,
  source: CatalogAsset<'model'>,
  sourceFiles: IndexedCatalogAssetFiles,
  unitsPerMeter: number,
  builder: PackBuilder,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const filePath = sourceFiles.glbPath;
  if (!filePath) throw new BuildFailure('pack.source', source.id + ': expected embedded GLB');
  const data = builder.bytes(filePath);
  const { colliders, damageState } = readCatalogHooksMeta(
    sourceFiles.hooksPath,
    source.metadata.clips,
    builder.maybeBytes,
  );
  const crowd = readCatalogCrowdMeta(
    source.id,
    sourceFiles,
    builder.maybeBytes,
    (catalogPath, targetName) =>
      catalogPath ? add(targetName, builder.bytes(catalogPath)) : undefined,
  );
  const { rig, armor, states } = readGlbAshfoxMeta(data);
  return {
    id: bindingId,
    kind: 'model',
    model: add(`${source.id}.glb`, data),
    requiredExtensions: readGlbRequiredExtensions(data),
    coordinateSystem: 'gltf2',
    unitsPerMeter,
    clips: source.metadata.clips,
    colliders,
    ...(damageState !== undefined ? { damageState } : {}),
    ...(states ? { states } : {}),
    ...(rig ? { rig } : {}),
    ...(armor ? { armor } : {}),
    ...(crowd ? { crowd } : {}),
  };
};

const compileStructureGameAsset = (
  bindingId: string,
  source: CatalogAsset<'structure'>,
  sourceFiles: IndexedCatalogAssetFiles,
  builder: PackBuilder,
  add: (name: string, bytes: Uint8Array) => string,
): RuntimeAssetDetail => {
  const glbPath = sourceFiles.glbPath;
  if (!glbPath) throw new BuildFailure('pack.source', source.id + ': expected embedded GLB');
  const metaPath = sourceFiles.structureMetaPath;
  if (!metaPath) throw new BuildFailure('pack.source', source.id + ': expected structure metadata');
  const glbBytes = builder.bytes(glbPath);
  const metaBytes = builder.bytes(metaPath);
  const { colliders } = readCatalogHooksMeta(sourceFiles.hooksPath, [], builder.maybeBytes);
  return {
    id: bindingId,
    kind: 'structure',
    colliders,
    model: add(`${source.id}.glb`, glbBytes),
    meta: add(`${source.id}.structure.json`, metaBytes),
    coordinateSystem: 'gltf2',
    unitsPerBlock: 1,
    requiredExtensions: readGlbRequiredExtensions(glbBytes),
    size: source.metadata.size,
    zoneCount: source.metadata.zoneCount,
    lightCount: source.metadata.lightCount,
    interactableCount: source.metadata.interactableCount,
  };
};

interface GameSprites {
  pages?: Artifact[];
  tokens?: ReturnType<typeof bakeUi>['tokens'];
  frames: SpriteAtlasInput[];
  clips: Record<string, SpriteAtlasClip>;
}

function remapSpriteClip(
  clip: SpriteAtlasClip,
  sprite: string,
  key: (name: string) => string,
): SpriteAtlasClip {
  return {
    ...clip,
    ...(clip.bind?.enter !== undefined
      ? { bind: { ...clip.bind, enter: key(clip.bind.enter) } }
      : {}),
    sprite,
    frames: clip.frames.map((step) => ({ ...step, frame: key(step?.frame) })),
  };
}

function validSpriteFrames(
  owner: string | undefined,
  frames: readonly Omit<SpriteAtlasInput, 'png'>[],
  { width, height }: { width: number; height: number },
): owner is string {
  return (
    typeof owner === 'string' &&
    !!owner &&
    frames.length > 0 &&
    frames.every((f) => f?.sprite === owner && f.width === width && f.height === height)
  );
}

function compileSpriteGameAsset(
  id: string,
  source: CatalogAsset<'sprite'>,
  files: IndexedCatalogAssetFiles,
  pack: GameAssetPack,
  builder: PackBuilder,
  add: (name: string, bytes: Uint8Array) => string,
  atlas: GameSprites | undefined,
): RuntimeAssetDetail {
  const fail = (): never => {
    throw new BuildFailure('pack.source', 'Invalid sprite sheet: ' + source.id);
  };
  if (!files.pngPath || !files.spriteMetaPath) return fail();
  const png = builder.bytes(files.pngPath);
  const { width, height } = source.metadata;
  const size = readPngBytesDimensions(png);
  const meta: unknown = JSON.parse(decodeUtf8(builder.bytes(files.spriteMetaPath)));
  if (
    !isClosedContractRecord(meta) ||
    !hasExactContractKeys(meta, new Set(['frames', 'clips'])) ||
    !Array.isArray(meta.frames) ||
    !isClosedContractRecord(meta.clips) ||
    size?.width !== width ||
    size.height !== height * meta.frames.length
  )
    return fail();
  const frames = meta.frames as Omit<SpriteAtlasInput, 'png' | 'sheetRow'>[];
  const clips = Object.entries(meta.clips as Record<string, SpriteAtlasClip>);
  const owner = frames[0]?.sprite;
  if (!validSpriteFrames(owner, frames, source.metadata)) return fail();
  const detail = { id, kind: 'sprite' as const, width, height, pixelsPerUnit: pack.pixelsPerUnit };
  if (!atlas) {
    if (frames.length !== 1 || clips.length || frames[0]!.layout || frames[0]!.hitboxes?.length)
      throw new BuildFailure('pack.source', 'Sprite clips and guides require atlas delivery');
    const { nineSlice } = frames[0]!;
    if (frames[0]!.id !== owner || !validatePngBytes(png)) return fail();
    return {
      ...detail,
      image: add(source.id + '.png', png),
      filter: pack.spriteFilter,
      ...(nineSlice ? { nineSlice } : {}),
    };
  }
  appendSprite(
    atlas,
    id,
    owner,
    frames.map((frame, sheetRow) => ({ ...frame, png, sheetRow })),
    clips,
    fail,
  );
  return detail;
}
function appendSprite(
  atlas: GameSprites,
  id: string,
  owner: string,
  frames: readonly SpriteAtlasInput[],
  clips: [string, SpriteAtlasClip][],
  fail: () => never,
) {
  const key = (name: string) => {
    if (!name || typeof name !== 'string') return fail();
    return spriteFrameId(id, owner, name);
  };
  frames.forEach((frame) => {
    atlas.frames.push({ ...frame, id: key(frame.id), sprite: id });
  });
  for (const [name, clip] of clips) {
    if (clip?.sprite !== owner || !Array.isArray(clip.frames)) return fail();
    atlas.clips[key(name)] = remapSpriteClip(clip, id, key);
  }
}

const planBindingDetail = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  pack: GameAssetPack,
  builder: PackBuilder,
  add: (name: string, bytes: Uint8Array) => string,
  carry: (name: string, read: () => Uint8Array) => void,
  atlas: GameSprites | undefined,
): RuntimeAssetDetail => {
  if (source.kind === 'sprite') {
    return compileSpriteGameAsset(bindingId, source, sourceFiles, pack, builder, add, atlas);
  }
  if (source.kind === 'model') {
    return compileModelGameAsset(bindingId, source, sourceFiles, pack.unitsPerMeter, builder, add);
  }
  if (source.kind === 'structure') {
    return compileStructureGameAsset(bindingId, source, sourceFiles, builder, add);
  }
  if (source.kind === 'vfx')
    return compileVfxGameAsset(bindingId, source, sourceFiles, builder.bytes, add);
  if (source.kind === 'world')
    return compileWorldGameAsset(bindingId, source, sourceFiles, builder.bytes, add, carry);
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

function projectImpacts(
  impacts: NonNullable<GamePackOptions['impacts']>,
  runtime: readonly RuntimeAsset[],
  files: ReadonlyMap<string, Artifact>,
) {
  const sockets = new Map<string, Set<string>>();
  impacts.validateSocket((model, id) => {
    const asset = runtime.find((a) => a.id === model);
    if (asset?.kind !== 'model') return false;
    if (!sockets.has(model)) {
      const anchors =
        parseGlbContainer<{
          extras?: { ashfox?: { hooks?: { anchors?: { id: string; schema: string }[] } } };
        }>(files.get(asset.model)!.bytes)?.gltf.extras?.ashfox?.hooks?.anchors ?? [];
      sockets.set(
        model,
        new Set(anchors.filter((a) => a.schema === 'rig.socket').map((a) => a.id)),
      );
    }
    return sockets.get(model)!.has(id);
  });
  return {
    path: 'impacts.json',
    bytes: encodeUtf8(json(readImpactMatrix(impacts.matrix, runtime))),
  };
}

function expressionOwners(nodes: GltfDocument['nodes'], motion: boolean) {
  const owners = new Map<string, string>();
  for (const node of nodes) {
    const joint = node.extras?.ashfox;
    if (!joint?.id || !joint.motionChannels) continue;
    for (const index of node.children ?? []) {
      const child = nodes[index]?.extras;
      if (!child?.ashfoxId || (!motion && !child.ashfoxPatch)) continue;
      if (owners.has(child.ashfoxId))
        throw new BuildFailure('pack.source', 'Ambiguous expression ' + child.ashfoxId);
      owners.set(child.ashfoxId, joint.id);
    }
  }
  return owners;
}

function planMotions(bindings: GameAssetPack['assets'], builder: PackBuilder) {
  const records = new Map<string, GameMotionSet & { models: string[] }>();
  for (const binding of bindings) {
    const asset = builder.asset(binding.source);
    if (asset.kind !== 'model') continue;
    let owners: Map<string, string> | undefined;
    for (const { path } of asset.files) {
      const id = /\/motions\/([a-z][a-z0-9_]*)\.motion\.glb$/u.exec(path)?.[1];
      if (!id) continue;
      const bytes = builder.bytes(path);
      const motion = parseGlbContainer<GltfDocument>(bytes)?.gltf;
      if (!motion?.animations?.length)
        throw new BuildFailure('pack.source', 'Missing motion clips');
      for (const [target, joint] of expressionOwners(motion.nodes, true)) {
        owners ??= expressionOwners(
          parseGlbContainer<GltfDocument>(
            builder.bytes(builder.sourceFiles(binding.source).glbPath!),
          )!.gltf.nodes,
          false,
        );
        if (owners.get(target) !== joint)
          throw new BuildFailure('pack.source', 'Incompatible motion expression ' + target);
      }
      const file = toFileRecord({ path: 'motions/' + id + '.glb', bytes });
      const previous = records.get(id);
      if (previous) {
        if (previous.file.sha256 !== file.sha256)
          throw new BuildFailure('pack.source', 'Incompatible motion set ' + id);
        previous.models.push(binding.id);
        continue;
      }
      builder.add(file.path, bytes);
      records.set(id, {
        id,
        file,
        models: [binding.id],
        ...motionMetadata(motion.animations, bindings),
      });
    }
  }
  return { records: [...records.values()], files: builder.files };
}
function motionMetadata(
  animations: NonNullable<GltfDocument['animations']>,
  bindings: GameAssetPack['assets'],
) {
  const cues = animations.flatMap((a) => a.extras!.ashfoxCues ?? []);
  const dependencies = (kind: string) =>
    [
      ...new Set(
        cues.filter((c) => c.kind === kind).map((c) => motionDependency(bindings, kind, c.name)),
      ),
    ].sort(compareText);
  return {
    clips: animations.flatMap((a) =>
      a.extras!.ashfoxActions!.map((name) => ({
        name,
        clipId: a.name!,
        durationSeconds: a.extras!.ashfoxDurationSeconds,
      })),
    ),
    sounds: dependencies('sound'),
    effects: dependencies('vfx'),
  };
}
const finalizeGamePack = (
  pack: GameAssetPack,
  pending: ReadonlyArray<{
    readonly detail: RuntimeAssetDetail;
    readonly localFiles: readonly Artifact[];
  }>,
  {
    staged,
    carried,
  }: { readonly staged: readonly Artifact[]; readonly carried: readonly Artifact[] },
  deduplicate: boolean,
  packAtlases: boolean,
  propGlbPaths: ReadonlySet<string>,
  atlas: GameSprites | undefined,
  precedingAssetFiles: number,
  impacts: GamePackOptions['impacts'],
  motions: ReturnType<typeof planMotions>,
  transformGlbs: GameGlbStageTransform = defaultGlbStageTransform,
  ownerOf = (id: string) => id,
): readonly Artifact[] => {
  const transformed = transformGlbs(staged, propGlbPaths, deduplicate, packAtlases);
  const fileByPath = new Map(transformed.files.map((f) => [f.path, f]));
  const bindings = new Map(pending.map(({ detail }, index) => [detail.id, index]));
  const blockOf = (detail: Extract<RuntimeAssetDetail, { kind: 'model' }>) => {
    const bytes = fileByPath.get(detail.model)!.bytes;
    try {
      return compileModelBlock(bytes, detail.colliders, bindings, detail.states);
    } catch (error) {
      throw new BuildFailure('pack.source', `${ownerOf(detail.id)}: ${(error as Error).message}`);
    }
  };
  const runtime: RuntimeAsset[] = pending.map(({ detail, localFiles }) => ({
    ...detail,
    ...(detail.kind === 'model' &&
      (detail.states || detail.colliders.profile === 'block') && { block: blockOf(detail) }),
    files: localFiles.map(({ path }) => toFileRecord(fileByPath.get(path)!)),
  }));
  const sharedFiles = [...transformed.sharedTextures, ...(atlas?.pages ?? [])].sort((a, b) =>
    compareText(a.path, b.path),
  );
  const sharedRecords = sharedFiles.map(toFileRecord);
  const occupiedLower = new Set([
    ...transformed.files.map((f) => f.path.toLowerCase()),
    ...sharedFiles.map((f) => f.path.toLowerCase()),
  ]);
  const spritePacked = atlas
    ? packGameSpriteAtlas(atlas.frames, {
        clips: atlas.clips,
        ...resolveSpriteAtlasPaths(occupiedLower),
      })
    : null;
  const spriteAtlasRecord =
    spritePacked?.imageArtifact && spritePacked.manifestArtifact
      ? {
          image: toFileRecord(spritePacked.imageArtifact),
          manifest: toFileRecord(spritePacked.manifestArtifact),
        }
      : undefined;
  if (Boolean(pack.impacts) !== Boolean(impacts))
    throw new BuildFailure('pack.source', 'Missing or unexpected impact module');
  const impactFile = impacts ? projectImpacts(impacts, runtime, fileByPath) : undefined;
  const tokens =
    atlas?.tokens && spriteAtlasRecord
      ? {
          path: 'ui/tokens.json',
          bytes: encodeUtf8(json({ ...atlas.tokens, atlas: spriteAtlasRecord.manifest.path })),
        }
      : undefined;
  const manifest: GameAssetManifest = {
    ...(motions.records.length && { motions: motions.records }),
    ...(tokens ? { uiTokens: toFileRecord(tokens) } : {}),
    ...(impactFile ? { impacts: toFileRecord(impactFile) } : {}),
    format: GAME_ASSETS_FORMAT,
    version: GAME_ASSETS_VERSION,
    ...(sharedRecords.length > 0 ? { sharedTextures: sharedRecords } : {}),
    ...(spriteAtlasRecord ? { spriteAtlas: spriteAtlasRecord } : {}),
    assets: runtime,
  };
  const normalizedManifest = readGameAssetManifest(manifest);
  const outputFiles: Artifact[] = [
    ...transformed.files,
    ...motions.files,
    ...carried,
    ...(impactFile ? [impactFile] : []),
    ...(tokens ? [tokens] : []),
    ...sharedFiles,
    ...(spritePacked ? spritePacked.files : []),
    { path: 'manifest.json', bytes: encodeUtf8(json(normalizedManifest)) },
  ];
  return archivePack(pack.name, 'game-assets', pack.archive, outputFiles, precedingAssetFiles);
};

const planOneBinding = (
  binding: GameAssetPack['assets'][number],
  pack: GameAssetPack,
  builder: PackBuilder,
  queue: ReturnType<typeof createSoundEncodeQueue>,
  minimumSoundFiles: Artifact[],
  atlas: GameSprites | undefined,
) => {
  const source = builder.asset(binding.source);
  if (source.kind === 'sound')
    return planSoundGameAsset(
      binding.id,
      binding.path,
      source,
      pack.audio,
      builder,
      queue,
      minimumSoundFiles,
    );
  const sourceFiles = builder.sourceFiles(binding.source);
  if (source.kind === 'pack') {
    throw new BuildFailure('pack.source', binding.source);
  }
  const localFiles: Artifact[] = [];
  const carried: Artifact[] = [];
  const detail = planBindingDetail(
    binding.id,
    source,
    sourceFiles,
    pack,
    builder,
    (name, bytes) => {
      const path = `${binding.path}/${name}`;
      localFiles.push({ path, bytes });
      return path;
    },
    (name, read) => carried.push(deferredFile(`${binding.path}/${name}`, read)),
    atlas,
  );
  return () => ({ localFiles, carried, detail });
};

const preflightSoundBudget = (
  pack: GameAssetPack,
  minimumSoundFiles: readonly Artifact[],
  precedingAssetFiles: number,
): void => {
  // Reuse archive validation without constructing a ZIP. Reserve its output slot explicitly.
  archivePack(
    pack.name,
    'game-assets',
    false,
    minimumSoundFiles,
    precedingAssetFiles + (pack.archive ? 1 : 0),
  );
  if (pack.archive) {
    const minimumZipBytes = minimumSoundFiles.reduce((sum, file) => sum + file.bytes.byteLength, 0);
    assertBundleFileSize(minimumZipBytes, `${pack.name}.zip`);
  }
};

const collectCompletedBindings = (
  plannedBindings: readonly ReturnType<typeof planOneBinding>[],
) => {
  const files = { staged: [] as Artifact[], carried: [] as Artifact[] };
  const pending = [];
  const propGlbPaths = new Set<string>();

  for (const complete of plannedBindings) {
    const { localFiles, carried, detail } = complete();
    // A world carries more files than one call takes arguments.
    for (const file of localFiles) files.staged.push(file);
    for (const file of carried) files.carried.push(file);
    if (detail.kind === 'model' && detail.clips.length === 0) propGlbPaths.add(detail.model);
    pending.push({ detail, localFiles });
  }
  pending.sort((a, b) => compareText(a.detail.id, b.detail.id));
  return { files, pending, propGlbPaths };
};

function planSprites(
  pack: GameAssetPack,
  atlas: GameSprites | undefined,
  options: GamePackOptions,
) {
  const planned = new Map<string, ReturnType<typeof planOneBinding>>();
  if (!pack.ui && !options.sprites?.length) return planned;
  if (!atlas) throw new BuildFailure('pack.source', 'Sprite products require atlas delivery');
  const ui = pack.ui && bakeUi(pack, pack.ui, options);
  const sprites: Map<string, GameSpriteProduct> = ui?.sprites ?? new Map();
  const reserved = new Set(pack.assets.map((a) => a.id));
  for (const sprite of options.sprites ?? []) {
    if (reserved.has(sprite.id) || sprites.has(sprite.id))
      throw new BuildFailure('pack.collision', 'Duplicate sprite ' + sprite.id);
    sprites.set(sprite.id, sprite);
  }
  function register(id: string, { width, height }: { width: number; height: number }) {
    planned.set(id, () => ({
      localFiles: [],
      carried: [],
      detail: { id, kind: 'sprite', width, height, pixelsPerUnit: pack.pixelsPerUnit },
    }));
  }
  if (ui) {
    atlas.pages = ui.files;
    atlas.tokens = ui.tokens;
    for (const label of ui.labels) {
      if (planned.has(label.id) || reserved.has(label.id) || sprites.has(label.id))
        throw new BuildFailure('pack.collision', 'Duplicate label ' + label.id);
      atlas.frames.push(label);
      register(label.id, label);
    }
  }
  for (const [id, sprite] of sprites) {
    const fail = (): never => {
      throw new BuildFailure('pack.source', 'Invalid sprite ' + id);
    };
    if (!validSpriteFrames(sprite.id, sprite.frames, sprite.receipt)) return fail();
    appendSprite(atlas, id, sprite.id, sprite.frames, Object.entries(sprite.clips), fail);
    register(id, sprite.receipt);
  }
  return planned;
}

export const compileGamePack = async (
  pack: GameAssetPack,
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
  encoder?: PackEncoder,
  options: GamePackOptions = {},
): Promise<readonly Artifact[]> => {
  const queue = createSoundEncodeQueue(encoder, options.stageAudio);
  const builder = createPackBuilder(pack.name, assets, artifacts);
  const sortedBindings = [...pack.assets].sort((a, b) => compareText(a.id, b.id));
  const minimumSoundFiles: Artifact[] = [{ path: 'manifest.json', bytes: EMPTY_BYTES }];
  // Ambience planning reads the worlds, so their files are checked first.
  for (const { source } of sortedBindings) {
    const asset = builder.asset(source);
    if (asset.kind === 'world') assertWholeWorld(asset, builder.bytes);
  }
  const plannedAmbience = compileWorldAmbienceSounds(sortedBindings, builder, options).map(
    (entry) =>
      planSoundGameAsset(entry.id, entry.id, entry, pack.audio, builder, queue, minimumSoundFiles),
  );
  const atlas: GameSprites | undefined =
    options.packAtlases === false ? undefined : { frames: [], clips: Object.create(null) };
  const sprites = planSprites(pack, atlas, options);
  const plannedBindings = sortedBindings
    .filter((b) => !sprites.has(b.id))
    .map((binding) => planOneBinding(binding, pack, builder, queue, minimumSoundFiles, atlas));
  plannedBindings.push(...sprites.values(), ...plannedAmbience);
  if (minimumSoundFiles.length > 1) {
    preflightSoundBudget(pack, minimumSoundFiles, artifacts.length);
  }
  await queue.run();
  const { files, pending, propGlbPaths } = collectCompletedBindings(plannedBindings);
  return finalizeGamePack(
    pack,
    pending,
    files,
    options.deduplicateTextures ?? true,
    options.packAtlases ?? true,
    propGlbPaths,
    atlas,
    artifacts.length,
    options.impacts,
    planMotions(sortedBindings, builder),
    options.transformGlbs,
    options.ownerOf,
  );
};
