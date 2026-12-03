/**
 * Small deterministic math helpers shared by kit modules and games (moved from the siege
 * util). Yaw convention: Ashfox characters are authored facing -Z.
 */

export const finite = (v) => typeof v === 'number' && Number.isFinite(v);
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const flatDist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
/** Yaw that faces an Ashfox character (authored facing -Z) along (dx, dz). */
export const yawTo = (dx, dz) => Math.atan2(-dx, -dz);
/** Yaw that points a +Z-authored VFX along (dx, dz). */
export const vfxYaw = (dx, dz) => Math.atan2(dx, dz);
/** [x, y, z] of a point; a missing or non-finite y reads as 0. */
export const toArr = (p, dy = 0) => [p.x, (finite(p.y) ? p.y : 0) + dy, p.z];
/** Forward unit vector (x, z) of a -Z-authored character at `yaw`. */
export const forwardOf = (yaw) => ({ x: -Math.sin(yaw), z: -Math.cos(yaw) });

/** Unsigned angle between the facing of `yaw` and the direction (dx, dz), in degrees. */
export const offFacingDeg = (yaw, dx, dz) => {
  const f = forwardOf(yaw);
  const len = Math.hypot(dx, dz) || 1;
  const dot = clamp((f.x * dx + f.z * dz) / len, -1, 1);
  return (Math.acos(dot) * 180) / Math.PI;
};

/** Wraps an angle in radians into [-PI, PI). */
export const wrap = (a) => {
  const t = (a + Math.PI) % (2 * Math.PI);
  return (t < 0 ? t + 2 * Math.PI : t) - Math.PI;
};

/**
 * Plain mutable 3-vector with the few Vector3 methods sim code uses (set, copy, clone,
 * distanceTo).
 * Kit entities that have no physics body get one of these as `position` / `prev`.
 */
export const vec3 = (x = 0, y = 0, z = 0) => ({
  x,
  y,
  z,
  set(nx, ny, nz) {
    this.x = nx;
    this.y = ny;
    this.z = nz;
    return this;
  },
  copy(o) {
    this.x = o.x;
    this.y = o.y;
    this.z = o.z;
    return this;
  },
  clone() {
    return vec3(this.x, this.y, this.z);
  },
  distanceTo(o) {
    // Same arithmetic as THREE.Vector3.distanceTo (bit-identical for the siege golden).
    const dx = this.x - o.x;
    const dy = this.y - o.y;
    const dz = this.z - o.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  },
});
