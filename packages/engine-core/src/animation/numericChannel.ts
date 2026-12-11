import type { AnimationScalar, AnimationVec3, TransformChannel } from '../model';
import type { BakedChannel, CurveSpec, Quat } from './contract';
import {
  IDENTITY_QUAT,
  mulQuat,
  normalizeQuat,
  quatFromEulerXyzDeg,
  prepareQuatCurve,
  type QuatKey,
  type QuatSampler,
} from './quat';

export type NumericAnimationVec3 = readonly [number, number, number];

interface NumericTransformCompositionOptions {
  restValue: NumericAnimationVec3;
  translationScale?: number;
}

type NumericVec3Sampler = (timeSeconds: number) => NumericAnimationVec3 | null;
type ComposedQuatSampler = (timeSeconds: number) => Quat | null;

const numericScalar = (value: AnimationScalar): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const numericVector = (value: AnimationVec3): NumericAnimationVec3 | null => {
  const x = numericScalar(value[0]);
  const y = numericScalar(value[1]);
  const z = numericScalar(value[2]);
  return x === null || y === null || z === null ? null : [x, y, z];
};

const interpolateLinear = (
  start: NumericAnimationVec3,
  end: NumericAnimationVec3,
  progress: number,
): NumericAnimationVec3 => [
  start[0] + (end[0] - start[0]) * progress,
  start[1] + (end[1] - start[1]) * progress,
  start[2] + (end[2] - start[2]) * progress,
];

const catmullRomScalar = (
  previous: number,
  start: number,
  end: number,
  next: number,
  progress: number,
): number => {
  const squared = progress * progress;
  const cubed = squared * progress;
  return (
    0.5 *
    (2 * start +
      (-previous + end) * progress +
      (2 * previous - 5 * start + 4 * end - next) * squared +
      (-previous + 3 * start - 3 * end + next) * cubed)
  );
};

const interpolateCatmullRom = (
  previous: NumericAnimationVec3,
  start: NumericAnimationVec3,
  end: NumericAnimationVec3,
  next: NumericAnimationVec3,
  progress: number,
): NumericAnimationVec3 => [
  catmullRomScalar(previous[0], start[0], end[0], next[0], progress),
  catmullRomScalar(previous[1], start[1], end[1], next[1], progress),
  catmullRomScalar(previous[2], start[2], end[2], next[2], progress),
];

interface NumericKey {
  timeSeconds: number;
  value: NumericAnimationVec3;
  interpolation: TransformChannel['keys'][number]['interpolation'];
}

/**
 * Lowered keys are sampled as authored: before the first key every target
 * holds the first key's value (the bake, Minecraft and glTF agree), so no
 * implicit rest key is inserted at t=0.
 */
const buildNumericKeys = (keys: TransformChannel['keys']): readonly NumericKey[] | null => {
  const out: NumericKey[] = [];
  for (const key of keys) {
    const value = numericVector(key.value);
    if (!value) return null;
    out.push({
      timeSeconds: key.timeSeconds,
      value: Object.freeze(value),
      interpolation: key.interpolation,
    });
  }
  out.sort((left, right) => left.timeSeconds - right.timeSeconds);
  return out;
};

const findSegmentIndex = (keys: readonly NumericKey[], timeSeconds: number): number => {
  let lo = 0;
  let hi = keys.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid + 1]!.timeSeconds > timeSeconds) hi = mid;
    else lo = mid + 1;
  }
  return lo;
};

const sampleVec3Keys = (
  keys: readonly NumericKey[],
  timeSeconds: number,
): NumericAnimationVec3 | null => {
  if (keys.length === 0) return null;
  if (keys.length === 1 || timeSeconds <= keys[0]!.timeSeconds) {
    return keys[0]!.value;
  }
  const last = keys.length - 1;
  if (timeSeconds >= keys[last]!.timeSeconds) {
    return keys[last]!.value;
  }

  const startIndex = findSegmentIndex(keys, timeSeconds);
  const endIndex = startIndex + 1;
  const start = keys[startIndex]!;
  const end = keys[endIndex]!;
  const duration = end.timeSeconds - start.timeSeconds;
  if (start.interpolation === 'step') return start.value;

  const progress = Math.min(1, Math.max(0, (timeSeconds - start.timeSeconds) / duration));
  if (start.interpolation === 'catmullrom') {
    return interpolateCatmullRom(
      keys[Math.max(0, startIndex - 1)]!.value,
      start.value,
      end.value,
      keys[Math.min(last, endIndex + 1)]!.value,
      progress,
    );
  }
  return interpolateLinear(start.value, end.value, progress);
};

