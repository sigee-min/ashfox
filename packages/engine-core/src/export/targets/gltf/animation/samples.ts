import type { TransformChannel } from '../../../../model';
import {
  alignQuatSequence,
  decimateLinearSamples,
  type DecimationDiagnosticContext,
} from './animDecimate';

export interface GltfAnimationSamples {
  times: readonly number[];
  values: readonly number[];
  componentCount: 3 | 4;
  interpolation: 'LINEAR' | 'STEP';
}

const sampleValue = (samples: GltfAnimationSamples, index: number): number[] =>
  samples.values.slice(index * samples.componentCount, (index + 1) * samples.componentCount);

const equalValue = (samples: GltfAnimationSamples, left: number, right: number): boolean =>
  sampleValue(samples, left).every(
    (value, component) =>
      Math.fround(value) === Math.fround(sampleValue(samples, right)[component]),
  );

const retainedStepIndices = (samples: GltfAnimationSamples): number[] => {
  const last = samples.times.length - 1;
  if (last <= 1) return samples.times.map((_, index) => index);
  const retained = [0];
  for (let index = 1; index < last; index += 1) {
    if (!equalValue(samples, index - 1, index)) retained.push(index);
  }
  retained.push(last);
  return retained;
};

/**
 * Drops redundant keys: STEP channels keep only value changes, LINEAR channels use
 * error-bounded decimation (see `animDecimate.ts`). Rotation outputs are re-aligned to
 * one hemisphere after decimation so retained neighbours interpolate along the short arc.
 */
export const optimizeGltfAnimationSamples = (
  channel: TransformChannel,
  samples: GltfAnimationSamples,
  context?: DecimationDiagnosticContext,
): GltfAnimationSamples => {
  if (samples.times.length * samples.componentCount !== samples.values.length) {
    throw new Error('glTF animation sample arrays do not have matching sizes.');
  }
  const retained =
    samples.interpolation === 'STEP'
      ? retainedStepIndices(samples)
      : decimateLinearSamples(channel.property, samples, undefined, context);
  const values = retained.flatMap((index) => sampleValue(samples, index));
  return {
    ...samples,
    times: retained.map((index) => samples.times[index]!),
    values: channel.property === 'rotation' ? alignQuatSequence(values) : values,
  };
};
