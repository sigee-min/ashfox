import type { AnimationVec3, TransformChannel } from '../model';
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

const numericVector = (value: AnimationVec3): NumericAnimationVec3 | null => {
  const [x, y, z] = value;
  return typeof x === 'number' &&
    typeof y === 'number' &&
    typeof z === 'number' &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z)
    ? [x, y, z]
    : null;
};

interface NumericKey {
  timeSeconds: number;
  value: NumericAnimationVec3;
  interpolation: TransformChannel['keys'][number]['interpolation'];
}

const sampleVec3Keys = (
  keys: readonly NumericKey[],
  timeSeconds: number,
): NumericAnimationVec3 | null => {
  if (keys.length === 0) return null;
  if (keys.length === 1 || timeSeconds <= keys[0]!.timeSeconds) return keys[0]!.value;
  const last = keys.length - 1;
  if (timeSeconds >= keys[last]!.timeSeconds) return keys[last]!.value;
  let lo = 0;
  let hi = last - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid + 1]!.timeSeconds > timeSeconds) hi = mid;
    else lo = mid + 1;
  }
  const start = keys[lo]!;
  const end = keys[lo + 1]!;
  if (start.interpolation === 'step') return start.value;
  const u = Math.min(
    1,
    Math.max(0, (timeSeconds - start.timeSeconds) / (end.timeSeconds - start.timeSeconds)),
  );
  const s = start.value;
  const e = end.value;
  if (start.interpolation !== 'catmullrom') {
    return [s[0] + (e[0] - s[0]) * u, s[1] + (e[1] - s[1]) * u, s[2] + (e[2] - s[2]) * u];
  }
  const p = keys[Math.max(0, lo - 1)]!.value;
  const n = keys[Math.min(last, lo + 2)]!.value;
  const u2 = u * u;
  const u3 = u2 * u;
  const cr = (a: number, b: number, c: number, d: number) =>
    0.5 * (2 * b + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u2 + (-a + 3 * b - 3 * c + d) * u3);
  return [cr(p[0], s[0], e[0], n[0]), cr(p[1], s[1], e[1], n[1]), cr(p[2], s[2], e[2], n[2])];
};

const toQuatCurve = (interp: TransformChannel['keys'][number]['interpolation']): CurveSpec =>
  interp === 'step'
    ? { kind: 'step' }
    : interp === 'catmullrom'
      ? { kind: 'smooth' }
      : { kind: 'linear' };

type ChannelKeys = TransformChannel['keys'] | BakedChannel['keys'];