const toQuatCurve = (interp: TransformChannel['keys'][number]['interpolation']): CurveSpec => {
  if (interp === 'step') return { kind: 'step' };
  if (interp === 'catmullrom') return { kind: 'smooth' };
  return { kind: 'linear' };
};

const buildRotationQuatKeys = (keys: TransformChannel['keys']): readonly QuatKey[] | null => {
  const out: QuatKey[] = [];
  for (const key of keys) {
    const quaternion = key.quaternion;
    let q: Quat | null = quaternion ? normalizeQuat(quaternion) : null;
    if (!q) {
      const euler = numericVector(key.value);
      if (!euler) return null;
      q = quatFromEulerXyzDeg(euler);
    }
    out.push({ time: key.timeSeconds, quat: q, curve: toQuatCurve(key.interpolation) });
  }
  return out;
};

const buildBakedVec3Keys = (keys: BakedChannel['keys']): readonly NumericKey[] => {
  const out: NumericKey[] = keys.map((key) => {
    const val = key.value as NumericAnimationVec3;
    return {
      timeSeconds: key.time,
      value: Object.freeze([val[0], val[1], val[2]] as const),
      interpolation: key.interpolation,
    };
  });
  out.sort((left, right) => left.timeSeconds - right.timeSeconds);
  return out;
};

const buildBakedQuatKeys = (keys: BakedChannel['keys']): readonly QuatKey[] =>
  keys.map((key) => ({
    time: key.time,
    quat: normalizeQuat(key.value as Quat),
    curve: toQuatCurve(key.interpolation),
  }));

type ChannelKeys = TransformChannel['keys'] | BakedChannel['keys'];

const isFrozenDataRecord = (value: object, prototype: object): boolean =>
  Object.isFrozen(value) &&
  Object.getPrototypeOf(value) === prototype &&
  Reflect.ownKeys(value).every((name) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    return descriptor !== undefined && Object.hasOwn(descriptor, 'value');
  });

// Readonly arrays in the public contract can still alias mutable keyframes or
// tuples. Frozen accessors can also change their results, so only cache frozen
// data records (including the numeric inputs used to prepare the curve).
const isImmutableChannelKeys = (keys: ChannelKeys): boolean =>
  isFrozenDataRecord(keys, Array.prototype) &&
  keys.every(
    (key) =>
      isFrozenDataRecord(key, Object.prototype) &&
      isFrozenDataRecord(key.value, Array.prototype) &&
      (!('quaternion' in key) ||
        key.quaternion === undefined ||
        isFrozenDataRecord(key.quaternion, Array.prototype)),
  );

// Weak keys do not retain otherwise discarded immutable compiled products.
const numericVec3Curves = new WeakMap<TransformChannel['keys'], NumericVec3Sampler | null>();
const bakedVec3Curves = new WeakMap<BakedChannel['keys'], NumericVec3Sampler | null>();
const rotationCurves = new WeakMap<TransformChannel['keys'], QuatSampler | null>();
const bakedRotationCurves = new WeakMap<BakedChannel['keys'], QuatSampler | null>();

const cachedSampler = <Keys extends ChannelKeys, Sampler>(
  keys: Keys,
  cache: WeakMap<Keys, Sampler | null>,
  prepare: (keys: Keys) => Sampler | null,
): Sampler | null => {
  const cached = cache.get(keys);
  if (cached !== undefined) return cached;
  const immutable = isImmutableChannelKeys(keys);
  const prepared = prepare(keys);
  if (immutable) cache.set(keys, prepared);
  return prepared;
};

const prepareTransformVec3Keys = (keys: TransformChannel['keys']): NumericVec3Sampler | null => {
  const prepared = buildNumericKeys(keys);
  if (!prepared || prepared.length === 0) return null;
  return (timeSeconds) =>
    Number.isFinite(timeSeconds) ? sampleVec3Keys(prepared, timeSeconds) : null;
};

const prepareBakedVec3Keys = (keys: BakedChannel['keys']): NumericVec3Sampler | null => {
  if (keys.length === 0) return null;
  const prepared = buildBakedVec3Keys(keys);
  return (timeSeconds) =>
    Number.isFinite(timeSeconds) ? sampleVec3Keys(prepared, timeSeconds) : null;
};

const prepareTransformQuatKeys = (keys: TransformChannel['keys']): QuatSampler | null => {
  const rotationKeys = buildRotationQuatKeys(keys);
  return rotationKeys?.length ? prepareQuatCurve(rotationKeys) : null;
};

