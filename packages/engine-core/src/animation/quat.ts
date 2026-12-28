import type { CurveSpec, Quat } from './contract';
import type { Vec3 } from '../model/identity';
import { add3, addScaled3, cross3, scale3 } from '../math/vec3';
import { evaluateCurve } from './curves';
import { keySample, trackClock } from './timing';

const EPS = 1e-8;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const dotQuat = (a: Quat, b: Quat): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];

export const IDENTITY_QUAT: Quat = [0, 0, 0, 1];

export const normalizeQuat = (q: Quat): Quat => {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  return len <= EPS ? IDENTITY_QUAT : [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
};

export const conjugateQuat = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];

export const alignQuatHemisphere = (ref: Quat, q: Quat): Quat =>
  dotQuat(ref, q) < 0 ? [-q[0], -q[1], -q[2], -q[3]] : q;

export const mulQuat = (a: Quat, b: Quat): Quat => {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return normalizeQuat([
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ]);
};

export const quatFromAxisAngle = (axis: Vec3, angleRad: number): Quat => {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (len <= EPS || Math.abs(angleRad) <= EPS) return IDENTITY_QUAT;
  const half = 0.5 * angleRad;
  const s = Math.sin(half) / len;
  return normalizeQuat([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)]);
};

/** One-way Euler XYZ (degrees) -> Unit Quaternion input conversion. */
export const quatFromEulerXyzDeg = (deg: Vec3): Quat => {
  const hx = 0.5 * deg[0] * DEG_TO_RAD;
  const hy = 0.5 * deg[1] * DEG_TO_RAD;
  const hz = 0.5 * deg[2] * DEG_TO_RAD;
  const [sx, cx, sy, cy, sz, cz] = [
    Math.sin(hx),
    Math.cos(hx),
    Math.sin(hy),
    Math.cos(hy),
    Math.sin(hz),
    Math.cos(hz),
  ];
  return normalizeQuat([
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ]);
};

/** Rotate a 3D vector by a unit quaternion. */
export const rotateVec3ByQuat = (
  v: Vec3,
  q: Quat,
  order: 'standard' | 'quantized' = 'standard',
): Vec3 => {
  const axis: Vec3 = [q[0], q[1], q[2]];
  const cross = cross3(axis, v);
  // Quantized glTF translations require the scalar term inside the second cross product.
  const delta =
    order === 'quantized'
      ? cross3(axis, addScaled3(cross, v, q[3]))
      : addScaled3(cross3(axis, cross), cross, q[3]);
  return addScaled3(v, delta, 2);
};

export const quatAngleDeg = (a: Quat, b: Quat): number =>
  2 * Math.acos(Math.min(1, Math.abs(dotQuat(normalizeQuat(a), normalizeQuat(b))))) * RAD_TO_DEG;

/** Shortest-arc SLERP between two unit quaternions for t in [0, 1] (or extrapolated). */
export const slerpQuat = (a: Quat, b: Quat, t: number): Quat => {
  const qa = normalizeQuat(a);
  const qb = alignQuatHemisphere(qa, normalizeQuat(b));
  const cosHalf = Math.min(1, Math.max(-1, dotQuat(qa, qb)));
  let [wa, wb] = [1 - t, t];
  if (cosHalf <= 0.99995) {
    const halfTheta = Math.acos(cosHalf);
    const sinHalf = Math.sin(halfTheta);
    wa = Math.sin((1 - t) * halfTheta) / sinHalf;
    wb = Math.sin(t * halfTheta) / sinHalf;
  }
  return normalizeQuat([
    wa * qa[0] + wb * qb[0],
    wa * qa[1] + wb * qb[1],
    wa * qa[2] + wb * qb[2],
    wa * qa[3] + wb * qb[3],
  ]);
};

/** Shortest-arc normalized linear interpolation between two quaternions. */
export const nlerpQuat = (a: Quat, b: Quat, t: number): Quat => {
  const qb = alignQuatHemisphere(a, b);
  return normalizeQuat([
    a[0] + (qb[0] - a[0]) * t,
    a[1] + (qb[1] - a[1]) * t,
    a[2] + (qb[2] - a[2]) * t,
    a[3] + (qb[3] - a[3]) * t,
  ]);
};

const quatLog = (q: Quat): readonly [number, number, number] => {
  const nq = normalizeQuat(q);
  const sinHalf = Math.hypot(nq[0], nq[1], nq[2]);
  if (sinHalf <= EPS) return [0, 0, 0];
  const s = Math.atan2(sinHalf, Math.max(-1, Math.min(1, nq[3]))) / sinHalf;
  return [nq[0] * s, nq[1] * s, nq[2] * s];
};

