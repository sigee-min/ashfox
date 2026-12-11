import type { TransformChannel } from '../../../../model';
import { ProjectExportError } from '../../../contract';
import {
  gltfMixedStepTransitions,
  isMixedStepLinearChannel,
} from '../../../../animation/capability/gltfExport';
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

/** Reject only collisions that survive STEP value-change optimization. */
const assertRetainedStepTimeOrder = (
  channel: TransformChannel,
  times: readonly number[],
  context?: DecimationDiagnosticContext,
): void => {
  for (let index = 1; index < times.length; index += 1) {
    const previous = times[index - 1]!;
    const current = times[index]!;
    if (Math.fround(current) > Math.fround(previous)) continue;
    throw new ProjectExportError('glTF STEP animation timestamp collision.', [
      {
        code: 'animation.key_order',
        severity: 'error',
        path: context?.path ?? `animations.channels.${channel.id}`,
        message: `Retained glTF STEP timestamps [${previous}, ${current}] are not strictly increasing in Float32.`,
        fix: 'Separate retained STEP key times so adjacent timestamps remain distinct in IEEE-754 Float32.',
        ...(context?.clipId !== undefined ? { clipIds: [context.clipId] } : {}),
        ...(context?.entityId !== undefined ? { entityIds: [context.entityId] } : {}),
      },
    ]);
  }
};

const sampleIndexAt = (samples: GltfAnimationSamples, time: number): number => {
  const index = samples.times.indexOf(time);
  if (index < 0) {
    throw new Error(`Mixed STEP/LINEAR glTF transition time ${time} is missing from its samples.`);
  }
  return index;
};

/**
 * Lowered STEP holds pin both ramp endpoints so final optimization never widens the
 * serialized pre-step -> jump transition beyond its Float32 bound.
 */
const mixedTransitionAnchors = (
  channel: TransformChannel,
  samples: GltfAnimationSamples,
): readonly number[] =>
  isMixedStepLinearChannel(channel)
    ? gltfMixedStepTransitions(channel).flatMap(({ preTime, jumpTime }) => [
        sampleIndexAt(samples, preTime),
        sampleIndexAt(samples, jumpTime),
      ])
    : [];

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
      : decimateLinearSamples(
          channel.property,
          { ...samples, anchors: mixedTransitionAnchors(channel, samples) },
          undefined,
          context,
        );
  const times = retained.map((index) => samples.times[index]!);
  if (samples.interpolation === 'STEP') assertRetainedStepTimeOrder(channel, times, context);
  const values = retained.flatMap((index) => sampleValue(samples, index));
  return {
    ...samples,
    times,
    values: channel.property === 'rotation' ? alignQuatSequence(values) : values,
  };
};
