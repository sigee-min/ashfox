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
const numericKeys = (channel: TransformChannel): readonly NumericKey[] | null => {
  const keys: NumericKey[] = [];
  for (const key of [...channel.keys].sort((left, right) => left.timeSeconds - right.timeSeconds)) {
    const value = numericVector(key.value);
    if (!value) return null;
    keys.push({
      timeSeconds: key.timeSeconds,
      value,
      interpolation: key.interpolation,
    });
  }
  return keys;
};

const findSegmentIndex = (keys: readonly NumericKey[], timeSeconds: number): number => {
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (keys[i + 1]!.timeSeconds > timeSeconds) return i;
  }
  return keys.length - 2;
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

export const sampleNumericTransformChannel = (
  channel: TransformChannel,
  timeSeconds: number,
): NumericAnimationVec3 | null => {
  if (!Number.isFinite(timeSeconds)) return null;
  const keys = numericKeys(channel);
  if (!keys || keys.length === 0) return null;
  return sampleVec3Keys(keys, timeSeconds);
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

export const sampleComposedNumericTransformChannel = (
  channel: TransformChannel,
  timeSeconds: number,
  options: NumericTransformCompositionOptions,
): NumericAnimationVec3 | null => {
  if (options.restValue.some((component) => !Number.isFinite(component))) {
    return null;
  }
  if (channel.property === 'rotation') {
    const composed = sampleComposedQuaternionChannel(channel, timeSeconds, options.restValue);
    return composed ? quaternionToEulerXyzDegrees(composed) : null;
  }
  const sampled = sampleNumericTransformChannel(channel, timeSeconds);
  if (!sampled) return null;

  if (channel.property === 'position') {
    const translationScale = options.translationScale ?? 1;
    if (!Number.isFinite(translationScale)) return null;
    return [
      options.restValue[0] + sampled[0] * translationScale,
      options.restValue[1] + sampled[1] * translationScale,
      options.restValue[2] + sampled[2] * translationScale,
    ];
  }
  return [
    options.restValue[0] * sampled[0],
    options.restValue[1] * sampled[1],
    options.restValue[2] * sampled[2],
  ];
};

const toQuatCurve = (interp: TransformChannel['keys'][number]['interpolation']): CurveSpec => {
  if (interp === 'step') return { kind: 'step' };
  if (interp === 'catmullrom') return { kind: 'smooth' };
  return { kind: 'linear' };
};

const buildRotationQuatKeys = (keys: TransformChannel['keys']): readonly QuatKey[] | null => {
  const out: QuatKey[] = [];
  for (const key of keys) {
    let q: Quat | null = key.quaternion ? normalizeQuat(key.quaternion) : null;
    if (!q) {
      const euler = numericVector(key.value);
      if (!euler) return null;
      q = quatFromEulerXyzDeg(euler);
    }
    out.push({ time: key.timeSeconds, quat: q, curve: toQuatCurve(key.interpolation) });
  }
  return out;
};

type RotationKeys = TransformChannel['keys'] | BakedChannel['keys'];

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
const isImmutableRotationKeys = (keys: RotationKeys): boolean =>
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
const rotationCurves = new WeakMap<TransformChannel['keys'], QuatSampler | null>();
const bakedRotationCurves = new WeakMap<BakedChannel['keys'], QuatSampler | null>();

const rotationCurve = <Keys extends RotationKeys>(
  keys: Keys,
  cache: WeakMap<Keys, QuatSampler | null>,
  build: (keys: Keys) => readonly QuatKey[] | null,
): QuatSampler | null => {
  const cached = cache.get(keys);
  if (cached !== undefined) return cached;
  const immutable = isImmutableRotationKeys(keys);
  const rotationKeys = build(keys);
  const prepared = rotationKeys?.length ? prepareQuatCurve(rotationKeys) : null;
  if (immutable) cache.set(keys, prepared);
  return prepared;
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
  const sample = rotationCurve(channel.keys, rotationCurves, buildRotationQuatKeys);
  return sample ? mulQuat(quatFromEulerXyzDeg(restEulerDeg), sample(timeSeconds)) : null;
};

const bakedVec3Keys = (channel: BakedChannel): readonly NumericKey[] =>
  [...channel.keys]
    .sort((left, right) => left.time - right.time)
    .map((key) => ({
      timeSeconds: key.time,
      value: key.value as NumericAnimationVec3,
      interpolation: key.interpolation,
    }));

const bakedQuatKeys = (keys: BakedChannel['keys']): readonly QuatKey[] =>
  keys.map((key) => ({
    time: key.time,
    quat: normalizeQuat(key.value as Quat),
    curve: toQuatCurve(key.interpolation),
  }));

/** Sample an absolute baked vec3 channel using the canonical segment evaluator. */
export const sampleBakedVec3Channel = (
  channel: BakedChannel | undefined,
  timeSeconds: number,
  fallback: NumericAnimationVec3,
): NumericAnimationVec3 => {
  if (!channel || channel.keys.length === 0 || !Number.isFinite(timeSeconds)) return fallback;
  return sampleVec3Keys(bakedVec3Keys(channel), timeSeconds) ?? fallback;
};

/** Sample an absolute baked quaternion channel using the canonical quaternion evaluator. */
export const sampleBakedQuatChannel = (
  channel: BakedChannel | undefined,
  timeSeconds: number,
  fallback: Quat = IDENTITY_QUAT,
): Quat => {
  if (!channel || channel.keys.length === 0 || !Number.isFinite(timeSeconds)) return fallback;
  const sample = rotationCurve(channel.keys, bakedRotationCurves, bakedQuatKeys);
  return sample ? sample(timeSeconds) : fallback;
};
