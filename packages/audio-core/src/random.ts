import type { SoundRecipe, SoundVariant, SoundVoice } from './contract';
import { randomSeed } from './seed';

export const AUDIO_POLICY = 'sound:stereo-fx-whoosh-waveguide-cascade:pcm16';

export type Domain =
  | 'timing'
  | 'pitch'
  | 'gain'
  | 'duration'
  | 'noise'
  | 'breath'
  | 'jitter'
  | 'trill-phase'
  | 'excitation'
  | 'grain'
  | 'turbulence'
  | 'drift'
  | 'rattle'
  | 'vortex';

export const random =
  (seed: number): (() => number) =>
  () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };

export const streams =
  (
    recipe: SoundRecipe,
    variant: SoundVariant,
    sequence: string,
    iteration: number,
    step: string,
    voice: string,
  ) =>
  (domain: Domain): (() => number) =>
    random(
      randomSeed([
        AUDIO_POLICY,
        recipe.id,
        recipe.seed,
        variant.id,
        variant.seed,
        sequence,
        iteration,
        step,
        voice,
        domain,
      ]),
    );

/**
 * The single drift-seed authority: an explicit `drift.seed` wins; otherwise each
 * voice of each variant gets its own deterministic Perlin curve, so layered
 * voices and round-robin variants never drift in lockstep.
 */
export const resolveDriftSeed = (
  recipe: SoundRecipe,
  variant: SoundVariant,
  voice: SoundVoice,
): number =>
  voice.drift?.seed !== undefined
    ? voice.drift.seed >>> 0
    : randomSeed([
        AUDIO_POLICY,
        recipe.id,
        recipe.seed,
        variant.id,
        variant.seed,
        voice.id,
        'drift',
      ]);
