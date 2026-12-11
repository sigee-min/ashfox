import {
  compileAmbienceSoundAssets,
  readWorldManifest,
  resolveWorldAmbience,
  virtualLibrarySpecifierFromPath,
  type AmbienceCompiledSound,
  type AmbiencePresetId,
  type AmbienceReverbSpace,
  type GameAssetPack,
  type WorldAmbiencePresetWire,
  type WorldAmbienceWire,
} from '@ashfox/engine-core';
import { compareText, decodeUtf8 } from '@ashfox/internal-contracts';
import type { Artifact, LoopAudioMetadata } from '../../bundle/contract';
import type { PackBuilder } from '../builder';
import { projectSoundVariantBase, type SoundVariantMeta } from '../runtimeProjector';
import type { RuntimeAsset } from './contract';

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
  presets: Partial<Record<AmbiencePresetId, WorldAmbiencePresetWire>>,
  reverb: Partial<Record<AmbienceReverbSpace, string>>,
): boolean => {
  let merged = false;
  for (const [id, preset] of Object.entries(ambience.presets)) {
    if (!preset) continue;
    presets[id as AmbiencePresetId] = preset;
    merged = true;
  }
  for (const [space, assetId] of Object.entries(ambience.reverb ?? {})) {
    if (!assetId) continue;
    reverb[space as AmbienceReverbSpace] = assetId;
    merged = true;
  }
  return merged;
};

const collectMergedWorldAmbience = (
  bindings: readonly GameAssetPack['assets'][number][],
  builder: PackBuilder,
): WorldAmbienceWire | null => {
  const presets: Partial<Record<AmbiencePresetId, WorldAmbiencePresetWire>> = {};
  const reverb: Partial<Record<AmbienceReverbSpace, string>> = {};
  let hasAny = false;
  for (const binding of bindings) {
    if (builder.asset(binding.source).kind !== 'world') continue;
    const metaPath = builder.sourceFiles(binding.source).worldMetaPath;
    if (!metaPath) continue;
    const manifest = readWorldManifest(JSON.parse(decodeUtf8(builder.bytes(metaPath))));
    if (manifest.ambience && mergeWorldAmbience(manifest.ambience, presets, reverb)) hasAny = true;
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
  stdLibrary: ReadonlyMap<string, string> | undefined,
): readonly (() => PlannedAmbienceSound)[] => {
  if (!stdLibrary) return [];
  const merged = collectMergedWorldAmbience(bindings, builder);
  if (!merged) return [];
  const claimedIds = new Set(bindings.map((b) => b.id));
  const readStd = (logicalPath: string): string | undefined => {
    const direct = stdLibrary.get(logicalPath);
    if (direct !== undefined) return direct;
    const spec = virtualLibrarySpecifierFromPath(logicalPath);
    return spec ? stdLibrary.get(spec) : undefined;
  };
  const { ambience: resolved } = resolveWorldAmbience('pack.world', readStd);
  return compileAmbienceSoundAssets(merged, resolved, readStd)
    .filter((entry) => !claimedIds.has(entry.id))
    .sort((a, b) => compareText(a.id, b.id))
    .map((entry) => buildPlannedAmbienceSound(entry, packAudio, queue, minimumSoundFiles));
};
