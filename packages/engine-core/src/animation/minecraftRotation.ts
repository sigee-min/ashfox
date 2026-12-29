import type { Quat } from './contract';
import { mirrorQuatAcrossX, mulQuat, quatAngleDeg, quatFromAxisAngle, slerpQuat } from './quat';
import type { TransformChannel, TransformKeyframe, Vec3 } from '../model';
import { canonicalQuaternionFromEuler, minecraftRotationFromQuaternion } from '../model/transform';

/**
 * The single authority for Minecraft (Bedrock/GeckoLib) rotation keys.  Each
 * canonical key is converted once into the reflected target Euler vocabulary,
 * then unwrapped against the previously emitted triple so per-axis linear
 * blending follows the canonical winding (spins of 180 degrees or more keep
 * their turns).  Linear segments whose target-space blend leaves the canonical
 * quaternion path are subdivided until both agree within the tolerance.
 */

const SUBDIVISION_TOLERANCE_DEGREES = 0.5;
const MAX_SUBDIVISION_DEPTH = 8;
const MIN_SEGMENT_SECONDS = 0.002;
const PROBES = [0.25, 0.5, 0.75] as const;

const nearestTurn = (value: number, reference: number): number =>
  value + 360 * Math.round((reference - value) / 360);

const distance = (left: Vec3, right: Vec3): number =>
  Math.abs(left[0] - right[0]) + Math.abs(left[1] - right[1]) + Math.abs(left[2] - right[2]);

/** Pick the equivalent target triple nearest `previous` (turns and the alternate branch). */
const unwrapTargetEuler = (target: Vec3, previous: Vec3): Vec3 => {
  const branches: Vec3[] = [target, [target[0] + 180, 180 - target[1], target[2] + 180]];
  let best: Vec3 = target;
  let bestDistance = Infinity;
  for (const branch of branches) {
    const candidate: Vec3 = [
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
const targetQuat = (target: Vec3): Quat =>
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
  readonly target: Vec3;
}

const GIMBAL_COSINE = 0.0001;

/**
 * At target pitch +-90 degrees only x - z (pitch +90) or x + z (pitch -90) is
 * observable; split it so the triple stays nearest the previous key.
 */
const resolveGimbal = (target: Vec3, previous: Vec3): Vec3 => {
  if (Math.abs(Math.cos(target[1] * DEG)) > GIMBAL_COSINE) return target;
  const sign = Math.sin(target[1] * DEG) > 0 ? -1 : 1;
  const observed = target[0] + sign * target[2];
  const x = previous[0] + (observed - (previous[0] + sign * previous[2])) / 2;
  return [x, target[1], sign * (observed - x)];
};

const toTarget = (canonical: Quat, previous: Vec3 | null): Vec3 => {
  const raw = minecraftRotationFromQuaternion(canonical);
  return previous === null ? raw : resolveGimbal(unwrapTargetEuler(raw, previous), previous);
};

const segmentError = (start: RotationSample, end: RotationSample): number =>
  PROBES.reduce((worst, u) => {
    const blended: Vec3 = [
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

interface TargetRotationChannel {
  readonly channel: TransformChannel;
  /** Keys ending a linear segment the target Euler blend cannot follow within tolerance. */
  readonly impreciseKeyIds: readonly string[];
}

/** Convert a canonical rotation channel into continuous target Euler keys. */
export const targetRotationChannel = (channel: TransformChannel): TargetRotationChannel | null => {
  if (channel.property !== 'rotation' || channel.keys.length === 0) return null;
  const keys: TransformKeyframe[] = [];
  const impreciseKeyIds: string[] = [];
  let previous: RotationSample | null = null;
  channel.keys.forEach((key, index) => {
    const canonical = canonicalQuaternionFromEuler(key.value);
    const sample: RotationSample = {
      timeSeconds: key.timeSeconds,
      canonical,
      target: toTarget(canonical, previous?.target ?? null),
    };
    if (previous !== null && channel.keys[index - 1]!.interpolation === 'linear') {
      const inserted: RotationSample[] = [];
      if (!subdivide(previous, sample, 0, inserted)) impreciseKeyIds.push(key.id);
      inserted.forEach((extra, extraIndex) =>
        keys.push({
          id: `${channel.keys[index - 1]!.id}~${extraIndex}`,
          timeSeconds: extra.timeSeconds,
          value: [extra.target[0], extra.target[1], extra.target[2]],
          interpolation: 'linear',
        }),
      );
    }
    keys.push({
      ...key,
      value: [sample.target[0], sample.target[1], sample.target[2]],
    });
    previous = sample;
  });
  return { channel: { ...channel, keys }, impreciseKeyIds };
};
