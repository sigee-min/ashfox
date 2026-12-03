import { faceYaw } from '../../platform/actors.js';

/**
 * Steering maths moved verbatim from the siege actor (contract §6.1): `seek` (with crowd
 * separation), `turnTo`, `face`, `arrive` and `ring`. Pure functions over entities with
 * `position` and `yaw`; the body module wraps them with the grid crowd.
 */

/** Separation radius squared of `seek` (1.6 m², about 1.265 m). */
export const CROWD_Q = 1.6;
/** Grid query radius for `crowd: 'grid'`: the separation radius plus a movement margin. */
export const CROWD_QUERY = 1.8;

/** Adds the separation push of one neighbour `o` onto `acc` (verbatim siege maths). */
const separate = (e, o, acc) => {
  if (o === e || !o.alive) return;
  const ox = e.position.x - o.position.x;
  const oz = e.position.z - o.position.z;
  const q = ox * ox + oz * oz;
  if (q > CROWD_Q || q < 1e-6) return;
  const w = (CROWD_Q - q) / CROWD_Q;
  acc.x += (ox / Math.sqrt(q)) * w;
  acc.z += (oz / Math.sqrt(q)) * w;
};

/**
 * Velocity towards `goal` at `speed`, with crowd separation. `crowd` is an id-ordered array
 * or a function `(e, visit) => void` that calls `visit(o)` for each neighbour in id order.
 * Returns `{ x, z, dist }` (siege `seek`, bit-identical for the same neighbour order).
 */
export const seekVel = (e, goal, speed, { stopAt = 0.3, crowd = null } = {}) => {
  let dx = goal.x - e.position.x;
  let dz = goal.z - e.position.z;
  const d = Math.hypot(dx, dz);
  if (d < stopAt) return { x: 0, z: 0, dist: d };
  dx /= d;
  dz /= d;
  const acc = { x: 0, z: 0 };
  if (typeof crowd === 'function') crowd(e, (o) => separate(e, o, acc));
  else for (const o of crowd || []) separate(e, o, acc);
  let vx = dx + acc.x * 0.8;
  let vz = dz + acc.z * 0.8;
  const n = Math.hypot(vx, vz) || 1;
  const slow = Math.min(1, d / 1.2);
  vx = (vx / n) * speed * slow;
  vz = (vz / n) * speed * slow;
  return { x: vx, z: vz, dist: d };
};

/** Turns `e` towards a world point at `rate` rad/s (siege `turnTo`). */
export const turnTo = (e, p, rate, dt) => {
  const dx = p.x - e.position.x;
  const dz = p.z - e.position.z;
  if (dx * dx + dz * dz < 1e-6) return;
  e.yaw = faceYaw(e.yaw, Math.atan2(-dx, -dz), rate * dt);
};

/** Turns `e` towards `yaw` at `rate` rad/s. */
export const face = (e, yaw, rate, dt) => {
  e.yaw = faceYaw(e.yaw, yaw, rate * dt);
};

/** Speed scale that eases to 0 inside `slowAt` metres of the goal (stops under `stopAt`). */
export const arrive = (dist, speed, { slowAt = 1.2, stopAt = 0.3 } = {}) =>
  dist < stopAt ? 0 : speed * Math.min(1, dist / slowAt);

/** Point on a ring of `radius` around `c` at the angle of `e` relative to `c` (+ `turn`). */
export const ring = (e, c, radius, turn = 0) => {
  const a = Math.atan2(e.position.x - c.x, e.position.z - c.z) + turn;
  return { x: c.x + Math.sin(a) * radius, z: c.z + Math.cos(a) * radius };
};

export { faceYaw };
