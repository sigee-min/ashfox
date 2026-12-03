import { faceYaw } from '../../platform/actors.js';
import { idle, move, nearestFoe, play, sound, start, tick, done, crossed } from '../ai/act.js';
import { readMove } from './aim.js';

/**
 * The hero FSM (contract §6.3): siege `player.js` verbatim with `T.hero` numbers (`p.heroCfg`)
 * and the bound attack (`p.atkCfg`). Machine ctx is the player entity; `p.K` is the kit.
 * States: `locomotion` (camera-relative walk/sprint with stamina), `attack` (cue-driven
 * melee with a soft lock, input buffering and a 3-hit combo bonus), `dodge` (roll with
 * i-frames) and `hit` (stagger). Ability bindings fire from `locomotion` and `attack`.
 */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export const spendStamina = (K, p, amount) => {
  p.stamina = Math.max(0, p.stamina - amount);
  p.staminaAt = K.game.time;
};

const tickResources = (K, p, dt) => {
  const H = p.heroCfg;
  if (K.game.time - p.staminaAt > H.staminaDelay) {
    p.stamina = Math.min(p.maxStamina, p.stamina + H.staminaRegen * dt);
  }
  if (K.game.time - p.hurtAt > H.regenAfter && p.hp < p.maxHp) {
    p.hp = Math.min(p.maxHp, p.hp + H.hpRegen * dt);
  }
  K.abilities?.tick?.(p, dt);
  if (K.game.time - p.comboAt > 1.2) p.combo = 0;
};

/** Smoothed velocity towards `speed` along the input direction. */
const steer = (p, dir, speed, dt) => {
  const H = p.heroCfg;
  const tx = dir.x * speed;
  const tz = dir.z * speed;
  const rate = speed > 0.01 ? H.accel : H.decel;
  const k = 1 - Math.exp(-rate * dt * 0.25);
  p.move.x += (tx - p.move.x) * k;
  p.move.z += (tz - p.move.z) * k;
  if (Math.hypot(p.move.x, p.move.z) < 0.05 && speed === 0) {
    p.move.x = 0;
    p.move.z = 0;
  }
};

const faceDir = (p, dir, rate, dt) => {
  if (Math.hypot(dir.x, dir.z) < 0.01) return;
  p.yaw = faceYaw(p.yaw, Math.atan2(-dir.x, -dir.z), rate * dt);
};

const dodgeReady = (p) => p.stamina >= p.heroCfg.dodge.cost;
const edge = (K, name) => K.hero.edge(name);

const locomotion = {
  enter(p) {
    p.anim = null;
  },
  update(p, dt, m) {
    const K = p.K;
    const H = p.heroCfg;
    tickResources(K, p, dt);
    K.hero.useBinds(p);
    if (edge(K, 'dodge') && dodgeReady(p)) return void m.go('dodge');
    if (edge(K, 'attack') || p.queued) return void m.go('attack');
    const dir = readMove(K);
    const sprint = K.hero.held('sprint') && dir.mag > 0.3 && p.stamina > 1;
    if (sprint) spendStamina(K, p, H.sprintDrain * dt);
    p.sprinting = sprint;
    steer(p, dir, (sprint ? H.sprint : H.walk) * dir.mag, dt);
    faceDir(p, dir, H.turn, dt);
    move(K, p, p.move.x, p.move.z, dt);
    // Animate the motion the body resolved, so pushing into a wall does not run in place.
    const v = p.velocity ?? { x: p.move.x, z: p.move.z };
    const speed = Math.hypot(v.x, v.z);
    let role = 'idle';
    let rate = 1;
    if (speed > H.walk + 0.6) {
      role = 'sprint';
      rate = clamp(speed / H.sprint, 0.7, 1.3);
    } else if (speed > 0.25) {
      role = 'walk';
      rate = clamp(speed / 3, 0.6, 1.5);
    }
    if (!play(K, p, role, { rate })) p.anim = null;
  },
};

