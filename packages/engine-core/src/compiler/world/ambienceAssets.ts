import { renderSpaceImpulseResponse, type SoundProduct } from '@ashfox/audio-core';
import { compareText, fnv1a32 } from '@ashfox/internal-contracts';
import {
  AMBIENCE_REVERB_SPACES,
  type AmbiencePresetId,
  type AmbienceReverbSpace,
  type WorldAmbienceWire,
} from '../../../../../packages/library/sdk/spec/ambience';
import type { DirectoryFile } from '../../project/directory/contract';
import type { DirectoryFileIndex } from '../directory/imports';
import { compilePreparedSound, prepareDirectorySound } from '../directory/sound';
import type { AmbienceLayerSpec, ResolvedWorldAmbience } from './ambienceDesign';

export interface AmbienceCompiledSound {
  /** Game-manifest `kind: 'sound'` asset id (e.g. `ambience/nature/river_current`). */
  readonly id: string;
  readonly sounds: readonly SoundProduct[];
}

interface LayerSoundTarget {
  readonly id: string;
  readonly moduleSpecifier: string;
  readonly voice: string;
  readonly loop: boolean;
}

const isReverbSpace = (value: string): value is AmbienceReverbSpace =>
  (AMBIENCE_REVERB_SPACES as readonly string[]).includes(value);

/** Canonical game-manifest asset id for a compiled enclosure reverb impulse response. */
export const ambienceReverbAssetId = (space: AmbienceReverbSpace): string =>
  `ambience/reverb/${space}`;

