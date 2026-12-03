import type { Quat } from './contract';
import { mirrorQuatAcrossX, mulQuat, quatAngleDeg, quatFromAxisAngle, slerpQuat } from './quat';
import type { AnimationVec3, TransformChannel, TransformKeyframe } from '../model';
import { canonicalQuaternionFromEuler, minecraftRotationFromQuaternion } from '../model/transform';

/**
 * The single authority for Minecraft (Bedrock/GeckoLib) rotation keys.  Each
 * canonical key is converted once into the reflected target Euler vocabulary,
 * then unwrapped against the previously emitted triple so per-axis linear
 * blending follows the canonical winding (spins of 180 degrees or more keep
 * their turns).  Linear segments whose target-space blend leaves the canonical
 * quaternion path are subdivided until both agree within the tolerance.
 */

type Triple = readonly [number, number, number];

const SUBDIVISION_TOLERANCE_DEGREES = 0.5;
const MAX_SUBDIVISION_DEPTH = 8;
const MIN_SEGMENT_SECONDS = 0.002;
const PROBES = [0.25, 0.5, 0.75] as const;

const numericTriple = (value: AnimationVec3 | undefined): Triple | null =>
  value !== undefined && value.every((component) => typeof component === 'number')
    ? (value as Triple)
    : null;

const nearestTurn = (value: number, reference: number): number =>
  value + 360 * Math.round((reference - value) / 360);

const distance = (left: Triple, right: Triple): number =>
  Math.abs(left[0] - right[0]) + Math.abs(left[1] - right[1]) + Math.abs(left[2] - right[2]);

/** Pick the equivalent target triple nearest `previous` (turns and the alternate branch). */
const unwrapTargetEuler = (target: Triple, previous: Triple): Triple => {
  const branches: Triple[] = [target, [target[0] + 180, 180 - target[1], target[2] + 180]];
  let best: Triple = target;
  let bestDistance = Infinity;
  for (const branch of branches) {
    const candidate: Triple = [
      nearestTurn(branch[0], previous[0]),
      nearestTurn(branch[1], previous[1]),
      nearestTurn(branch[2], previous[2]),
    ];
    const candidateDistance = distance(candidate, previous);
    if (candidateDistance < bestDistance - 1e-9) {
      best = candidate;
      bestDistance = candidateDistance;
    }
  }
  return best;
};

const DEG = Math.PI / 180;

/** Target Euler applies X, then Y, then Z about fixed axes (matrix Rz * Ry * Rx). */
const targetQuat = (target: Triple): Quat =>
  mulQuat(
    quatFromAxisAngle([0, 0, 1], target[2] * DEG),
    mulQuat(
      quatFromAxisAngle([0, 1, 0], target[1] * DEG),
      quatFromAxisAngle([1, 0, 0], target[0] * DEG),
    ),
  );

interface RotationSample {
  readonly timeSeconds: number;
  readonly canonical: Quat;
  readonly target: Triple;
}

// The Euler value is the key's authority; its quaternion mirror is derived.
const canonicalQuat = (value: Triple): Quat => [...canonicalQuaternionFromEuler(value)] as Quat;

const GIMBAL_COSINE = 0.0001;

/**
 * At target pitch +-90 degrees only x - z (pitch +90) or x + z (pitch -90) is
 * observable; split it so the triple stays nearest the previous key.
 */
const resolveGimbal = (target: Triple, previous: Triple): Triple => {
  if (Math.abs(Math.cos(target[1] * DEG)) > GIMBAL_COSINE) return target;
  const sign = Math.sin(target[1] * DEG) > 0 ? -1 : 1;
  const observed = target[0] + sign * target[2];
  const x = previous[0] + (observed - (previous[0] + sign * previous[2])) / 2;
  return [x, target[1], sign * (observed - x)];
};

const toTarget = (canonical: Quat, previous: Triple | null): Triple => {
  const raw = minecraftRotationFromQuaternion(canonical);
  return previous === null ? raw : resolveGimbal(unwrapTargetEuler(raw, previous), previous);
};

const segmentError = (start: RotationSample, end: RotationSample): number =>
  PROBES.reduce((worst, u) => {
    const blended: Triple = [
      start.target[0] + (end.target[0] - start.target[0]) * u,
      start.target[1] + (end.target[1] - start.target[1]) * u,
      start.target[2] + (end.target[2] - start.target[2]) * u,
    ];
    const expected = mirrorQuatAcrossX(slerpQuat(start.canonical, end.canonical, u));
    return Math.max(worst, quatAngleDeg(expected, targetQuat(blended)));
  }, 0);

const roundTime = (timeSeconds: number): number => Number(timeSeconds.toFixed(4));