const isFrozenDataRecord = (value: object, prototype: object): boolean =>
  Object.isFrozen(value) &&
  Object.getPrototypeOf(value) === prototype &&
  Reflect.ownKeys(value).every((name) => {
    const d = Object.getOwnPropertyDescriptor(value, name);
    return d !== undefined && Object.hasOwn(d, 'value');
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
  if (keys.length === 0) return null;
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
  out.sort((a, b) => a.timeSeconds - b.timeSeconds);
  return (t) => (Number.isFinite(t) ? sampleVec3Keys(out, t) : null);
};

const prepareBakedVec3Keys = (keys: BakedChannel['keys']): NumericVec3Sampler | null => {
  if (keys.length === 0) return null;
  const out: NumericKey[] = keys
    .map((k) => {
      const v = k.value as NumericAnimationVec3;
      return {
        timeSeconds: k.time,
        value: Object.freeze([v[0], v[1], v[2]] as const),
        interpolation: k.interpolation,
      };
    })
    .sort((a, b) => a.timeSeconds - b.timeSeconds);
  return (t) => (Number.isFinite(t) ? sampleVec3Keys(out, t) : null);
};

const prepareTransformQuatKeys = (keys: TransformChannel['keys']): QuatSampler | null => {
  if (keys.length === 0) return null;
  const out: QuatKey[] = [];
  for (const key of keys) {
    let q = key.quaternion ? normalizeQuat(key.quaternion) : null;
    if (!q) {
      const euler = numericVector(key.value);
      if (!euler) return null;
      q = quatFromEulerXyzDeg(euler);
    }
    out.push({ time: key.timeSeconds, quat: q, curve: toQuatCurve(key.interpolation) });
  }
  return prepareQuatCurve(out);
};

const prepareBakedQuatKeys = (keys: BakedChannel['keys']): QuatSampler | null => {
  if (keys.length === 0) return null;
  const sample = prepareQuatCurve(
    keys.map((k) => ({
      time: k.time,
      quat: normalizeQuat(k.value as Quat),
      curve: toQuatCurve(k.interpolation),
    })),
  );
  return (time, antiphase) => Object.freeze(sample(time, antiphase));
};

export const sampleNumericTransformChannel = (
  channel: TransformChannel,
  timeSeconds: number,
): NumericAnimationVec3 | null =>
  Number.isFinite(timeSeconds)
    ? (cachedSampler(channel.keys, numericVec3Curves, prepareTransformVec3Keys)?.(timeSeconds) ??
      null)
    : null;

export const quaternionToEulerXyzDegrees = (quaternion: Quat): NumericAnimationVec3 => {
  const [x, y, z, w] = quaternion;
  const m11 = 1 - 2 * (y * y + z * z);
  const m12 = 2 * (x * y - z * w);
  const m13 = 2 * (x * z + y * w);
  const m22 = 1 - 2 * (x * x + z * z);
  const m23 = 2 * (y * z - x * w);
  const m32 = 2 * (y * z + x * w);
  const m33 = 1 - 2 * (x * x + y * y);
  const singular = Math.abs(m13) >= 0.9999999;
  const deg = 180 / Math.PI;
  return [
    (singular ? Math.atan2(m32, m22) : Math.atan2(-m23, m33)) * deg,
    Math.asin(Math.max(-1, Math.min(1, m13))) * deg,
    (singular ? 0 : Math.atan2(-m12, m11)) * deg,
  ];
};

/**
 * Prepares a unit-quaternion sampler for a rotation `TransformChannel` composed onto
 * `restEulerDeg` once, avoiding per-query key sorting, tangent setup, and Euler conversion.
 */
export const prepareComposedQuaternionChannel = (
  channel: TransformChannel,
  restEulerDeg: NumericAnimationVec3 = [0, 0, 0],
): ComposedQuatSampler | null => {
  if (channel.property !== 'rotation' || restEulerDeg.some((c) => !Number.isFinite(c))) return null;
  const sample = cachedSampler(channel.keys, rotationCurves, prepareTransformQuatKeys);
  if (!sample) return null;
  const restQuat = quatFromEulerXyzDeg(restEulerDeg);
  return (t) => (Number.isFinite(t) ? mulQuat(restQuat, sample(t)) : null);
};

/**
 * Samples a rotation `TransformChannel` natively in unit-quaternion space (SLERP / Hermite)
 * and composes onto `restEulerDeg` without Euler round-trip gimbal singularities.
 */
export const sampleComposedQuaternionChannel = (
  channel: TransformChannel,
  timeSeconds: number,
  restEulerDeg: NumericAnimationVec3 = [0, 0, 0],
): Quat | null =>
  Number.isFinite(timeSeconds)
    ? (prepareComposedQuaternionChannel(channel, restEulerDeg)?.(timeSeconds) ?? null)
    : null;

/** Prepare a composed numeric transform channel sampler once across all query timestamps. */
export const prepareComposedNumericTransformChannel = (
  channel: TransformChannel,
  options: NumericTransformCompositionOptions,
): NumericVec3Sampler | null => {
  if (options.restValue.some((c) => !Number.isFinite(c))) return null;
  const rest: NumericAnimationVec3 = [
    options.restValue[0],
    options.restValue[1],
    options.restValue[2],
  ];
  if (channel.property === 'rotation') {
    const sampleQuat = prepareComposedQuaternionChannel(channel, rest);
    return sampleQuat
      ? (t) => {
          const composed = sampleQuat(t);
          return composed ? quaternionToEulerXyzDegrees(composed) : null;
        }
      : null;
  }
  const sampleVec3 = cachedSampler(channel.keys, numericVec3Curves, prepareTransformVec3Keys);
  if (!sampleVec3) return null;
  if (channel.property === 'position') {
    const scale = options.translationScale ?? 1;
    if (!Number.isFinite(scale)) return null;
    return (t) => {
      const s = sampleVec3(t);
      return s ? [rest[0] + s[0] * scale, rest[1] + s[1] * scale, rest[2] + s[2] * scale] : null;
    };
  }
  return (t) => {
    const s = sampleVec3(t);
    return s ? [rest[0] * s[0], rest[1] * s[1], rest[2] * s[2]] : null;
  };
};

export const sampleComposedNumericTransformChannel = (
  channel: TransformChannel,
  timeSeconds: number,
  options: NumericTransformCompositionOptions,
): NumericAnimationVec3 | null =>
  Number.isFinite(timeSeconds)
    ? (prepareComposedNumericTransformChannel(channel, options)?.(timeSeconds) ?? null)
    : null;

/** Prepare an absolute baked quaternion channel sampler once for repeated timestamp queries. */
export const prepareBakedQuatChannel = (
  channel: BakedChannel | undefined,
  fallback: Quat = IDENTITY_QUAT,
): ((timeSeconds: number) => Quat) => {
  if (!channel || channel.keys.length === 0) return () => fallback;
  const sample = cachedSampler(channel.keys, bakedRotationCurves, prepareBakedQuatKeys);
  if (!sample) return () => fallback;
  return (t) => (Number.isFinite(t) ? sample(t) : fallback);
};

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
      if (!rotations.has(channel)) {
        rotations.set(
          channel,
          cachedSampler(channel.keys, bakedRotationCurves, prepareBakedQuatKeys),
        );
      }
    } else if (!vectors.has(channel)) {
      vectors.set(channel, cachedSampler(channel.keys, bakedVec3Curves, prepareBakedVec3Keys));
    }
  }
  return {
    sampleQuat: (channel, time, fallback = IDENTITY_QUAT) =>
      channel && Number.isFinite(time) ? (rotations.get(channel)?.(time) ?? fallback) : fallback,
    sampleVec3: (channel, time, fallback) =>
      channel ? (vectors.get(channel)?.(time) ?? fallback) : fallback,
  };
};
