import { flatDist } from '../util/math.js';
import { interest, nearestFoe, play, shake } from '../ai/act.js';
import { groundY } from './aim.js';

/**
 * Built-in ability executors (contract §6.3): `fn(K, caster, ability, ctx) → true | reason`.
 * `ctx = { id, target, at, by }`. Reasons are short strings (`'noTarget'`, `'noAlly'`,
 * `'range'`, `'state'`). Nothing here draws random numbers except through the owning
 * modules (`fx` rates on the `fx` stream).
 */

/** Plays an ability fx value: a vfx id, a `{ vfx, sound|sfx, gain, rate, scale, minGap,
 * interest }` entry or a list of entries (played in order). */
export const fxCue = (K, v, at, e = null) => {
  if (!v || !at) return;
  if (Array.isArray(v)) {
    for (const x of v) fxCue(K, x, at, e);
    return;
  }
  if (typeof v === 'string') {
    K.fx?.vfx?.(v, at, {});
    return;
  }
  if (v.vfx) K.fx?.vfx?.(v.vfx, at, v.scale ? { scale: v.scale } : {});
  const snd = v.sound ?? v.sfx;
  if (snd) {
    const opts = { gain: v.gain ?? 0.6, rate: v.rate ?? 1 };
    if (v.minGap !== undefined) opts.minGap = v.minGap;
    K.fx?.sound?.(snd, at, opts);
  }
  const it = v.interest;
  if (it) {
    const w = typeof it === 'number' ? it : (it.w ?? 0.5);
    interest(K, it.kind ?? 'ability', at, w, e, it.ttl ?? 3);
  }
};

const posOf = (ctx, e) => ctx.at ?? ctx.target?.position ?? e.position;

/** Same-faction live units within `r` of `e` (id order), including `e`. */
const alliesAround = (K, e, r) => {
  const out = [e];
  if (K.factions?.allies) return out.concat(K.factions.allies(e, r));
  for (const u of K.store.with('unit')) {
    if (u !== e && !u.dead && u.faction === e.faction && flatDist(u.position, e.position) <= r)
      out.push(u);
  }
  return out;
};

const applyStatus = (K, list, st, src) => {
  if (!st?.id) return;
  for (const a of list) {
    if (!a.dead) K.status?.apply?.(a, st.id, { dur: st.dur, stacks: st.stacks ?? 1, src });
  }
};

const release = (K, e, ab, ctx, at, extra = {}) => {
  K.emit('ability:release', { e, id: ctx.id, at, ...extra });
};

/** `melee`: one cue-less sweep in front (scripted or AI one-shot strikes). */
const melee = (K, e, ab, ctx) => {
  const cue = ab.cue || {};
  if (ab.role) play(K, e, ab.role, { loop: false, restart: true });
  const victims =
    K.combat?.sweep?.(e, {
      reach: cue.reach ?? 1.8,
      arcDeg: cue.arcDeg ?? 110,
      damage: ab.damage ?? cue.damage ?? 10,
      knock: ab.knock ?? cue.knockback ?? 1.6,
      kind: ab.kind ?? 'melee',
      ability: ctx.id,
    }) ?? [];
  for (const v of victims) K.combat?.impact?.(e, v);
  fxCue(K, ab.fx?.impact, e.position, e);
  release(K, e, ab, ctx, e.position, { hits: victims.length });
  return true;
};

/** `dodge`: the hero roll (stamina is checked by the cost); others refuse. */
const dodge = (K, e) => {
  const m = e.machine;
  if (!e.isPlayer || !m?.is) return 'state';
  if (!m.is('locomotion', 'attack', 'hit')) return 'state';
  m.go('dodge');
  return true;
};

/** `projectile`: `count` shots of `shot` at the target (leading) or a point. */
const projectile = (K, e, ab, ctx) => {
  const t = ctx.target ?? (ab.targets === 'point' ? null : e.target);
  const at = ctx.at ?? null;
  if (!t && !at) return 'noTarget';
  const muzzle = [e.position.x, e.position.y + 1.6, e.position.z];
  const n = ab.count ?? 1;
  const rng = K.rng('ai');
  for (let i = 0; i < n; i += 1) {
    const spread = i === 0 ? 0 : (ab.spreadDeg ?? 4) * rng.spread(1);
    const aim = t
      ? { target: i === 0 ? t : rotated(e, t, spread), lead: true }
      : { at: [at.x, at.y ?? e.position.y, at.z] };
    K.shots?.fire?.(ab.shot, e, muzzle, aim, { ability: ctx.id });
  }
  release(K, e, ab, ctx, t?.position ?? at);
  return true;
};

