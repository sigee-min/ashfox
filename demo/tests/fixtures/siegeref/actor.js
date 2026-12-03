import * as THREE from 'three';
import { createMachine } from '../../../platform/machine.js';
import { faceYaw } from '../../../platform/actors.js';
import { TUNE } from './tune.js';
import { clipSeconds, groundAt, hooksOf, makeRig } from './util.js';
import { spawnCorpse } from './remains.js';

/**
 * Shared character body: a kinematic capsule driven by a desired velocity (plus gravity,
 * knockback and snap to ground), an animation rig rendered with interpolation, hit points
 * and a per-actor FSM. Every brain (player, goblin, sapper, ranger, mage) builds on this.
 */

const SNAP_DOWN = -2;

/** Plays `clip` when the rig has it, otherwise the first available fallback. */
export const playClip = (e, names, opts) => {
  const list = Array.isArray(names) ? names : [names];
  for (const name of list) if (e.rig.play(name, opts)) return name;
  return null;
};

/** Logic-side clip clock: animation timing never depends on the renderer. */
export const startClip = (e, name, { rate = 1, loop = false, fade = 0.12 } = {}) => {
  e.clip = { name, t: 0, rate, len: clipSeconds(e.rig, name) };
  playClip(e, name, { loop, rate, restart: true, fade });
  return e.clip;
};

/** Advances the logic clip; returns `[prevT, curT]` in clip seconds. */
export const tickClip = (e, dt) => {
  const c = e.clip;
  if (!c) return [0, 0];
  const prev = c.t;
  c.t += dt * c.rate;
  return [prev, c.t];
};

export const clipDone = (e) => !e.clip || e.clip.t >= e.clip.len;
export const crossed = (at, [a, b]) => at > a && at <= b;

export const createActor = (S, opts) => {
  const { model, kind, tags, faction, hp, radius, height, x, z, yaw = 0 } = opts;
  const y = groundAt(S, x, z);
  const rig = makeRig(S, model);
  rig.object.position.set(x, y, z);
  rig.object.rotation.y = yaw;
  const e = {
    kind,
    faction,
    model,
    tags: new Set(tags),
    position: new THREE.Vector3(x, y, z),
    prev: new THREE.Vector3(x, y, z),
    yaw,
    velocity: { x: 0, z: 0 },
    knock: { x: 0, z: 0 },
    vy: 0,
    grounded: true,
    hp,
    maxHp: hp,
    radius,
    height,
    dead: false,
    target: null,
    clip: null,
    cooldown: 0,
    rig,
    hooks: hooksOf(S, model),
    kcc: null,
    machine: null,
    S,
  };
  e.kcc = S.physics.addKinematicCapsule({ position: [x, y, z], radius, height, data: e });
  e.dispose = () => {
    if (e.kcc) S.physics.remove(e.kcc);
    e.kcc = null;
    if (!e.corpse) {
      e.rig.dispose();
      S.graphics.remove(e.rig.object);
    }
  };
  e.render = (alpha, frameDt) => {
    if (e.corpse) return;
    const o = e.rig.object;
    o.position.lerpVectors(e.prev, e.position, alpha);
    // Dodges and lock-on swings snap the body; everything else turns at a capped rate.
    o.rotation.y = e.snapYaw ? e.yaw : faceYaw(o.rotation.y, e.yaw, Math.max(0.05, frameDt * 18));
    e.snapYaw = false;
    e.rig.update(frameDt * (S.timeScale ?? 1));
  };
  return e;
};

/** Starts the actor's brain and registers it with the game. */
export const launchActor = (S, e, machineDef) => {
  e.machine = createMachine(machineDef, e);
  S.game.spawn(e);
  S.actors.push(e);
  return e;
};

/**
 * Moves the capsule by the desired horizontal velocity for `dt`, with gravity, decaying
 * knockback and the KCC's slide/step/snap. Updates `position` to the predicted result.
 */
export const moveActor = (S, e, vx, vz, dt) => {
  if (!e.kcc || dt <= 0) return;
  const kd = Math.exp(-dt * 7);
  e.knock.x *= kd;
  e.knock.z *= kd;
  e.vy = e.grounded ? SNAP_DOWN : Math.max(-30, e.vy - TUNE.gravity * dt);
  const mx = (vx + e.knock.x) * dt;
  const mz = (vz + e.knock.z) * dt;
  const res = S.physics.moveCharacter(e.kcc, { x: mx, y: e.vy * dt, z: mz });
  const t = e.kcc.body.translation();
  e.position.set(t.x + res.moved.x, t.y + res.moved.y, t.z + res.moved.z);
  e.grounded = res.grounded;
  if (e.grounded) e.vy = 0;
  e.velocity.x = res.moved.x / dt;
  e.velocity.z = res.moved.z / dt;
  if (e.position.y < -60) {
    // Fell through: move the body back too so the collider keeps matching the actor.
    const gy = groundAt(S, e.position.x, e.position.z);
    S.physics.teleport(e.kcc, [e.position.x, gy + 0.05, e.position.z]);
    e.position.y = gy;
    e.prev.copy(e.position);
    e.vy = 0;
  }
};

