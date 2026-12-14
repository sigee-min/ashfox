import type {
  AmbienceCompiledSound,
  AmbiencePresetId,
  AmbienceReverbSpace,
  WorldAmbiencePresetWire,
  WorldAmbienceWire,
} from '@ashfox/engine-core';
import type { GameAssetPack } from '@ashfox/engine-core/exports/nonWorld';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact, type LoopAudioMetadata } from '../../bundle/contract';
import { json } from '../../shared/digest';
import type { PackBuilder } from '../builder';
import { projectSoundVariantBase, type SoundVariantMeta } from '../runtimeProjector';
import type { GamePackOptions, RuntimeAsset, WorldAmbienceAdapter } from './contract';

type SoundRuntimeDetail = Omit<Extract<RuntimeAsset, { kind: 'sound' }>, 'files'>;

interface AmbienceEncodeQueue {
  readonly canEncode: boolean;
  readonly prepare: (
    data: Uint8Array,
    filePath: string,
    loopMeta: LoopAudioMetadata | undefined,
  ) => () => Uint8Array;
}

interface PlannedAmbienceSound {
  readonly localFiles: readonly Artifact[];
  readonly paths: readonly string[];
  readonly detail: SoundRuntimeDetail;
}

const EMPTY_BYTES = new Uint8Array(0);

const mergeWorldAmbience = (
  ambience: WorldAmbienceWire,
  presets: Record<AmbiencePresetId, WorldAmbiencePresetWire>,
  reverb: Partial<Record<AmbienceReverbSpace, string>>,
): boolean => {
  let merged = false;
  for (const [id, preset] of Object.entries(ambience.presets)) {
    if (!preset) continue;
    const previous = presets[id as AmbiencePresetId];
    if (previous && json(previous) !== json(preset)) {
      throw new BuildFailure('pack.ambience-source', `Conflicting world ambience preset: ${id}`);
    }
    presets[id as AmbiencePresetId] = preset;
    merged = true;
  }
  for (const [space, assetId] of Object.entries(ambience.reverb ?? {})) {
    if (!assetId) continue;
    const previous = reverb[space as AmbienceReverbSpace];
    if (previous && previous !== assetId) {
      throw new BuildFailure('pack.ambience-source', `Conflicting world ambience reverb: ${space}`);
    }
    reverb[space as AmbienceReverbSpace] = assetId;
    merged = true;
  }
  return merged;
};

const collectMergedWorldAmbience = (
  bindings: readonly GameAssetPack['assets'][number][],
  builder: PackBuilder,
  adapter: WorldAmbienceAdapter,
): WorldAmbienceWire | null => {
  const presets: Record<AmbiencePresetId, WorldAmbiencePresetWire> = {};
  const reverb: Partial<Record<AmbienceReverbSpace, string>> = {};
  let hasAny = false;
  for (const binding of bindings) {
    if (builder.asset(binding.source).kind !== 'world') continue;
    const metaPath = builder.sourceFiles(binding.source).worldMetaPath;
    if (!metaPath) continue;
    const ambience = adapter.readManifestAmbience(JSON.parse(decodeUtf8(builder.bytes(metaPath))));
    if (ambience && mergeWorldAmbience(ambience, presets, reverb)) hasAny = true;
  }
  if (!hasAny) return null;
  const hasReverb = Object.keys(reverb).length > 0;
  return { emitters: [], enclosures: [], beds: [], presets, ...(hasReverb ? { reverb } : {}) };
};

