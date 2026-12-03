import { faceYaw } from '../../platform/actors.js';

/**
 * Thin, siege-shaped wrappers over the body/anim/fx kit APIs (contract §5.3, §6.1) used by
 * every brain and the hero FSM, so the verbatim brain code reads like the siege original:
 * `move(K, e, vx, vz, dt)` → `K.body.drive` (inline: KCC now; deferred: `body.want`),
 * `start/tick/done/crossed` → the anim logic clock, `play` → visual only. Every call
 * degrades to a no-op when the owning module is absent (headless unit tests).
 */

/** Moves (inline) or requests a move (deferred) at `(vx, vz)` m/s for this think. */
export const move = (K, e, vx, vz, dt) => {
  const B = K.body;
  if (K.spec?.sim?.move !== 'inline' && B?.drive) {
    // The wish is kept: the ai system re-drives it on the steps a LOD-slowed brain skips.
    if (e.brain) {
      const w = e.brain.wish ?? (e.brain.wish = { x: 0, z: 0 });
      w.x = vx;
      w.z = vz;
    }
    return B.drive(e, vx, vz);
  }
  if (B?.move) return B.move(e, vx, vz, dt);
  if (B?.drive) return B.drive(e, vx, vz);
  return undefined;
};

/** Holds in place for the think (gravity and knockback stay alive). */
export const idle = (K, e, dt) => move(K, e, 0, 0, dt);

/** Turns towards a world point at `rate` rad/s (`body.turnTo`, else the siege maths). */
export const turnTo = (K, e, p, rate, dt) => {
  if (K.body?.turnTo) return K.body.turnTo(e, p, rate, dt);
  const dx = p.x - e.position.x;
  const dz = p.z - e.position.z;
  if (dx * dx + dz * dz < 1e-6) return undefined;
  e.yaw = faceYaw(e.yaw, Math.atan2(-dx, -dz), rate * dt);
  return undefined;
};

/** Steering velocity towards `goal` with crowd separation (`body.seek`). */
export const seek = (K, e, goal, speed, opts = {}) => {
  const crowd = opts.crowd ?? 'grid';
  if (K.body?.seek) return K.body.seek(e, goal, speed, { stopAt: opts.stopAt, crowd });
  const stopAt = opts.stopAt ?? 0.3;
  let dx = goal.x - e.position.x;
  let dz = goal.z - e.position.z;
  const d = Math.hypot(dx, dz);
  if (d < stopAt) return { x: 0, z: 0, dist: d };
  dx /= d;
  dz /= d;
  const slow = Math.min(1, d / 1.2);
  return { x: dx * speed * slow, z: dz * speed * slow, dist: d };
};

/** Seek, turn to the velocity and move: the common "walk there" step. */
export const walk = (K, e, goal, speed, dt, { rate = 8, ...opts } = {}) => {
  const v = seek(K, e, goal, speed, opts);
  turnTo(K, e, { x: e.position.x + v.x, z: e.position.z + v.z }, rate, dt);
  move(K, e, v.x, v.z, dt);
  return v;
};

/** Visual only: plays the first present clip of a role (or role list). */
export const play = (K, e, role, opts = {}) => K.anim?.play?.(e, role, opts) ?? null;

/** Starts the logic clip clock of a role (also plays it); returns `e.clip`. */
export const start = (K, e, role, opts = {}) => {
  const clock = K.anim?.start?.(e, role, opts);
  if (clock) e.clip = clock;
  else e.clip = { name: role, role, t: 0, rate: opts.rate ?? 1, len: 1 };
  return e.clip;
};

/** Advances the logic clip; `[prevT, curT]`. */
export const tick = (K, e, dt) => {
  if (K.anim?.tick) return K.anim.tick(e, dt);
  const c = e.clip;
  if (!c) return [0, 0];
  const prev = c.t;
  c.t += dt * c.rate;
  return [prev, c.t];
};

export const done = (K, e) => (K.anim?.done ? K.anim.done(e) : !e.clip || e.clip.t >= e.clip.len);
export const crossed = (at, [a, b]) => at > a && at <= b;

/** Resolved clip name of a role (cue lookups); the role itself when anim is absent. */
export const clipOf = (K, e, role) => K.anim?.clip?.(e, role) ?? role;

export const sound = (K, id, at, opts) => K.fx?.sound?.(id, at, opts);
export const vfx = (K, id, at, opts) => K.fx?.vfx?.(id, at, opts);
export const interest = (K, kind, at, w, entity = null, ttl = 3) =>
  K.fx?.interest?.(kind, at, w, entity, ttl);

/** Camera shake through feel, else the follow camera. */
export const shake = (K, a) => {
  if (K.feel?.shake) return K.feel.shake(a);
  return K.svc?.follow?.shake?.(a);
};

/** Hit points damage through health (the siege `hurtActor`); returns the dealt amount. */
export const hurt = (K, victim, amount, info) => K.health?.hurt?.(victim, amount, info) ?? 0;

/** Live foes of `e` in id order (factions), else every unit of another faction. */
export const foesOf = (K, e) => {
  if (K.factions?.foes) return K.factions.foes(e);
  return K.store.with('unit').filter((f) => f.faction && e.faction && f.faction !== e.faction);
};

/** Nearest live foe within `range` (minus its radius), optionally inside a cone. */
export const nearestFoe = (K, e, range, coneDeg = 360, yaw = e.yaw) => {
  if (K.factions?.nearestFoe) return K.factions.nearestFoe(e, range, coneDeg, yaw);
  let best = null;
  let bestD = range;
  for (const f of foesOf(K, e)) {
    if (f.dead) continue;
    const d =
      Math.hypot(f.position.x - e.position.x, f.position.z - e.position.z) - (f.radius ?? 0.3);
    if (d > bestD) continue;
    bestD = d;
    best = f;
  }
  return best;
};

export const live = (e) => Boolean(e?.alive && !e.dead);

/** Upper end of a number-or-range value (the re-arm value of a rolled clock). */
export const hi = (v, def = 0) => (Array.isArray(v) ? v[1] : Number.isFinite(v) ? v : def);

/** Draws a cooldown: `base * rng.range(j0, j1)` (siege jitter) or a `[a, b]` range. */
export const jittered = (rng, base, jitter) => {
  if (Array.isArray(base)) return rng.range(base[0], base[1]);
  if (Array.isArray(jitter)) return base * rng.range(jitter[0], jitter[1]);
  return base;
};