const collectLayerTargets = (
  ambience: WorldAmbienceWire,
  resolved: ResolvedWorldAmbience,
): readonly LayerSoundTarget[] => {
  const byId = new Map<string, LayerSoundTarget>();
  for (const presetId of Object.keys(ambience.presets).sort(compareText)) {
    const spec = resolved.presets[presetId as AmbiencePresetId];
    const wire = ambience.presets[presetId as AmbiencePresetId];
    if (!spec || !wire || wire.layers.length !== spec.layers.length) {
      throw new Error(`Ambience preset "${presetId}" does not match its source`);
    }
    for (const [index, layer] of spec.layers.entries()) {
      if (wire.layers[index]?.sound !== layer.sound) {
        throw new Error(
          `Unresolved ambience sound "${wire.layers[index]?.sound}" in "${presetId}"`,
        );
      }
      const existing = byId.get(layer.sound);
      const isLoop = layer.intervalS === undefined;
      if (!existing || (isLoop && !existing.loop)) {
        byId.set(layer.sound, {
          id: layer.sound,
          moduleSpecifier: layer.moduleSpecifier,
          voice: layer.voice,
          loop: isLoop,
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id));
};

const synthAmbienceSoundSource = (target: LayerSoundTarget): string => {
  const hash = (fnv1a32(target.id) >>> 0).toString(36).slice(0, 6);
  const stem = target.voice.replace(/[^a-z0-9_]/gu, '_').slice(0, 20);
  const unitId = `amb_${stem}_${hash}`;
  const seed = (fnv1a32(target.id) % 899_999) + 1001;
  const duration = target.loop ? '3.2s' : '1.5s';
  const stepDur = target.loop ? '3.05s' : '1.35s';
  const loopDecl = target.loop ? '\n  loop { at = 0.35s..2.75s; xfade = 80ms; }' : '';
  const baseVar = (seed % 900) + 17;
  const bodyGain = target.loop
    ? 'gain = smooth(0: 0.68 -> 0.5: 0.78 -> 1: 0.68);'
    : 'gain { env = ad; attack = 6ms; peak = 0.48; curve = exp; }';
  const airGain = target.loop
    ? 'gain = smooth(0: 0.28 -> 0.5: 0.36 -> 1: 0.28);'
    : 'gain { env = ad; attack = 6ms; peak = 0.78; curve = exp; }';
  return [
    'ashfox 1',
    `sound ${unitId} {`,
    `  import "${target.moduleSpecifier}" as src;`,
    '  profile = ambient;',
    `  duration = ${duration};`,
    '  channels = 2;',
    `  seed = ${seed};`,
    '  space { preset = courtyard; mix = 14%; }',
    '  voice env_body : noise {',
    '    color = pink;',
    '    highpass = 75hz;',
    '    lowpass = 1200hz;',
    '    eq { low = (180hz, 3db); }',
    '    drift { target = pan; depth = 22%; rate = 0.24hz; }',
    `    ${bodyGain}`,
    '  }',
    '  voice env_air : noise {',
    '    color = white;',
    '    filter : bandpass { cutoff = 5000hz; q = 1.6; }',
    '    highpass = 3400hz;',
    '    lowpass = 6200hz;',
    '    drift { target = pan; depth = 28%; rate = 0.31hz; }',
    `    ${airGain}`,
    '  }',
    '  seq main {',
    '    start = 0ms;',
    `    step main_voice { voice = src.${target.voice}; at = 0ms; duration = ${stepDur}; vary_gain = 90%..110%; }`,
    `    step body_bed { voice = env_body; at = 0ms; duration = ${stepDur}; gain = 0.9; vary_gain = 92%..108%; }`,
    `    step air_bed { voice = env_air; at = 0ms; duration = ${stepDur}; gain = 0.95; vary_gain = 92%..108%; }`,
    '  }',
    `  variants { base = ${baseVar}; alternate = ${baseVar + 1}; }${loopDecl}`,
    '  master { target = -14lufs; peak = -1.5db; warmth = 18%; air = 18%; glue = 18%; limit = true; }',
    '}',
  ].join('\n');
};

const compileLayerSound = (
  target: LayerSoundTarget,
  files: Map<string, DirectoryFile>,
): AmbienceCompiledSound => {
  const entryPath = `assets/sounds/${target.id.replace(/\//gu, '_')}.ashfox`;
  const source = synthAmbienceSoundSource(target);
  const previous = files.get(entryPath);
  files.set(entryPath, { path: entryPath, source });
  const prepared = prepareDirectorySound(files, entryPath);
  if (previous) files.set(entryPath, previous);
  else files.delete(entryPath);
  const compiled = compilePreparedSound(prepared, entryPath);
  return Object.freeze({ id: target.id, sounds: compiled.sounds });
};

/**
 * Compiles every std sound module voice referenced by `ambience.presets` and every reverb IR
 * referenced by `ambience.reverb` deterministically through `@ashfox/audio-core`.
 */
export const compileAmbienceSoundAssets = (
  ambience: WorldAmbienceWire,
  resolved: ResolvedWorldAmbience,
  sourceFiles: DirectoryFileIndex,
): readonly AmbienceCompiledSound[] => {
  const files = new Map(sourceFiles);
  const out: AmbienceCompiledSound[] = collectLayerTargets(ambience, resolved).map((target) =>
    compileLayerSound(target, files),
  );
  for (const [space, assetId] of Object.entries(ambience.reverb ?? {}).sort(([a], [b]) =>
    compareText(a, b),
  )) {
    if (!assetId || !isReverbSpace(space)) continue;
    out.push(
      Object.freeze({ id: assetId, sounds: Object.freeze([renderSpaceImpulseResponse(space)]) }),
    );
  }
  out.sort((a, b) => compareText(a.id, b.id));
  return Object.freeze(out);
};

/** Strips compiler-only module metadata from a resolved layer for the closed wire manifest. */
export const projectAmbienceLayerWire = (layer: AmbienceLayerSpec) => ({
  sound: layer.sound,
  gain: layer.gain,
  innerRadius: layer.innerRadius,
  outerRadius: layer.outerRadius,
  stageMask: layer.stageMask,
  rainCoupling: layer.rainCoupling,
  windCoupling: layer.windCoupling,
  ...(layer.intervalS ? { intervalS: layer.intervalS } : {}),
});
