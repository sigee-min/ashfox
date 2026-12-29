import type { CueBoundary } from '../../../../../../library/sdk/language/motion';
import { compareText } from '@ashfox/internal-contracts';
import type { AnimationClip, ProjectDocument, TransformChannel } from '../../../../model';
import type { ExportAdaptedDocument } from '../../../adapter';
import { canonicalQuaternionFromEuler } from '../../../../model/transform';
import type { Quat } from '../../../../animation/contract';
import { alignQuatHemisphere, mulQuat } from '../../../../animation/quat';
import {
  gltfMixedStepTransitions,
  isMixedStepLinearChannel,
} from '../../../../animation/capability/gltfExport';
import {
  prepareComposedNumericTransformChannel,
  prepareComposedQuaternionChannel,
  type NumericAnimationVec3,
} from '../../../../animation/numericChannel';
import { assertValidatedExportTargetDocument } from '../../../targetValidate';
import { GltfBinaryWriter } from '../mesh/binary';
import { ProjectExportError } from '../../../contract';
import {
  alignQuatSequence,
  decimateLinearSamples,
  isRestStatic,
  type DecimationDiagnosticContext,
} from './animDecimate';
import type { GltfAnimation } from '../contract';

interface GltfAnimationSamples {
  times: readonly number[];
  values: readonly number[];
  componentCount: 3 | 4;
  interpolation: 'LINEAR' | 'STEP';
}

const sampleValue = (samples: GltfAnimationSamples, index: number): number[] =>
  samples.values.slice(index * samples.componentCount, (index + 1) * samples.componentCount);

const optimizeGltfAnimationSamples = (
  channel: TransformChannel,
  samples: GltfAnimationSamples,
  context?: DecimationDiagnosticContext,
  tolerance?: number,
): GltfAnimationSamples => {
  if (samples.times.length * samples.componentCount !== samples.values.length) {
    throw new Error('glTF animation sample arrays do not have matching sizes.');
  }
  const retained =
    samples.interpolation === 'STEP'
      ? (() => {
          const last = samples.times.length - 1;
          if (last <= 1) return samples.times.map((_, index) => index);
          const out = [0];
          for (let i = 1; i < last; i += 1) {
            if (
              !sampleValue(samples, i - 1).every(
                (v, c) => Math.fround(v) === Math.fround(sampleValue(samples, i)[c]),
              )
            )
              out.push(i);
          }
          out.push(last);
          return out;
        })()
      : decimateLinearSamples(
          channel.property,
          {
            ...samples,
            anchors: isMixedStepLinearChannel(channel)
              ? gltfMixedStepTransitions(channel).flatMap(({ preTime, jumpTime }) =>
                  [preTime, jumpTime].map((t) => {
                    const idx = samples.times.indexOf(t);
                    if (idx < 0)
                      throw new Error(
                        `Mixed STEP/LINEAR glTF transition time ${t} is missing from its samples.`,
                      );
                    return idx;
                  }),
                )
              : [],
          },
          tolerance,
          context,
        );
  const times = retained.map((index) => samples.times[index]!);
  if (samples.interpolation === 'STEP') {
    for (let i = 1; i < times.length; i += 1) {
      if (Math.fround(times[i]!) <= Math.fround(times[i - 1]!)) {
        throw new ProjectExportError('glTF STEP animation timestamp collision.', [
          {
            code: 'animation.key_order',
            severity: 'error',
            path: context?.path ?? `animations.channels.${channel.id}`,
            message: `Retained glTF STEP timestamps [${times[i - 1]!}, ${times[i]!}] are not strictly increasing in Float32.`,
            fix: 'Separate retained STEP key times so adjacent timestamps remain distinct in IEEE-754 Float32.',
            ...(context?.clipId !== undefined ? { clipIds: [context.clipId] } : {}),
            ...(context?.entityId !== undefined ? { entityIds: [context.entityId] } : {}),
          },
        ]);
      }
    }
  }
  const values = retained.flatMap((index) => sampleValue(samples, index));
  return {
    ...samples,
    times,
    values: channel.property === 'rotation' ? alignQuatSequence(values) : values,
  };
};

interface SampledChannel {
  times: number[];
  values: NumericAnimationVec3[];
  interpolation: 'LINEAR' | 'STEP';
}

interface GltfAnimationCompileOptions {
  writer: GltfBinaryWriter;
  nodeIndexById: ReadonlyMap<string, number>;
  restTranslationById: ReadonlyMap<string, [number, number, number]>;
  restRotationById: ReadonlyMap<string, [number, number, number]>;
  restScaleById: ReadonlyMap<string, [number, number, number]>;
  unitScale: number;
}