const rotated = (e, t, deg) => {
  const a = (deg * Math.PI) / 180;
  const dx = t.position.x - e.position.x;
  const dz = t.position.z - e.position.z;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return {
    position: {
      x: e.position.x + dx * c - dz * s,
      y: t.position.y,
      z: e.position.z + dx * s + dz * c,
    },
    velocity: t.velocity,
  };
};

/**
 * `aoe`: siege `smite` generalised: a blast at the point (+0.5 m), hostile factions of the
 * credited unit (`ctx.by`, else the caster), the impact cues, interest and a camera shake
 * scaled by the player's distance.
 */
const aoe = (K, e, ab, ctx) => {
  const at = posOf(ctx, e);
  const by = ctx.by ?? e;
  const factions = K.factions?.hostileTo?.(by.faction);
  const opts = {
    radius: ab.radius ?? 4,
    damage: ab.damage ?? 0,
    from: by,
    impulse: ab.impulse ?? 6,
    falloff: ab.falloff ?? 0.35,
    ability: ctx.id,
  };
  if (factions) opts.factions = factions;
  if (ab.propDamage) opts.propDamage = ab.propDamage;
  if (ab.propTag) opts.propTag = ab.propTag;
  if (ab.status) opts.status = ab.status;
  const y = Number.isFinite(at.y) ? at.y : e.position.y;
  const hit = K.combat?.blast?.([at.x, y + 0.5, at.z], opts) ?? 0;
  fxCue(K, ab.fx?.impact ?? ab.fx?.release, at, e);
  interest(K, 'burst', at, 1, null, 4);
  const p = K.units?.player;
  const near = p && !p.dead ? flatDist(p.position, at) : 99;
  shake(K, near < 25 ? 0.45 : 0.2);
  release(K, e, ab, ctx, at, { hit });
  return true;
};

/** `aura` (rally): heal and apply `status` to allies (and self) within `radius`. */
const aura = (K, e, ab, ctx) => {
  const list = alliesAround(K, e, ab.radius ?? 10);
  if (ab.heal) for (const a of list) K.health?.heal?.(a, ab.heal, e);
  applyStatus(K, list, ab.status, e);
  fxCue(K, ab.fx?.release, e.position, e);
  release(K, e, ab, ctx, e.position, { count: list.length });
  return true;
};

/** `buff`: `status` on self (`targets: 'self'`), the target, or allies within `radius`. */
const buff = (K, e, ab, ctx) => {
  let list;
  if (ab.targets === 'self') list = [e];
  else if (ctx.target && ab.targets === 'ally') list = [ctx.target];
  else list = alliesAround(K, e, ab.radius ?? 8);
  applyStatus(K, list, ab.status, e);
  fxCue(K, ab.fx?.release, e.position, e);
  release(K, e, ab, ctx, e.position, { count: list.length });
  return true;
};

/** `heal`: the target, else the most hurt ally (ties → lower id) within `radius`. */
const heal = (K, e, ab, ctx) => {
  let who = ctx.target ?? null;
  if (!who) {
    let f = 1;
    for (const a of alliesAround(K, e, ab.radius ?? 8)) {
      const r = a.maxHp > 0 ? a.hp / a.maxHp : 1;
      if (r < f) {
        f = r;
        who = a;
      }
    }
  }
  if (!who) return 'noTarget';
  const n = K.health?.heal?.(who, ab.heal ?? ab.damage ?? 20, e) ?? 0;
  fxCue(K, ab.fx?.release, who.position, e);
  release(K, e, ab, ctx, who.position, { amount: n });
  return true;
};