const prepareBakedQuatKeys = (keys: BakedChannel['keys']): QuatSampler | null => {
  if (keys.length === 0) return null;
  const sample = prepareQuatCurve(buildBakedQuatKeys(keys));
  return (time, antiphase) => Object.freeze(sample(time, antiphase));
};

export const sampleNumericTransformChannel = (
  channel: TransformChannel,
  timeSeconds: number,
): NumericAnimationVec3 | null => {
  if (!Number.isFinite(timeSeconds)) return null;
  const sample = cachedSampler(channel.keys, numericVec3Curves, prepareTransformVec3Keys);
  return sample ? sample(timeSeconds) : null;
};

export const quaternionToEulerXyzDegrees = (quaternion: Quat): NumericAnimationVec3 => {
  const [x, y, z, w] = quaternion;
  const m11 = 1 - 2 * (y * y + z * z);
  const m12 = 2 * (x * y - z * w);
  const m13 = 2 * (x * z + y * w);
  const m22 = 1 - 2 * (x * x + z * z);
  const m23 = 2 * (y * z - x * w);
  const m32 = 2 * (y * z + x * w);
  const m33 = 1 - 2 * (x * x + y * y);
  const rotationY = Math.asin(Math.max(-1, Math.min(1, m13)));
  const singular = Math.abs(m13) >= 0.9999999;
  const rotationX = singular ? Math.atan2(m32, m22) : Math.atan2(-m23, m33);
  const rotationZ = singular ? 0 : Math.atan2(-m12, m11);
  const degrees = 180 / Math.PI;
  return [rotationX * degrees, rotationY * degrees, rotationZ * degrees];
};

const composePositionSampler =
  (
    sampleVec3: NumericVec3Sampler,
    rest: NumericAnimationVec3,
    translationScale: number,
  ): NumericVec3Sampler =>
  (timeSeconds) => {
    const sampled = sampleVec3(timeSeconds);
    return sampled
      ? [
          rest[0] + sampled[0] * translationScale,
          rest[1] + sampled[1] * translationScale,
          rest[2] + sampled[2] * translationScale,
        ]
      : null;
  };

const composeScaleSampler =
  (sampleVec3: NumericVec3Sampler, rest: NumericAnimationVec3): NumericVec3Sampler =>
  (timeSeconds) => {
    const sampled = sampleVec3(timeSeconds);
    return sampled ? [rest[0] * sampled[0], rest[1] * sampled[1], rest[2] * sampled[2]] : null;
  };

/** Prepare a composed numeric transform channel sampler once across all query timestamps. */
export const prepareComposedNumericTransformChannel = (
  channel: TransformChannel,
  options: NumericTransformCompositionOptions,
): NumericVec3Sampler | null => {
  if (options.restValue.some((component) => !Number.isFinite(component))) {
    return null;
  }
  const rest: NumericAnimationVec3 = [
    options.restValue[0],
    options.restValue[1],
    options.restValue[2],
  ];
  if (channel.property === 'rotation') {
    const sampleQuat = prepareComposedQuaternionChannel(channel, rest);
    return sampleQuat
      ? (timeSeconds) => {
          const composed = sampleQuat(timeSeconds);
          return composed ? quaternionToEulerXyzDegrees(composed) : null;
        }
      : null;
  }
  const sampleVec3 = cachedSampler(channel.keys, numericVec3Curves, prepareTransformVec3Keys);
  if (!sampleVec3) return null;
  if (channel.property === 'position') {
    const translationScale = options.translationScale ?? 1;
    return Number.isFinite(translationScale)
      ? composePositionSampler(sampleVec3, rest, translationScale)
      : null;
  }
  return composeScaleSampler(sampleVec3, rest);
};

export const sampleComposedNumericTransformChannel = (
  channel: TransformChannel,
  timeSeconds: number,
  options: NumericTransformCompositionOptions,
): NumericAnimationVec3 | null => {
  if (!Number.isFinite(timeSeconds)) return null;
  return prepareComposedNumericTransformChannel(channel, options)?.(timeSeconds) ?? null;
};

/**
 * Prepares a unit-quaternion sampler for a rotation `TransformChannel` composed onto
 * `restEulerDeg` once, avoiding per-query key sorting, tangent setup, and Euler conversion.
 */