const compileVec3Values = (
  values: readonly NumericAnimationVec3[],
): { values: number[]; componentCount: 3 } => ({
  values: values.flatMap((value) => value),
  componentCount: 3,
});

const roundedTime = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

const buildDenseFrameTimes = (channel: TransformChannel, clip: AnimationClip): number[] => {
  const sourceTimes = [
    ...(channel.keys[0]!.timeSeconds > 0.000001 ? [0] : []),
    ...channel.keys.map((key) => roundedTime(key.timeSeconds)),
  ];
  if (sourceTimes[sourceTimes.length - 1]! < clip.durationSeconds - 0.000001) {
    sourceTimes.push(roundedTime(clip.durationSeconds));
  }
  const frameCount = Math.ceil(clip.durationSeconds * clip.fps);
  return [
    ...new Set([
      ...sourceTimes,
      ...Array.from({ length: frameCount + 1 }, (_, index) =>
        roundedTime(Math.min(index / clip.fps, clip.durationSeconds)),
      ),
      roundedTime(clip.durationSeconds),
    ]),
  ].sort((left, right) => left - right);
};

const buildKeyTimes = (channel: TransformChannel, clip: AnimationClip): number[] => {
  const lastKey = channel.keys[channel.keys.length - 1]!;
  return [
    ...(channel.keys[0]!.timeSeconds > 0.000001 ? [0] : []),
    ...channel.keys.map((keyframe) => keyframe.timeSeconds),
    ...(lastKey.timeSeconds < clip.durationSeconds - 0.000001 ? [clip.durationSeconds] : []),
  ];
};

const bakeCanonicalFrames = (
  channel: TransformChannel,
  clip: AnimationClip,
  sampleAt: (timeSeconds: number) => NumericAnimationVec3,
): SampledChannel => {
  const times = buildDenseFrameTimes(channel, clip);
  return {
    times,
    values: times.map(sampleAt),
    interpolation: 'LINEAR',
  };
};

const restValueForChannel = (
  channel: TransformChannel,
  options: GltfAnimationCompileOptions,
): NumericAnimationVec3 => {
  if (channel.property === 'position') {
    return options.restTranslationById.get(channel.targetNodeId) ?? [0, 0, 0];
  }
  if (channel.property === 'rotation') {
    return options.restRotationById.get(channel.targetNodeId) ?? [0, 0, 0];
  }
  return options.restScaleById.get(channel.targetNodeId) ?? [1, 1, 1];
};

/** Pre-step Float32 times of a mixed STEP/LINEAR channel, keyed by the step key index. */
const mixedPreTimes = (channel: TransformChannel): ReadonlyMap<number, number> =>
  new Map(gltfMixedStepTransitions(channel).map((t) => [t.stepKeyIndex, t.preTime]));

const sampleMixedChannel = (
  channel: TransformChannel,
  clip: AnimationClip,
  sampleAt: (timeSeconds: number) => NumericAnimationVec3,
): SampledChannel => {
  const times: number[] = [];
  const values: NumericAnimationVec3[] = [];
  const keys = channel.keys;
  const preTimes = mixedPreTimes(channel);
  if (keys[0]!.timeSeconds > 0.000001) {
    times.push(0);
    values.push(sampleAt(0));
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const val = sampleAt(key.timeSeconds);
    times.push(key.timeSeconds);
    values.push(val);
    const preTime = preTimes.get(i);
    if (preTime !== undefined) {
      times.push(preTime);
      values.push(val);
    }
  }
  const lastKey = keys[keys.length - 1]!;
  if (lastKey.timeSeconds < clip.durationSeconds - 0.000001) {
    times.push(clip.durationSeconds);
    values.push(sampleAt(clip.durationSeconds));
  }
  return { times, values, interpolation: 'LINEAR' };
};

const sampleChannel = (
  channel: TransformChannel,
  clip: AnimationClip,
  options: GltfAnimationCompileOptions,
): SampledChannel => {
  const interpolation = channel.keys[0].interpolation;
  const restValue = restValueForChannel(channel, options);
  const prepared = prepareComposedNumericTransformChannel(channel, {
    restValue,
    ...(channel.property === 'position' ? { translationScale: options.unitScale } : {}),
  });
  if (!prepared) {
    throw new Error('glTF animation compilation requires numeric keyframe values.');
  }
  const sampleAt = (timeSeconds: number): NumericAnimationVec3 => {
    const sampled = prepared(timeSeconds);
    if (!sampled) {
      throw new Error('glTF animation compilation requires numeric keyframe values.');
    }
    return sampled;
  };
  if (isMixedStepLinearChannel(channel)) {
    return sampleMixedChannel(channel, clip, sampleAt);
  }
  if (interpolation === 'catmullrom') {
    return bakeCanonicalFrames(channel, clip, sampleAt);
  }
  const times = buildKeyTimes(channel, clip);
  return {
    times,
    values: times.map(sampleAt),
    interpolation: interpolation === 'step' ? 'STEP' : 'LINEAR',
  };
};