const attack = {
  enter(p) {
    const K = p.K;
    const AT = p.atkCfg;
    p.queued = false;
    p.hitDone = false;
    const dir = readMove(K);
    const lockYaw = dir.mag > 0 ? Math.atan2(-dir.x, -dir.z) : p.yaw;
    const foe =
      nearestFoe(K, p, AT.lockRange, AT.lockCone, lockYaw) || nearestFoe(K, p, AT.lockRange * 0.6);
    if (foe) {
      p.lock = foe;
      p.yaw = Math.atan2(-(foe.position.x - p.position.x), -(foe.position.z - p.position.z));
      p.snapYaw = true;
    } else {
      p.lock = null;
      if (dir.mag > 0) p.yaw = lockYaw;
    }
    p.combo = K.game.time - p.comboAt < 1.2 ? p.combo + 1 : 1;
    p.comboAt = K.game.time;
    start(K, p, AT.role, { rate: AT.rate * (p.combo % 3 === 0 ? 1.1 : 1), fade: 0.06 });
    if (AT.sfx) sound(K, AT.sfx, p.position, { gain: 0.25, rate: 1.3, minGap: 0.05 });
  },
  update(p, dt, m) {
    const K = p.K;
    const AT = p.atkCfg;
    tickResources(K, p, dt);
    const span = tick(K, p, dt);
    const c = p.cue;
    if (!p.hitDone && crossed(c.from, span)) {
      p.hitDone = true;
      const bonus = p.combo % 3 === 0 ? AT.comboBonus : 1;
      const victims =
        K.combat?.sweep?.(p, {
          reach: Math.max(c.reach, AT.reach),
          arcDeg: AT.arcDeg,
          damage: AT.damage * bonus,
          knock: AT.knock,
          kind: AT.kind,
          ability: AT.id,
        }) ?? [];
      for (const v of victims) K.combat?.impact?.(p, v);
    }
    K.hero.useBinds(p);
    const remaining = (p.clip.len - p.clip.t) / p.clip.rate;
    const recovering = p.clip.t > c.to;
    if (edge(K, 'attack') && (remaining <= AT.buffer || recovering)) p.queued = true;
    if (recovering && edge(K, 'dodge') && dodgeReady(p)) return void m.go('dodge');
    const dir = readMove(K);
    if (p.clip.t < c.from && p.lock?.alive) {
      const l = p.lock.position;
      p.yaw = faceYaw(p.yaw, Math.atan2(-(l.x - p.position.x), -(l.z - p.position.z)), 12 * dt);
    }
    steer(p, dir, p.heroCfg.walk * AT.moveScale * dir.mag, dt);
    move(K, p, p.move.x, p.move.z, dt);
    if (done(K, p)) {
      if (p.queued) return void m.go('attack');
      m.go('locomotion');
    }
  },
};

/** Logic length of the dodge clip (anim secs / rig duration, else `dodge.len`). */
const dodgeLen = (K, p) => {
  const DG = p.heroCfg.dodge;
  const name = K.anim?.clip?.(p, DG.role) ?? DG.role;
  if (K.anim?.secs) return K.anim.secs(p, name) || DG.len;
  return p.rig?.duration?.(name) || DG.len;
};

const dodge = {
  enter(p) {
    const K = p.K;
    const DG = p.heroCfg.dodge;
    spendStamina(K, p, DG.cost);
    const dir = readMove(K);
    const d = dir.mag > 0 ? dir : { x: -Math.sin(p.yaw), z: -Math.cos(p.yaw) };
    const n = Math.hypot(d.x, d.z) || 1;
    p.roll = { x: d.x / n, z: d.z / n };
    p.yaw = Math.atan2(-p.roll.x, -p.roll.z);
    p.snapYaw = true;
    p.iframes = DG.iframes;
    p.queued = false;
    const len = dodgeLen(K, p);
    start(K, p, DG.role, { rate: len / DG.time });
    // The logic clock follows the roll time even when the anim table reports another length.
    if (!K.anim?.secs) p.clip.len = len;
    if (DG.sfx) sound(K, DG.sfx, p.position, { gain: 0.12, rate: 0.5, minGap: 0.1 });
    K.emit('hero:dodge', { p });
  },
  update(p, dt, m) {
    const K = p.K;
    const DG = p.heroCfg.dodge;
    tickResources(K, p, dt);
    p.iframes -= dt;
    tick(K, p, dt);
    const k = clamp(1.15 - (p.clip.t / p.clip.len) * 0.6, 0.4, 1.15);
    p.move.x = p.roll.x * DG.speed * k;
    p.move.z = p.roll.z * DG.speed * k;
    move(K, p, p.move.x, p.move.z, dt);
    const left = (p.clip.len - p.clip.t) / p.clip.rate;
    if (left <= DG.cancelAttack && edge(K, 'attack')) p.queued = true;
    if (done(K, p)) m.go(p.queued ? 'attack' : 'locomotion');
  },
};

const hit = {
  enter(p, m, info) {
    const K = p.K;
    const HT = p.heroCfg.hit;
    const heavy = info?.amount >= HT.heavyAt;
    play(K, p, heavy ? ['hit.heavy', 'hit.light'] : 'hit.light', {
      loop: false,
      restart: true,
      fade: 0.05,
    });
    p.staggerT = heavy ? HT.heavy : HT.light;
    p.queued = false;
  },
  update(p, dt, m) {
    const K = p.K;
    tickResources(K, p, dt);
    p.staggerT -= dt;
    p.move.x *= 0.8;
    p.move.z *= 0.8;
    move(K, p, p.move.x, p.move.z, dt);
    if (m.time > 0.18 && edge(K, 'dodge') && dodgeReady(p)) return void m.go('dodge');
    if (p.staggerT <= 0) m.go('locomotion');
  },
};

/** Dead heroes hold still (the machine is kept for the HUD and the death camera). */
const down = {
  update(p, dt) {
    idle(p.K, p, dt);
  },
};

export const HERO_DEF = {
  id: 'player',
  initial: 'locomotion',
  states: { locomotion, attack, dodge, hit, down },
};