/**
 * Split a linear segment until its target-space blend follows the canonical
 * path.  Returns false when the time grid cannot reach the tolerance; the
 * capability gate reports that instead of emitting an inexact segment.
 */
const subdivide = (
  start: RotationSample,
  end: RotationSample,
  depth: number,
  out: RotationSample[],
): boolean => {
  if (segmentError(start, end) <= SUBDIVISION_TOLERANCE_DEGREES) return true;
  const midTime = roundTime((start.timeSeconds + end.timeSeconds) / 2);
  if (
    depth >= MAX_SUBDIVISION_DEPTH ||
    end.timeSeconds - start.timeSeconds < MIN_SEGMENT_SECONDS ||
    midTime <= start.timeSeconds ||
    midTime >= end.timeSeconds
  ) {
    return false;
  }
  const u = (midTime - start.timeSeconds) / (end.timeSeconds - start.timeSeconds);
  const canonical = slerpQuat(start.canonical, end.canonical, u);
  const middle: RotationSample = {
    timeSeconds: midTime,
    canonical,
    target: toTarget(canonical, start.target),
  };
  const before: RotationSample[] = [];
  const exactBefore = subdivide(start, middle, depth + 1, before);
  out.push(...before, middle);
  const exactAfter = subdivide(middle, end, depth + 1, out);
  return exactBefore && exactAfter;
};

const isLinearSegment = (key: TransformKeyframe): boolean =>
  key.interpolation === 'linear' &&
  key.easing === undefined &&
  key.preValue === undefined &&
  key.postValue === undefined;

const vectorOf = (triple: Triple): AnimationVec3 => [triple[0], triple[1], triple[2]];

const convertEnvelope = (
  value: AnimationVec3 | undefined,
  reference: Triple,
): AnimationVec3 | undefined => {
  const triple = numericTriple(value);
  return triple === null ? value : vectorOf(toTarget(canonicalQuat(triple), reference));
};

const keyTriples = (key: TransformKeyframe): readonly (AnimationVec3 | undefined)[] => [
  key.value,
  key.preValue,
  key.postValue,
];

/** Whether a rotation channel holds numeric triples, symbolic (Molang) triples, or both. */
export const rotationValueKinds = (
  channel: TransformChannel,
): { readonly numeric: boolean; readonly symbolic: boolean } => {
  const triples = channel.keys
    .flatMap(keyTriples)
    .filter((value): value is AnimationVec3 => value !== undefined);
  return {
    numeric: triples.some((value) => numericTriple(value) !== null),
    symbolic: triples.some((value) => numericTriple(value) === null),
  };
};

interface TargetRotationChannel {
  readonly channel: TransformChannel;
  /** Keys ending a linear segment the target Euler blend cannot follow within tolerance. */
  readonly impreciseKeyIds: readonly string[];
}

/**
 * Convert a numeric canonical rotation channel into continuous target Euler
 * keys.  Returns null for non-rotation and fully symbolic channels (the
 * axis-wise serializer owns those); a channel mixing numeric and symbolic
 * triples has no single vocabulary and is rejected by the capability gate.
 */
export const targetRotationChannel = (channel: TransformChannel): TargetRotationChannel | null => {
  if (channel.property !== 'rotation') return null;
  const kinds = rotationValueKinds(channel);
  if (!kinds.numeric) return null;
  if (kinds.symbolic) {
    throw new Error(`Rotation channel "${channel.id}" mixes numeric and Molang keys.`);
  }
  const keys: TransformKeyframe[] = [];
  const impreciseKeyIds: string[] = [];
  let previous: RotationSample | null = null;
  channel.keys.forEach((key, index) => {
    const canonical = canonicalQuat(numericTriple(key.value)!);
    const sample: RotationSample = {
      timeSeconds: key.timeSeconds,
      canonical,
      target: toTarget(canonical, previous?.target ?? null),
    };
    if (previous !== null && isLinearSegment(channel.keys[index - 1]!)) {
      const inserted: RotationSample[] = [];
      if (!subdivide(previous, sample, 0, inserted)) impreciseKeyIds.push(key.id);
      inserted.forEach((extra, extraIndex) =>
        keys.push({
          id: `${channel.keys[index - 1]!.id}~${extraIndex}`,
          timeSeconds: extra.timeSeconds,
          value: vectorOf(extra.target),
          interpolation: 'linear',
        }),
      );
    }
    keys.push({
      ...key,
      value: vectorOf(sample.target),
      ...(key.preValue ? { preValue: convertEnvelope(key.preValue, sample.target) } : {}),
      ...(key.postValue ? { postValue: convertEnvelope(key.postValue, sample.target) } : {}),
    });
    previous = sample;
  });
  return { channel: { ...channel, keys }, impreciseKeyIds };
};