const quatExp = (v: readonly [number, number, number]): Quat => {
  const halfAngle = Math.hypot(v[0], v[1], v[2]);
  if (halfAngle <= EPS) return IDENTITY_QUAT;
  const s = Math.sin(halfAngle) / halfAngle;
  return normalizeQuat([v[0] * s, v[1] * s, v[2] * s, Math.cos(halfAngle)]);
};

/** Raise a relative quaternion to power w (for additive/weighted blending). */
export const scaleQuatPower = (q: Quat, weight: number): Quat => {
  if (Math.abs(weight) <= EPS) return IDENTITY_QUAT;
  const [lx, ly, lz] = quatLog(alignQuatHemisphere(IDENTITY_QUAT, q));
  return quatExp([lx * weight, ly * weight, lz * weight]);
};

/** Extract signed rotation vector (axis * angleRad) from a relative quaternion. */
export const quatToRotVec = (q: Quat): Vec3 => {
  const [lx, ly, lz] = quatLog(alignQuatHemisphere(IDENTITY_QUAT, q));
  return [2 * lx, 2 * ly, 2 * lz];
};

/** Construct a unit quaternion from a rotation vector (axis * angleRad). */
export const quatFromRotVec = (rotVec: Vec3): Quat =>
  quatExp([0.5 * rotVec[0], 0.5 * rotVec[1], 0.5 * rotVec[2]]);

const clampMonotone = (din: number, dout: number): number => {
  if (din * dout <= 0) return 0;
  const bound = 3 * Math.min(Math.abs(din), Math.abs(dout));
  return Math.max(-bound, Math.min(bound, 0.5 * (din + dout)));
};

const monotoneTangent = (din: Vec3, dout: Vec3): Vec3 => [
  clampMonotone(din[0], dout[0]),
  clampMonotone(din[1], dout[1]),
  clampMonotone(din[2], dout[2]),
];

/** Compute shortest-arc rotation aligning vector `from` onto vector `to`. */
export const quatBetweenVectors = (from: Vec3, to: Vec3): Quat => {
  const fl = Math.hypot(from[0], from[1], from[2]);
  const tl = Math.hypot(to[0], to[1], to[2]);
  if (fl <= EPS || tl <= EPS) return IDENTITY_QUAT;
  const [fx, fy, fz] = [from[0] / fl, from[1] / fl, from[2] / fl];
  const [tx, ty, tz] = [to[0] / tl, to[1] / tl, to[2] / tl];
  const dot = fx * tx + fy * ty + fz * tz;
  if (dot > 0.999999) return IDENTITY_QUAT;
  if (dot < -0.999999) {
    const ortho: Vec3 = Math.abs(fx) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    return quatFromAxisAngle(cross3([fx, fy, fz], ortho), Math.PI);
  }
  return normalizeQuat([fy * tz - fz * ty, fz * tx - fx * tz, fx * ty - fy * tx, 1 + dot]);
};

/** Mirror a relative joint quaternion across the sagittal (X=0) plane. */
export const mirrorQuatAcrossX = (q: Quat): Quat => normalizeQuat([q[0], -q[1], -q[2], q[3]]);

/** Compose rest, base, optional masked override, and additive rotation natively in Quat space. */
export const composeJointQuat = (
  rest: Quat,
  base: Quat,
  override?: Quat,
  overrideWeight = 0,
  additive?: Quat,
): Quat => {
  const blended =
    override && overrideWeight > EPS ? slerpQuat(base, override, overrideWeight) : base;
  const withRest = mulQuat(rest, blended);
  return additive ? mulQuat(withRest, additive) : withRest;
};

export interface QuatKey {
  readonly time: number;
  readonly quat: Quat;
  readonly curve?: CurveSpec;
}

export type QuatSampler = (time: number, antiphase?: boolean) => Quat;

