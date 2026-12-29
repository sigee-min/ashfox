import type { AmbienceCompiledSound } from '@ashfox/engine-core';
import type {
  AmbiencePresetId,
  RoomProgram,
  WorldAmbiencePresetWire,
  WorldAmbienceWire,
} from '../../../../library/sdk/spec/ambience';
import { sourceReader, type GameAssetPack } from '@ashfox/engine-core/exports/nonWorld';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import {
  REGIONAL_INDEX_FILE,
  joinRegionalFile,
  readRegionalHeader,
  type RegionalPointer,
  type RegionalScene,
} from '../../../../library/sdk/spec/regionalIndex';
import { BuildFailure, type Artifact, type LoopAudioMetadata } from '../../bundle/contract';
import { json } from '../../shared/digest';
import type { PackBuilder } from '../builder';
import { planSoundVariantCodec } from '../runtimeProjector';
import type { GamePackOptions, RuntimeAsset } from './contract';

type SoundRuntimeDetail = Omit<Extract<RuntimeAsset, { kind: 'sound' }>, 'files'>;

interface AmbienceEncodeQueue {
  readonly canEncode: boolean;
  readonly prepare: (
    load: () => Uint8Array,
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
  reverb: Record<string, RoomProgram['impulses'][string]>,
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
  for (const [id, response] of Object.entries(ambience.acoustics?.impulses ?? {})) {
    const previous = reverb[id];
    if (previous && json(previous) !== json(response)) {
      throw new BuildFailure('pack.ambience-source', `Conflicting world ambience reverb: ${id}`);
    }
    reverb[id] = response;
    merged = true;
  }
  return merged;
};

/** What a world plays, from the scene file of the generation its pointer names. */
const soundscapeOf = (pointer: string, builder: PackBuilder): RegionalScene['soundscape'] => {
  const { generation, indexParts } = JSON.parse(
    decodeUtf8(builder.bytes(pointer)),
  ) as RegionalPointer;
  const under = `${pointer.slice(0, pointer.lastIndexOf('/'))}/generations/${generation}/`;
  const text = (file: Parameters<typeof joinRegionalFile>[0]): string =>
    decodeUtf8(joinRegionalFile(file, (path) => builder.bytes(under + path)));
  const index = text({ path: REGIONAL_INDEX_FILE, parts: indexParts });
  const { scene } = readRegionalHeader(index.slice(0, index.indexOf('\n')));
  return (JSON.parse(text(scene)) as RegionalScene).soundscape;
};

const collectMergedWorldAmbience = (
  bindings: readonly GameAssetPack['assets'][number][],
  builder: PackBuilder,
): WorldAmbienceWire | null => {
  const presets: Record<AmbiencePresetId, WorldAmbiencePresetWire> = {};
  const reverb: Record<string, RoomProgram['impulses'][string]> = {};
  let hasAny = false;
  for (const binding of bindings) {
    if (builder.asset(binding.source).kind !== 'world') continue;
    const metaPath = builder.sourceFiles(binding.source).worldMetaPath;
    if (!metaPath) continue;
    const { presets: played, acoustics } = soundscapeOf(metaPath, builder);
    const ambience = { emitters: [], enclosures: [], beds: [], acoustics, presets: played };
    if (mergeWorldAmbience(ambience, presets, reverb)) hasAny = true;
  }
  if (!hasAny) return null;
  const hasReverb = Object.keys(reverb).length > 0;
  return {
    emitters: [],
    enclosures: [],
    beds: [],
    presets,
    ...(hasReverb
      ? { acoustics: { profiles: {}, zones: [], surfaces: {}, impulses: reverb } }
      : {}),
  };
};

const prepareAmbienceVariant = (
  assetId: string,
  sound: AmbienceCompiledSound['sounds'][number],
  packAudio: GameAssetPack['audio'],
  queue: AmbienceEncodeQueue,
  minimumSoundFiles: Artifact[],
) => {
  const virtualPath = `${assetId}/${sound.variant}.wav`;
  const { projected, transcode, codec, loopMeta } = planSoundVariantCodec(
    { ...sound, id: sound.variant, sampleRate: sound.sample_rate },
    virtualPath,
    packAudio,
    queue.canEncode,
  );
  const outPath = `${assetId}/${sound.variant}.${codec}`;
  const read =
    codec === 'ogg' ? queue.prepare(() => sound.wav, virtualPath, loopMeta) : () => sound.wav;
  minimumSoundFiles.push({
    path: outPath,
    bytes: codec === 'ogg' ? EMPTY_BYTES : sound.wav,
  });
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
  for (const id of Object.keys(ambience.acoustics?.impulses ?? {})) {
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
  const merged = collectMergedWorldAmbience(bindings, builder);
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
    sourceReader(ambienceSources),
    ambienceSources.keys(),
  );
  return worldAmbience
    .compileAmbienceSoundAssets(merged, resolved, ambienceSources)
    .map((entry) => buildPlannedAmbienceSound(entry, packAudio, queue, minimumSoundFiles));
};