/** `leap` (pounce): a knockback-driven jump at the target, then a strike on landing. */
const leap = (K, e, ab, ctx) => {
  const t = ctx.target ?? e.target ?? nearestFoe(K, e, (ab.range?.[1] ?? ab.range) || 7);
  if (!t || t.dead) return 'noTarget';
  const [lo, hi] = Array.isArray(ab.range) ? ab.range : [0, ab.range ?? 7];
  const dx = t.position.x - e.position.x;
  const dz = t.position.z - e.position.z;
  const d = Math.hypot(dx, dz);
  if (d < lo || d > hi) return 'range';
  // Knockback decays as exp(-7t): an impulse of 7·s covers s metres.
  const s = Math.max(0, d - (t.radius ?? 0.3) - 0.6);
  if (K.body?.knock) K.body.knock(e, (dx / d) * 7 * s, (dz / d) * 7 * s);
  else if (e.knock) {
    e.knock.x += (dx / d) * 7 * s;
    e.knock.z += (dz / d) * 7 * s;
  }
  e.yaw = Math.atan2(-dx, -dz);
  if (ab.role) play(K, e, ab.role, { loop: false, restart: true });
  K.game.after(ab.windup ?? 0.3, () => {
    if (!e.alive || e.dead) return;
    const victims =
      K.combat?.sweep?.(e, {
        reach: ab.cue?.reach ?? 1.8,
        arcDeg: ab.cue?.arcDeg ?? 120,
        damage: ab.damage ?? 15,
        knock: ab.knock ?? 3,
        kind: ab.kind ?? 'melee',
        ability: ctx.id,
      }) ?? [];
    for (const v of victims) K.combat?.impact?.(e, v);
    release(K, e, ab, ctx, e.position, { hits: victims.length });
  });
  return true;
};

/**
 * `delegate` (siege "call the mage"): the nearest free ally of archetype `delegate.arch`
 * is ordered into state `delegate.order` at the aim point (camera aim for the hero),
 * clamped to `maxRange` from that ally. The point carries `by` (the credited caster).
 */
const delegate = (K, e, ab, ctx) => {
  const { arch, order } = ab.delegate || {};
  let ally = null;
  let best = Infinity;
  for (const u of K.store.with('unit')) {
    if (u === e || u.faction !== e.faction) continue;
    if (u.unit?.arch !== arch && u.kind !== arch) continue;
    if (!(K.ai?.free ? K.ai.free(u) : u.alive && !u.dead)) continue;
    const d = flatDist(u.position, e.position);
    if (d < best) {
      best = d;
      ally = u;
    }
  }
  if (!ally) return 'noAlly';
  const src = ctx.at ?? (ab.aim === 'camera' || e.isPlayer ? K.hero?.aim?.() : null);
  const at = src ? { x: src.x, y: src.y, z: src.z } : { ...ally.position };
  const max = ab.maxRange ?? Infinity;
  const dx = at.x - ally.position.x;
  const dz = at.z - ally.position.z;
  const d = Math.hypot(dx, dz);
  if (d > max) {
    at.x = ally.position.x + (dx / d) * max;
    at.z = ally.position.z + (dz / d) * max;
    at.y = groundY(K, at.x, at.z, at.y);
  }
  at.by = ctx.by ?? e;
  if (!ally.machine?.go) return 'noAlly';
  ally.machine.go(order, at);
  return true;
};

/** `command`: opens the command radial (`ui:radial` intent). */
const command = (K, e, ab, ctx) => {
  K.intent('ui:radial', { by: e, id: ctx.id });
  return true;
};

/** `summon`: spawns `summon.count` units of `summon.arch` in a ring around the caster. */
const summon = (K, e, ab, ctx) => {
  const s = ab.summon;
  if (!s?.arch || !K.units?.spawn) return 'state';
  const n = s.count ?? 1;
  const r = s.spread ?? 1.6;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const a = e.yaw + (i / n) * Math.PI * 2;
    const at = { x: e.position.x - Math.sin(a) * r, z: e.position.z - Math.cos(a) * r, yaw: e.yaw };
    out.push(K.units.spawn(s.arch, at, { faction: e.faction }));
  }
  fxCue(K, ab.fx?.release, e.position, e);
  release(K, e, ab, ctx, e.position, { units: out });
  return true;
};

export const EXECUTORS = Object.freeze({
  melee,
  dodge,
  projectile,
  aoe,
  aura,
  buff,
  heal,
  leap,
  delegate,
  command,
  summon,
});
