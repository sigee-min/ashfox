import { linearFromQuatScale } from '../math/affine';
import { addScaled3, cross3 } from '../math/vec3';
import type { Vec3 } from './identity';

type CanonicalQuaternion = readonly [number, number, number, number];

/** Shared target X-then-Y-then-Z transform convention. */
export const canonicalQuaternionFromEuler = (rotation: Vec3): CanonicalQuaternion => {
  const x = (rotation[0] * Math.PI) / 360;
  const y = (rotation[1] * Math.PI) / 360;
  const z = (rotation[2] * Math.PI) / 360;
  const sx = Math.sin(x);
  const cx = Math.cos(x);
  const sy = Math.sin(y);
  const cy = Math.cos(y);
  const sz = Math.sin(z);
  const cz = Math.cos(z);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ];
};

/** Rotate a 3D vector by a unit quaternion. */
export const rotateVec3ByQuat = (
  point: Vec3,
  quaternion: CanonicalQuaternion,
): [number, number, number] => {
  const axis: Vec3 = [quaternion[0], quaternion[1], quaternion[2]];
  const cross = cross3(axis, point);
  const delta = addScaled3(cross3(axis, cross), cross, quaternion[3]);
  return [point[0] + delta[0] * 2, point[1] + delta[1] * 2, point[2] + delta[2] * 2];
};

export const canonicalRotatePoint = (point: Vec3, rotation: Vec3): [number, number, number] =>
  rotateVec3ByQuat(point, canonicalQuaternionFromEuler(rotation));

/**
 * Bedrock/Gecko geometry uses the canonical scene with its X axis reflected.
 * Convert the canonical rotation through that reflection once, then extract
 * the same intrinsic-XYZ Euler vocabulary consumed by the target schema.
 * This is a target-coordinate adapter, not a second authored transform.
 */
export const canonicalMinecraftRotation = (rotation: Vec3): [number, number, number] =>
  minecraftRotationFromQuaternion(canonicalQuaternionFromEuler(rotation));

/** The same target conversion for a canonical rotation already held as a quaternion. */
export const minecraftRotationFromQuaternion = (
  quaternion: CanonicalQuaternion,
): [number, number, number] => {
  const [qx, qy, qz, qw] = quaternion;
  const m = linearFromQuatScale([qx, -qy, -qz, qw], [1, 1, 1]);
  const y = Math.asin(Math.max(-1, Math.min(1, -m[2])));
  const cosineY = Math.cos(y);
  let x: number;
  let z: number;
  if (Math.abs(cosineY) > 0.0000001) {
    x = Math.atan2(m[5], m[8]);
    z = Math.atan2(m[1], m[0]);
  } else {
    x = Math.atan2(-m[3], m[4]);
    z = 0;
  }
  const degrees = (value: number): number => {
    const result = (value * 180) / Math.PI;
    return Math.abs(result) <= 0.000001 ? 0 : result;
  };
  return [degrees(x), degrees(y), degrees(z)];
};
