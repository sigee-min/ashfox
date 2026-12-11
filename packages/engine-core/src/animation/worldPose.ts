import { add3, mul3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { Quat } from './contract';
import { IDENTITY_QUAT, conjugateQuat, mulQuat, rotateVec3ByQuat } from './quat';

const EPS = 1e-6;

/**
 * Accumulated parent-first TRS world pose: `world(p) = pos + quat * (scale * p)`.
 * This is the single animation/model pose authority shared by bake FK (IK, secondary),
 * skin bounds, death pinning and motion audits. It equals full TRS matrix composition
 * (glTF node matrices) whenever no joint rotates under a non-uniform accumulated scale.
 */
export interface WorldPose {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
}

export const IDENTITY_WORLD: WorldPose = { pos: [0, 0, 0], quat: IDENTITY_QUAT, scale: [1, 1, 1] };

/** Map a point from a pose's local space into world space. */
export const worldPointOf = (pose: WorldPose, pt: Vec3): Vec3 =>
  add3(pose.pos, rotateVec3ByQuat(mul3(pt, pose.scale), pose.quat));

/** Compose a child's local TRS under its parent's world pose (parent scale scales the offset). */
export const composeWorldPose = (
  p: WorldPose,
  lPos: Vec3,
  lQuat: Quat,
  lScale: Vec3,
): WorldPose => ({
  pos: worldPointOf(p, lPos),
  quat: mulQuat(p.quat, lQuat),
  scale: mul3(p.scale, lScale),
});

const safeDivVec3 = (v: Vec3, s: Vec3): Vec3 => [
  Math.abs(s[0]) > EPS ? v[0] / s[0] : v[0],
  Math.abs(s[1]) > EPS ? v[1] / s[1] : v[1],
  Math.abs(s[2]) > EPS ? v[2] / s[2] : v[2],
];

/** Map a world-space direction/offset into a pose's local space (inverse rotation, then scale). */
export const localVectorOf = (pose: WorldPose, v: Vec3): Vec3 =>
  safeDivVec3(rotateVec3ByQuat(v, conjugateQuat(pose.quat)), pose.scale);