const resolveCachedAccessor = (
  cache: Map<string, number>,
  writer: GltfBinaryWriter,
  values: readonly number[],
  componentCount: 1 | 3 | 4,
  includeBounds: boolean,
  encoding: 'float' | 'normalized-short' = 'float',
): number => {
  const key = `${encoding}:${componentCount}:${values.map(Math.fround).join(',')}`;
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  if (encoding === 'normalized-short' && componentCount !== 4) {
    throw new Error('Normalized glTF animation outputs must be VEC4.');
  }
  const accessor =
    encoding === 'normalized-short'
      ? writer.addNormalizedShortAccessor(values, 4)
      : writer.addFloatAccessor(values, componentCount, includeBounds);
  cache.set(key, accessor);
  return accessor;
};

interface AccessorCaches {
  times: Map<string, number>;
  outputs: Map<string, number>;
}

const finalizeRotationSamples = (
  times: number[],
  quats: Quat[],
  channel: TransformChannel,
  mixed: boolean,
): GltfAnimationSamples => {
  for (let i = 1; i < quats.length; i += 1) {
    quats[i] = alignQuatHemisphere(quats[i - 1]!, quats[i]!);
  }
  return {
    times,
    values: quats.flatMap((q) => [...q]),
    componentCount: 4,
    interpolation: !mixed && channel.keys[0]!.interpolation === 'step' ? 'STEP' : 'LINEAR',
  };
};

const compileBakedRotationSamples = (
  channel: TransformChannel,
  clip: AnimationClip,
  restEuler: NumericAnimationVec3,
): GltfAnimationSamples => {
  const mixed = isMixedStepLinearChannel(channel);
  const preTimes = mixed ? mixedPreTimes(channel) : new Map<number, number>();
  const restQuat = canonicalQuaternionFromEuler(restEuler);
  const firstQ = mulQuat(restQuat, channel.keys[0]!.quaternion!);
  const lastQ = mulQuat(restQuat, channel.keys[channel.keys.length - 1]!.quaternion!);
  const times: number[] = [];
  const quats: Quat[] = [];
  if (channel.keys[0]!.timeSeconds > 0.000001) {
    times.push(0);
    quats.push(firstQ);
  }
  for (let i = 0; i < channel.keys.length; i += 1) {
    const key = channel.keys[i]!;
    const q = mulQuat(restQuat, key.quaternion!);
    times.push(key.timeSeconds);
    quats.push(q);
    const preTime = preTimes.get(i);
    if (preTime !== undefined) {
      times.push(preTime);
      quats.push(q);
    }
  }
  if (channel.keys[channel.keys.length - 1]!.timeSeconds < clip.durationSeconds - 0.000001) {
    times.push(clip.durationSeconds);
    quats.push(lastQ);
  }
  return finalizeRotationSamples(times, quats, channel, mixed);
};

const buildRotationTimes = (channel: TransformChannel, clip: AnimationClip): number[] => {
  const interpolation = channel.keys[0]!.interpolation;
  return interpolation === 'catmullrom' || interpolation === 'linear'
    ? buildDenseFrameTimes(channel, clip)
    : buildKeyTimes(channel, clip);
};

const buildMixedNativeRotationTimes = (
  channel: TransformChannel,
  clip: AnimationClip,
): number[] => {
  const keys = channel.keys;
  const preTimes = mixedPreTimes(channel);
  const times: number[] = [];
  if (keys[0]!.timeSeconds > 0.000001) times.push(0);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    times.push(key.timeSeconds);
    if (i >= keys.length - 1) continue;
    const nextTime = keys[i + 1]!.timeSeconds;
    const preTime = preTimes.get(i);
    if (preTime !== undefined) {
      times.push(preTime);
      continue;
    }
    const firstFrame = Math.floor(key.timeSeconds * clip.fps) + 1;
    const lastFrame = Math.ceil(nextTime * clip.fps) - 1;
    for (let f = firstFrame; f <= lastFrame; f += 1) {
      const t = roundedTime(Math.min(f / clip.fps, clip.durationSeconds));
      if (t > key.timeSeconds + 0.000001 && t < nextTime - 0.000001) times.push(t);
    }
  }
  if (keys[keys.length - 1]!.timeSeconds < clip.durationSeconds - 0.000001) {
    times.push(clip.durationSeconds);
  }
  return times;
};

