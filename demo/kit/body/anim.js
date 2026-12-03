import { clipSecs } from '../util/hooks.js';

/**
 * Kit module `anim` (contract §5.3): logical animation roles resolved to clip candidates
 * (first present on the rig wins; headless the first candidate), the logic clip clock
 * (`start`/`tick`/`done`/`crossed`, siege actor semantics verbatim) and visual playback
 * (`play`, siege `playClip`). Code refers to roles (`'idle'`, `'attack.slash'`, `'death'`);
 * an unknown role warns once and falls back to `idle`. Entities without an archetype `anim`
 * table use the role string as a raw clip name.
 */

/** Kit default clip lengths (s): siege CLIP_SECONDS plus walk/idle and the GDD motions. */
export const CLIP_SECS = Object.freeze({
  slash: 0.7,
  goblin_challenge: 2,
  biped_hit_light: 0.4,
  biped_hit_heavy: 0.7,
  biped_death_front: 1,
  biped_death_back: 1,
  biped_dodge_roll: 0.84,
  heavy_slash: 1.05,
  fuse_toss: 1,
  staff_cast: 0.85,
  channel_loop: 1.6,
  area_burst: 1,
  biped_walk: 1,
  biped_idle: 2,
  shield_bash: 1,
  thrust: 1,
  sweep: 1,
  cast_bolt: 1,
  lob: 1,
  pounce: 1,
  ground_slam: 1,
  club_swing: 1,
  cleave: 1,
  war_cry: 1,
  ram_swing: 1,
});

const NESTED = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const META_KEYS = new Set(['secs', 'rates']);

/** First candidate the rig has, else the first candidate (headless / missing motion). */
const pick = (rig, cand) => {
  const list = [].concat(cand ?? []);
  if (rig?.has) for (const name of list) if (rig.has(name)) return name;
  return list[0] ?? null;
};

/**
 * Resolves an archetype `anim` table against a rig: `{ [role]: clipName | clipName[] }`.
 * Nested roles flatten to `'attack.slash'`; a list of lists (death variants) resolves each
 * variant separately to an array (logic keeps every variant; play tries them in order).
 */
export const resolveRoles = (rig, anim = {}) => {
  const out = {};
  const walk = (obj, prefix) => {
    for (const [key, v] of Object.entries(obj || {})) {
      if (!prefix && META_KEYS.has(key)) continue;
      const role = prefix ? `${prefix}.${key}` : key;
      if (NESTED(v)) walk(v, role);
      else if (Array.isArray(v) && v.some(Array.isArray)) out[role] = v.map((x) => pick(rig, x));
      else out[role] = pick(rig, v);
    }
  };
  walk(anim, '');
  return out;
};

export const crossed = (at, [a, b]) => at > a && at <= b;

export const createAnim = (K) => {
  const cache = new Map();
  const warned = new Set();

  const specOf = (e) => e?.unit?.spec?.anim ?? null;

  const rolesOf = (e) => {
    const anim = specOf(e);
    if (!anim) return null;
    const key = `${e.unit.arch}|${e.unit.model}|${e.rig?.has ? 1 : 0}`;
    let hit = cache.get(key);
    if (!hit) {
      hit = resolveRoles(e.rig, anim);
      cache.set(key, hit);
    }
    return hit;
  };

  /** Resolved clip name (or variant list for `death`) of `role`; raw name without anim. */
  const resolve = (e, role) => {
    const roles = rolesOf(e);
    if (!roles) return role;
    if (Object.hasOwn(roles, role)) return roles[role];
    const id = `${e.unit.arch}:${role}`;
    if (!warned.has(id)) {
      warned.add(id);
      console.warn(`[kit] anim role ${role} missing on archetype ${e.unit.arch}`);
    }
    return Object.hasOwn(roles, 'idle') ? roles.idle : role;
  };

  /** Single clip name of `role` (the first variant of a variant list). */
  const clip = (e, role) => {
    const r = resolve(e, role);
    return Array.isArray(r) ? (r[0] ?? null) : r;
  };

  const secsOf = (e, name) => clipSecs(e.rig, name, specOf(e)?.secs, CLIP_SECS);

  /** Siege `playClip`: plays the first raw clip name the rig has; returns it or null. */
  const playRaw = (e, names, opts) => {
    const list = Array.isArray(names) ? names : [names];
    if (!e?.rig?.play) return null;
    for (const name of list) if (name && e.rig.play(name, opts)) return name;
    return null;
  };

  /** Visual only: plays the first present clip of one or several roles. */
  const play = (e, roles, opts) => {
    const names = [];
    for (const role of [].concat(roles)) names.push(...[].concat(resolve(e, role)));
    return playRaw(e, names, opts);
  };

  /** Logic clip clock on `role` (siege `startClip`), also played visually. */
  const start = (e, role, { rate, loop = false, fade = 0.12 } = {}) => {
    const name = clip(e, role);
    const r = rate ?? specOf(e)?.rates?.[role] ?? 1;
    e.clip = { name, role, t: 0, rate: r, len: secsOf(e, name) };
    playRaw(e, name, { loop, rate: r, restart: true, fade });
    return e.clip;
  };

  /** Advances the logic clip; returns `[prevT, curT]` in clip seconds. */
  const tick = (e, dt) => {
    const c = e.clip;
    if (!c) return [0, 0];
    const prev = c.t;
    c.t += dt * c.rate;
    return [prev, c.t];
  };

  const done = (e) => !e.clip || e.clip.t >= e.clip.len;

  return {
    resolve,
    roles: rolesOf,
    clip,
    secs: secsOf,
    start,
    play,
    playRaw,
    tick,
    done,
    crossed,
    has: (e, role) => Boolean(rolesOf(e) && Object.hasOwn(rolesOf(e), role)),
  };
};

/** Kit module `anim`. */
export default {
  id: 'anim',
  needs: ['units'],
  install: (K) => createAnim(K),
};
