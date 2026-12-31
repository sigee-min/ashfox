import { encodeUtf8, fnv1a32, lerp, smoothstep01 } from '@ashfox/internal-contracts';
import type { SoundRecipe, SoundVariant, SoundVoice } from './contract';

const randomSeed = (key: readonly (string | number)[]): number => {
  let h = fnv1a32(encodeUtf8(JSON.stringify(key)));
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  return h >>> 0 || 1;
};

/** Smoothstepped random-target modulator stepping every `stepFrames` samples. */
export const createSmoothNoise = (stepFrames: number, rand: () => number): (() => number) => {
  let frame = 0;
  let prev = rand();
  let next = rand();
  return () => {
    if (frame >= stepFrames) {
      prev = next;
      next = rand();
      frame = 0;
    }
    return lerp(prev, next, smoothstep01(frame++ / stepFrames));
  };
};

export const AUDIO_POLICY = 'sound:stereo-fx-whoosh-waveguide-cascade:ordinal-streams:pcm16';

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
    sequence: string | number,
    iteration: number,
    step: string | number,
  ) =>
  (domain: Domain): (() => number) =>
    random(
      randomSeed([
        recipe.seed,
        recipe.variants.indexOf(variant),
        variant.seed,
        sequence,
        iteration,
        step,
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
        recipe.seed,
        recipe.variants.indexOf(variant),
        variant.seed,
        recipe.sequences.some((s) => s.layer) ? voice.id : recipe.voices.indexOf(voice),
        'drift',
      ]);