const compileNativeRotationSamples = (
  channel: TransformChannel,
  clip: AnimationClip,
  restEuler: NumericAnimationVec3,
): GltfAnimationSamples => {
  const mixed = isMixedStepLinearChannel(channel);
  const times = mixed
    ? buildMixedNativeRotationTimes(channel, clip)
    : buildRotationTimes(channel, clip);
  const sampleQuat = prepareComposedQuaternionChannel(channel, restEuler);
  if (!sampleQuat) {
    throw new Error('glTF animation compilation requires numeric rotation keyframes.');
  }
  const quats = times.map((t) => {
    const q = sampleQuat(t);
    if (!q) throw new Error('glTF animation compilation requires numeric rotation keyframes.');
    return q;
  });
  return finalizeRotationSamples(times, quats, channel, mixed);
};

interface ClipContext {
  readonly nodes: ProjectDocument['scene']['nodes'];
  readonly options: GltfAnimationCompileOptions;
  readonly caches: AccessorCaches;
  /** Scale the emitted glTF node carries at rest (the scene emits `transform.scale`). */
  readonly nodeScaleById: ReadonlyMap<string, readonly number[]>;
}

interface PreparedChannel {
  readonly channel: TransformChannel;
  readonly node: number;
  readonly samples: GltfAnimationSamples;
}

const channelSamples = (
  channel: TransformChannel,
  clip: AnimationClip,
  options: GltfAnimationCompileOptions,
): GltfAnimationSamples => {
  const hasNativeQuats =
    channel.property === 'rotation' && channel.keys.every((k) => k.quaternion !== undefined);
  if (hasNativeQuats) {
    return compileBakedRotationSamples(channel, clip, restValueForChannel(channel, options));
  }
  if (channel.property === 'rotation') {
    return compileNativeRotationSamples(channel, clip, restValueForChannel(channel, options));
  }
  const sampled = sampleChannel(channel, clip, options);
  const compiled = compileVec3Values(sampled.values);
  return {
    times: sampled.times,
    values: compiled.values,
    componentCount: compiled.componentCount,
    interpolation: sampled.interpolation,
  };
};

const prepareChannel = (
  channel: TransformChannel,
  clip: AnimationClip,
  options: GltfAnimationCompileOptions,
): PreparedChannel | null => {
  if (channel.keys.length === 0) return null;
  const node = options.nodeIndexById.get(channel.targetNodeId);
  if (node === undefined) {
    throw new Error(
      `Validated glTF animation target "${channel.targetNodeId}" is missing from the emitted scene.`,
    );
  }
  return { channel, node, samples: channelSamples(channel, clip, options) };
};

/** Rest value the emitted glTF node already holds, in the channel's output space. */
const emittedRestValue = (
  channel: TransformChannel,
  context: ClipContext,
): readonly number[] | undefined => {
  if (channel.property === 'rotation') {
    return canonicalQuaternionFromEuler(restValueForChannel(channel, context.options));
  }
  if (channel.property === 'position') return restValueForChannel(channel, context.options);
  return context.nodeScaleById.get(channel.targetNodeId);
};

const isPrunableChannel = (prepared: PreparedChannel, context: ClipContext): boolean => {
  // An explicit choice of the initial tile still owns the slot.
  const node = context.nodes[prepared.channel.targetNodeId];
  if (node?.kind === 'locator' && node.patch) return false;
  const rest = emittedRestValue(prepared.channel, context);
  return rest !== undefined && isRestStatic(prepared.channel.property, prepared.samples, rest);
};

const appendGltfAnimationChannel = (
  animation: GltfAnimation,
  clipId: string,
  prepared: PreparedChannel,
  context: ClipContext,
  planted: boolean,
): void => {
  const { channel, node } = prepared;
  const { writer } = context.options;
  const optimized = optimizeGltfAnimationSamples(
    channel,
    prepared.samples,
    {
      path: `animations.${clipId}.channels.${channel.id}`,
      clipId,
      entityId: channel.targetNodeId,
    },
    planted ? 1e-7 : undefined,
  );
  const input = resolveCachedAccessor(context.caches.times, writer, optimized.times, 1, true);
  const output = resolveCachedAccessor(
    context.caches.outputs,
    writer,
    optimized.values,
    optimized.componentCount,
    false,
    channel.property === 'rotation' && !planted ? 'normalized-short' : 'float',
  );
  const sampler = animation.samplers.length;
  animation.samplers.push({
    input,
    output,
    interpolation: optimized.interpolation,
  });
  animation.channels.push({
    sampler,
    target: {
      node,
      path: channel.property === 'position' ? 'translation' : channel.property,
    },
  });
};