/** Holds the actor in place for a step (keeps gravity and knockback alive). */
export const idleActor = (S, e, dt) => moveActor(S, e, 0, 0, dt);

/** Turns the actor towards a world point at `rate` rad/s. */
export const turnTo = (e, p, rate, dt) => {
  const dx = p.x - e.position.x;
  const dz = p.z - e.position.z;
  if (dx * dx + dz * dz < 1e-6) return;
  e.yaw = faceYaw(e.yaw, Math.atan2(-dx, -dz), rate * dt);
};

/** Steering helper: velocity towards `goal` at `speed`, with crowd separation. */
export const seek = (S, e, goal, speed, { stopAt = 0.3, crowd = null } = {}) => {
  let dx = goal.x - e.position.x;
  let dz = goal.z - e.position.z;
  const d = Math.hypot(dx, dz);
  if (d < stopAt) return { x: 0, z: 0, dist: d };
  dx /= d;
  dz /= d;
  let sx = 0;
  let sz = 0;
  for (const o of crowd || []) {
    if (o === e || !o.alive) continue;
    const ox = e.position.x - o.position.x;
    const oz = e.position.z - o.position.z;
    const q = ox * ox + oz * oz;
    if (q > 1.6 || q < 1e-6) continue;
    const w = (1.6 - q) / 1.6;
    sx += (ox / Math.sqrt(q)) * w;
    sz += (oz / Math.sqrt(q)) * w;
  }
  let vx = dx + sx * 0.8;
  let vz = dz + sz * 0.8;
  const n = Math.hypot(vx, vz) || 1;
  const slow = Math.min(1, d / 1.2);
  vx = (vx / n) * speed * slow;
  vz = (vz / n) * speed * slow;
  return { x: vx, z: vz, dist: d };
};

/** Common death: drop the capsule, play a death clip and become a corpse. */
export const killActor = (S, e, info = {}) => {
  if (e.dead) return;
  e.dead = true;
  e.hp = 0;
  if (e.kcc) S.physics.remove(e.kcc);
  e.kcc = null;
  const from = info.from?.position;
  let push = null;
  if (from) {
    const dx = e.position.x - from.x;
    const dz = e.position.z - from.z;
    const d = Math.hypot(dx, dz) || 1;
    const k = info.kind === 'blast' ? 6 : 2.2;
    push = { x: (dx / d) * k, y: info.kind === 'blast' ? 4 : 0.6, z: (dz / d) * k };
  }
  const deathClip = playClip(e, e.deathClips || ['biped_death_front', 'biped_death_back'], {
    loop: false,
    fade: 0.1,
    restart: true,
  });
  e.corpse = spawnCorpse(S, e, { push, tip: !deathClip });
  S.game.emit('siege:death', { entity: e, kind: e.kind, from: info.from || null });
  S.game.despawn(e);
};

/** Damages an actor through its own `onDamage` (i-frames, reactions) and reports the dealt. */
export const hurtActor = (S, e, amount, info = {}) => {
  if (!e?.alive || e.dead || !(amount > 0)) return 0;
  if (e.invulnerable?.(S)) return 0;
  const dealt = Math.min(e.hp, amount);
  e.hp -= amount;
  if (info.from?.position) {
    const dx = e.position.x - info.from.position.x;
    const dz = e.position.z - info.from.position.z;
    const d = Math.hypot(dx, dz) || 1;
    const k = (info.knock ?? 1.5) * (e.knockScale ?? 1);
    e.knock.x += (dx / d) * k;
    e.knock.z += (dz / d) * k;
  }
  if (e.hp <= 0) {
    e.onDeath?.(S, info);
    killActor(S, e, info);
  } else {
    e.onHurt?.(S, amount, info);
  }
  S.game.emit('siege:damage', { entity: e, amount: dealt, from: info.from || null });
  return dealt;
};

/** Runs every live actor's brain on the (hitstop-scaled) step. */
export const actorSystem = (S) => ({
  name: 'siege_actors',
  order: 20,
  fixedUpdate(game, dt) {
    const sdt = dt * (S.timeScale ?? 1);
    for (const e of S.actors) {
      if (!e.alive) continue;
      // One interpolation snapshot per step, even when the brain returns before moving.
      e.prev.copy(e.position);
      if (e.dead) continue;
      e.cooldown = Math.max(0, e.cooldown - sdt);
      e.machine.update(sdt);
    }
    if (S.actors.some((e) => !e.alive)) S.actors = S.actors.filter((e) => e.alive);
  },
  frameUpdate(game, frameDt, alpha) {
    for (const e of S.actors) if (e.alive) e.render(alpha, frameDt);
  },
});