const prepareAmbienceVariant = (
  assetId: string,
  sound: AmbienceCompiledSound['sounds'][number],
  packAudio: GameAssetPack['audio'],
  queue: AmbienceEncodeQueue,
  minimumSoundFiles: Artifact[],
) => {
  const meta: SoundVariantMeta = {
    id: sound.variant,
    frames: sound.frames,
    sampleRate: sound.sample_rate,
    channels: sound.channels,
    playback: sound.playback,
    peak: sound.peak,
    rms: sound.rms,
    dc: sound.dc,
    seamDelta: sound.seamDelta,
    maxAdjacentDelta: sound.maxAdjacentDelta,
  };
  const virtualPath = `${assetId}/${sound.variant}.wav`;
  const projected = projectSoundVariantBase(meta, virtualPath);
  const transcode = projected.stream && packAudio === 'wav' && queue.canEncode;
  const codec = transcode ? 'ogg' : packAudio;
  const loopMeta =
    sound.playback.kind === 'loop'
      ? {
          startSample: sound.playback.startFrame,
          lengthSamples: sound.playback.endFrame - sound.playback.startFrame,
        }
      : undefined;
  const outPath = `${assetId}/${sound.variant}.${codec}`;
  const read = codec === 'ogg' ? queue.prepare(sound.wav, virtualPath, loopMeta) : () => sound.wav;
  minimumSoundFiles.push({ path: outPath, bytes: codec === 'ogg' ? EMPTY_BYTES : sound.wav });
  return { projected, outPath, transcode, read };
};

const buildPlannedAmbienceSound = (
  entry: AmbienceCompiledSound,
  packAudio: GameAssetPack['audio'],
  queue: AmbienceEncodeQueue,
  minimumSoundFiles: Artifact[],
): (() => PlannedAmbienceSound) => {
  const prepared = entry.sounds.map((sound) =>
    prepareAmbienceVariant(entry.id, sound, packAudio, queue, minimumSoundFiles),
  );
  return () => {
    const localFiles: Artifact[] = [];
    const paths: string[] = [];
    const variants = prepared.map(({ projected, outPath, transcode, read }) => {
      localFiles.push({ path: outPath, bytes: read() });
      paths.push(outPath);
      return { ...projected, file: outPath, ...(transcode ? { codec: 'ogg' as const } : {}) };
    });
    return {
      localFiles,
      paths,
      detail: { id: entry.id, kind: 'sound', codec: packAudio, variants },
    };
  };
};

const assertAmbienceIdsAvailable = (
  ambience: WorldAmbienceWire,
  bindings: readonly GameAssetPack['assets'][number][],
): void => {
  const ids = new Set<string>();
  for (const preset of Object.values(ambience.presets)) {
    for (const layer of preset.layers) ids.add(layer.sound.toLowerCase());
  }
  for (const id of Object.values(ambience.reverb ?? {})) {
    if (ids.has(id.toLowerCase())) {
      throw new BuildFailure(
        'pack.ambience-collision',
        `Generated ambience asset ID overlaps: ${id}`,
      );
    }
    ids.add(id.toLowerCase());
  }
  const collision = bindings.find(({ id }) => ids.has(id.toLowerCase()));
  if (collision) {
    throw new BuildFailure(
      'pack.ambience-collision',
      `Asset ID is reserved for world ambience: ${collision.id}`,
    );
  }
};

/**
 * Plans deterministic game-manifest `kind: 'sound'` entries for every ambience sound layer and
 * reverb impulse response referenced by `world` assets in the pack.
 */
export const planWorldAmbienceSounds = (
  bindings: readonly GameAssetPack['assets'][number][],
  packAudio: GameAssetPack['audio'],
  builder: PackBuilder,
  queue: AmbienceEncodeQueue,
  minimumSoundFiles: Artifact[],
  { worldAmbience, ambienceSources }: GamePackOptions,
): readonly (() => PlannedAmbienceSound)[] => {
  if (!worldAmbience) {
    const world = bindings.find(({ source }) => builder.asset(source).kind === 'world');
    if (world)
      throw new BuildFailure(
        'pack.domain-unavailable',
        `World pack binding requires the world build entry: ${world.id}`,
      );
    return [];
  }
  const merged = collectMergedWorldAmbience(bindings, builder, worldAmbience);
  if (!merged) return [];
  assertAmbienceIdsAvailable(merged, bindings);
  if (!ambienceSources) {
    throw new BuildFailure(
      'pack.ambience-source',
      'World ambience requires its effective source files',
    );
  }
  const { ambience: resolved } = worldAmbience.resolveWorldAmbience(
    'pack.world',
    (path) => ambienceSources.get(path)?.source,
    ambienceSources.keys(),
  );
  return worldAmbience
    .compileAmbienceSoundAssets(merged, resolved, ambienceSources)
    .map((entry) => buildPlannedAmbienceSound(entry, packAudio, queue, minimumSoundFiles));
};