/**
 * Channels that hold the node's rest value for the whole clip are dropped. When every
 * channel of a clip is static, the first one is still emitted so the clip, its cues and
 * its playback span stay present for consumers.
 */
const emittedChannels = (
  prepared: readonly PreparedChannel[],
  context: ClipContext,
): readonly PreparedChannel[] => {
  const animated = prepared.filter((entry) => !isPrunableChannel(entry, context));
  return animated.length > 0 ? animated : prepared.slice(0, 1);
};

const CUE_EDGE_PRIORITY = { close: 0, open: 1, point: 2 } as const;

/** Expand only after retiming. Stable sorting preserves source order even for tied closes. */
const compileTimeline = ({ durationSeconds, cues }: AnimationClip): CueBoundary[] => {
  const boundaries: CueBoundary[] = [];
  for (const { time, endTime, ...event } of cues ?? []) {
    boundaries.push({
      ...event,
      phase: time / durationSeconds,
      edge: endTime === undefined ? 'point' : 'open',
    });
    if (endTime !== undefined)
      boundaries.push({ ...event, phase: endTime / durationSeconds, edge: 'close' });
  }
  return boundaries.sort(
    (a, b) => a.phase - b.phase || CUE_EDGE_PRIORITY[a.edge] - CUE_EDGE_PRIORITY[b.edge],
  );
};

const compileGltfClip = (clip: AnimationClip, context: ClipContext): GltfAnimation | null => {
  const animation: GltfAnimation = {
    name: clip.id,
    samplers: [],
    channels: [],
    extras: {
      ashfoxActions: clip.actions ?? [],
      ashfoxLabel: clip.name,
      ashfoxLoop: clip.loop,
      ...(clip.purpose && { ashfoxPurpose: clip.purpose }),
      ashfoxDurationSeconds: clip.durationSeconds,
      ashfoxFps: clip.fps,
      ...(clip.travel && { ashfoxTravel: clip.travel }),
      ...(clip.cues && clip.cues.length > 0 ? { ashfoxCues: compileTimeline(clip) } : {}),
    },
  };
  const orderedChannels = Object.values(clip.channels).sort((left, right) =>
    compareText(left.id, right.id),
  );
  const prepared = orderedChannels.flatMap((channel) => {
    const entry = prepareChannel(channel, clip, context.options);
    return entry === null ? [] : [entry];
  });
  // A second, independent simplification of each ancestor can move a sole.
  // Keep planted rotations at Float32 precision through playback.
  const planted = new Set<string>();
  for (const joint of Object.keys(clip.travel?.contacts ?? {})) {
    let id: string | null = joint;
    while (id && !planted.has(id)) {
      planted.add(id);
      id = context.nodes[id]?.parentId ?? null;
    }
  }
  for (const entry of emittedChannels(prepared, context)) {
    appendGltfAnimationChannel(
      animation,
      clip.id,
      entry,
      context,
      planted.has(entry.channel.targetNodeId),
    );
  }
  return animation.channels.length > 0 ? animation : null;
};

const emittedNodeScales = (document: ProjectDocument): ReadonlyMap<string, readonly number[]> =>
  new Map(Object.values(document.scene.nodes).map((node) => [node.id, [...node.transform.scale]]));

export const compileGltfAnimations = (
  document: ProjectDocument,
  options: GltfAnimationCompileOptions,
): GltfAnimation[] => {
  assertValidatedExportTargetDocument(document as ExportAdaptedDocument, ['glb']);
  const context: ClipContext = {
    nodes: document.scene.nodes,
    options,
    caches: { times: new Map(), outputs: new Map() },
    nodeScaleById: emittedNodeScales(document),
  };
  const animations: GltfAnimation[] = [];
  const orderedClips = Object.values(document.animations).sort((left, right) =>
    compareText(left.id, right.id),
  );
  for (const clip of orderedClips) {
    const compiled = compileGltfClip(clip, context);
    if (compiled !== null) animations.push(compiled);
  }
  return animations;
};