export const prepareComposedQuaternionChannel = (
  channel: TransformChannel,
  restEulerDeg: NumericAnimationVec3 = [0, 0, 0],
): ComposedQuatSampler | null => {
  if (channel.property !== 'rotation') return null;
  if (restEulerDeg.some((c) => !Number.isFinite(c))) return null;
  const sample = cachedSampler(channel.keys, rotationCurves, prepareTransformQuatKeys);
  if (!sample) return null;
  const restQuat = quatFromEulerXyzDeg(restEulerDeg);
  return (timeSeconds) =>
    Number.isFinite(timeSeconds) ? mulQuat(restQuat, sample(timeSeconds)) : null;
};

/**
 * Samples a rotation `TransformChannel` natively in unit-quaternion space (SLERP / Hermite)
 * and composes onto `restEulerDeg` without Euler round-trip gimbal singularities.
 */
export const sampleComposedQuaternionChannel = (
  channel: TransformChannel,
  timeSeconds: number,
  restEulerDeg: NumericAnimationVec3 = [0, 0, 0],
): Quat | null => {
  if (channel.property !== 'rotation' || !Number.isFinite(timeSeconds)) return null;
  if (restEulerDeg.some((c) => !Number.isFinite(c))) return null;
  const sample = cachedSampler(channel.keys, rotationCurves, prepareTransformQuatKeys);
  return sample ? mulQuat(quatFromEulerXyzDeg(restEulerDeg), sample(timeSeconds)) : null;
};

/** Sample an absolute baked vec3 channel using the canonical prepared segment evaluator. */
export const sampleBakedVec3Channel = (
  channel: BakedChannel | undefined,
  timeSeconds: number,
  fallback: NumericAnimationVec3,
): NumericAnimationVec3 => {
  if (!channel || channel.keys.length === 0 || !Number.isFinite(timeSeconds)) return fallback;
  const sample = bakedVec3Sampler(channel);
  return (sample ? sample(timeSeconds) : null) ?? fallback;
};

/** Prepare an absolute baked quaternion channel sampler once for repeated timestamp queries. */
export const prepareBakedQuatChannel = (
  channel: BakedChannel | undefined,
  fallback: Quat = IDENTITY_QUAT,
): ((timeSeconds: number) => Quat) => {
  if (!channel || channel.keys.length === 0) return () => fallback;
  const sample = bakedQuatSampler(channel);
  if (!sample) return () => fallback;
  return (timeSeconds) => (Number.isFinite(timeSeconds) ? sample(timeSeconds) : fallback);
};

/** Sample an absolute baked quaternion channel using the canonical quaternion evaluator. */
export const sampleBakedQuatChannel = (
  channel: BakedChannel | undefined,
  timeSeconds: number,
  fallback: Quat = IDENTITY_QUAT,
): Quat => {
  if (!channel || channel.keys.length === 0 || !Number.isFinite(timeSeconds)) return fallback;
  const sample = bakedQuatSampler(channel);
  return sample ? sample(timeSeconds) : fallback;
};

const bakedVec3Sampler = (channel: BakedChannel): NumericVec3Sampler | null =>
  cachedSampler(channel.keys, bakedVec3Curves, prepareBakedVec3Keys);

const bakedQuatSampler = (channel: BakedChannel): QuatSampler | null =>
  cachedSampler(channel.keys, bakedRotationCurves, prepareBakedQuatKeys);

/** Evaluation-local baked curve snapshots, including mutable input channels. */
export interface PreparedBakedChannels {
  readonly sampleQuat: (channel: BakedChannel | undefined, time: number, fallback?: Quat) => Quat;
  readonly sampleVec3: (
    channel: BakedChannel | undefined,
    time: number,
    fallback: NumericAnimationVec3,
  ) => NumericAnimationVec3;
}

export const prepareBakedChannels = (channels: readonly BakedChannel[]): PreparedBakedChannels => {
  const rotations = new Map<BakedChannel, QuatSampler | null>();
  const vectors = new Map<BakedChannel, NumericVec3Sampler | null>();
  for (const channel of channels) {
    if (channel.property === 'rotation') {
      if (!rotations.has(channel)) rotations.set(channel, bakedQuatSampler(channel));
    } else if (!vectors.has(channel)) {
      vectors.set(channel, bakedVec3Sampler(channel));
    }
  }
  return {
    sampleQuat: (channel, time, fallback = IDENTITY_QUAT) =>
      channel && Number.isFinite(time) ? (rotations.get(channel)?.(time) ?? fallback) : fallback,
    sampleVec3: (channel, time, fallback) =>
      channel ? (vectors.get(channel)?.(time) ?? fallback) : fallback,
  };
};
