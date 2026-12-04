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
): Float64Array => {
  if (playback.kind === 'oneshot') return pcm;
  const s = frame(playback.start),
    e = frame(playback.end),
    x = frame(playback.crossfade);
  const result = new Float64Array((e - s - x) * channels);
  result.set(pcm.subarray((s + x) * channels, (e - x) * channels));
  const tailStart = (e - s - 2 * x) * channels;
  const rho = overlapCorrelation(pcm, (e - x) * channels, s * channels, x * channels);
  for (let k = 0; k < x; k += 1) {
    const u = k / (x - 1),
      w = u * u * (3 - 2 * u),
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