/** Prepare sorted, aligned keys and duration-aware tangents once per rotation curve. */
export const prepareQuatCurve = (
  keys: readonly QuatKey[],
  loop = false,
  duration?: number,
): QuatSampler => {
  if (keys.length === 0) return () => IDENTITY_QUAT;
  const aligned: QuatKey[] = [];
  for (const key of [...keys].sort((a, b) => a.time - b.time)) {
    const q = normalizeQuat(key.quat);
    const prev = aligned.at(-1);
    aligned.push({ ...key, quat: prev ? alignQuatHemisphere(prev.quat, q) : q });
  }
  if (aligned.length === 1) {
    const first = aligned[0]!.quat;
    return () => first;
  }
  const last = aligned.length - 1;
  const total = duration ?? aligned[last]!.time;
  const starts = aligned.slice(0, -1);
  const intervals = starts.some((k) => k.curve?.kind === 'smooth')
    ? starts.map((a, i) => {
        const b = aligned[i + 1]!;
        const dt = b.time - a.time;
        const delta = quatToRotVec(mulQuat(conjugateQuat(a.quat), b.quat));
        return { delta, velocity: dt > EPS ? scale3(delta, 1 / dt) : ([0, 0, 0] as Vec3) };
      })
    : [];
  let velocities: readonly Vec3[] = [];
  if (intervals.length > 0) {
    const closed = loop && quatAngleDeg(aligned[0]!.quat, aligned[last]!.quat) <= 0.01;
    const spansLoop =
      Math.abs(aligned[0]!.time) <= EPS && Math.abs(aligned[last]!.time - total) <= EPS;
    const seam: Vec3 =
      closed && spansLoop
        ? monotoneTangent(intervals[last - 1]!.velocity, intervals[0]!.velocity)
        : [0, 0, 0];
    velocities = aligned.map((_, i) =>
      closed && (i === 0 || i === last)
        ? seam
        : monotoneTangent(
            intervals[Math.max(0, i - 1)]!.velocity,
            intervals[Math.min(last - 1, i)]!.velocity,
          ),
    );
  }
  const segments = starts.map((a, i) => {
    const b = aligned[i + 1]!;
    const dt = b.time - a.time;
    if (dt <= 0 || a.curve?.kind === 'step') return () => a.quat;
    if (a.curve?.kind !== 'smooth')
      return (u: number) => slerpQuat(a.quat, b.quat, evaluateCurve(a.curve, u));
    const { delta } = intervals[i]!;
    const m0 = scale3(velocities[i]!, dt);
    const vel = velocities[i + 1]!;
    const angle = Math.hypot(...delta);
    const half = angle / 2;
    const coeff = angle < 1e-4 ? 1 / 12 : (1 - half / Math.tan(half)) / (angle * angle);
    const cr = cross3(delta, vel);
    const m1 = scale3(add3(add3(vel, scale3(cr, 0.5)), scale3(cross3(delta, cr), coeff)), dt);
    return (u: number) => {
      const u2 = u * u;
      const u3 = u2 * u;
      const [h10, h01, h11] = [u3 - 2 * u2 + u, -2 * u3 + 3 * u2, u3 - u2];
      return mulQuat(
        a.quat,
        quatFromRotVec([
          h10 * m0[0] + h01 * delta[0] + h11 * m1[0],
          h10 * m0[1] + h01 * delta[1] + h11 * m1[1],
          h10 * m0[2] + h01 * delta[2] + h11 * m1[2],
        ]),
      );
    };
  });
  const directClock = trackClock(total, loop);
  const mirroredClock = trackClock(total, loop, true);
  return (time, antiphase) => {
    const { index, progress } = keySample(
      aligned,
      (antiphase ? mirroredClock : directClock).sample(time),
    );
    return progress === 0 ? aligned[index]!.quat : segments[index]!(progress);
  };
};

/**
 * Extract a finite unit rotation quaternion from the upper-left 3x3 of a column-major 4x4 matrix.
 * Falls back to IDENTITY_QUAT on zero-scale or non-finite basis columns and clamps sqrt radicands
 * so near-180-degree rotations or reflection matrices never produce NaN.
 */
export const quatFromMat4 = (m: readonly number[]): Quat => {
  const col = (o: number): readonly [number, number, number] | null => {
    const [x, y, z] = [m[o] ?? 0, m[o + 1] ?? 0, m[o + 2] ?? 0];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    const len = Math.hypot(x, y, z);
    return len <= EPS ? null : [x / len, y / len, z / len];
  };
  const c0 = col(0);
  const c1 = col(4);
  const c2 = col(8);
  if (!c0 || !c1 || !c2) return IDENTITY_QUAT;
  const [[m00, m10, m20], [m01, m11, m21], [m02, m12, m22]] = [c0, c1, c2];
  const trace = m00 + m11 + m22;
  let q: Quat;
  if (trace > 0) {
    const s = 2 * Math.sqrt(Math.max(1e-12, trace + 1));
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + m00 - m11 - m22));
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + m11 - m00 - m22));
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + m22 - m00 - m11));
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  return q.every(Number.isFinite) ? normalizeQuat(q) : IDENTITY_QUAT;
};
