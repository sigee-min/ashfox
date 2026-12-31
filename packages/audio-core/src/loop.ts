import { smoothstep01 } from '@ashfox/internal-contracts';
import type { SoundRecipe } from './contract';
import { frame } from './curve';

/** Uncentered normalized correlation of the outgoing and incoming overlap regions, clamped to [0, 1]. */
const overlapCorrelation = (
  pcm: Float64Array,
  outStart: number,
  inStart: number,
  length: number,
): number => {
  let cross = 0,
    outEnergy = 0,
    inEnergy = 0;
  for (let i = 0; i < length; i += 1) {
    const a = pcm[outStart + i]!,
      b = pcm[inStart + i]!;
    cross += a * b;
    outEnergy += a * a;
    inEnergy += b * b;
  }
  const norm = Math.sqrt(outEnergy * inEnergy);
  return norm > 1e-20 ? Math.min(1, Math.max(0, cross / norm)) : 1;
};

/**
 * Bake a loop cycle with a correlation-adaptive power-preserving crossfade.
 * Smoothstep weights are normalized by the expected mix power
 * `(1-w)^2 + w^2 + 2ρ(1-w)w = 1 - 2(1-ρ)(1-w)w`, so correlated material keeps equal-gain behaviour
 * (ρ = 1) while decorrelated material (ρ = 0) gets an equal-power seam instead
 * of a ~3 dB dip once per cycle.
 */
export const bakeLoop = (
  pcm: Float64Array,
  playback: SoundRecipe['playback'],
  channels: 1 | 2 = 1,
  reference = pcm,
): Float64Array => {
  if (playback.kind === 'oneshot') return pcm;
  const s = frame(playback.start),
    e = frame(playback.end),
    x = frame(playback.crossfade);
  const result = new Float64Array((e - s - x) * channels);
  result.set(pcm.subarray((s + x) * channels, (e - x) * channels));
  const tailStart = (e - s - 2 * x) * channels;
  const rho = overlapCorrelation(reference, (e - x) * channels, s * channels, x * channels);
  for (let k = 0; k < x; k += 1) {
    const u = k / (x - 1),
      w = smoothstep01(u),
      norm = Math.sqrt(1 - 2 * (1 - rho) * (1 - w) * w),
      fadeOut = (1 - w) / norm,
      fadeIn = w / norm;
    for (let ch = 0; ch < channels; ch += 1) {
      result[tailStart + k * channels + ch] =
        fadeOut * pcm[(e - x + k) * channels + ch]! + fadeIn * pcm[(s + k) * channels + ch]!;
    }
  }
  return result;
};

/** Length of the release fade every one-shot ends with. */
const ONESHOT_RELEASE_SECONDS = 0.02;

/**
 * One-shot release: a raised-cosine fade over the last 20 ms that reaches
 * exactly zero on the final frame, so a tail cut by `duration` (reverb, FX
 * feedback, a sustained layer) ends without a click. Applied after mastering
 * so no later filter can lift the final frames off zero.
 */
export const releaseOneshot = (pcm: Float64Array, channels: 1 | 2, rate: number): void => {
  const frames = pcm.length / channels;
  const fade = Math.min(frames, Math.max(2, Math.round(ONESHOT_RELEASE_SECONDS * rate)));
  for (let k = 0; k < fade - 1; k += 1) {
    const w = 0.5 * (1 + Math.cos((Math.PI * (k + 1)) / fade));
    const at = (frames - fade + k) * channels;
    for (let ch = 0; ch < channels; ch += 1) pcm[at + ch] = pcm[at + ch]! * w;
  }
  pcm.fill(0, -channels);
};
