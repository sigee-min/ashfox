import { createRig } from '../../../platform/actors.js';
import { CLIP_SECONDS } from './tune.js';

/** Small math, asset and presentation helpers shared by the siege modules. */

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const flatDist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
/** Yaw that faces an Ashfox character (authored facing -Z) along (dx, dz). */
export const yawTo = (dx, dz) => Math.atan2(-dx, -dz);
/** Yaw that points a +Z-authored VFX along (dx, dz). */
export const vfxYaw = (dx, dz) => Math.atan2(dx, dz);
export const toArr = (p, dy = 0) => [p.x, (finite(p.y) ? p.y : 0) + dy, p.z];
export const finite = (v) => typeof v === 'number' && Number.isFinite(v);

const EMPTY_HOOKS = Object.freeze({ capsule: null, hitzones: [], cues: [], meta: {}, anchors: {} });

/** Resolves a world anchor from `ctx.anchors` (function, Map or object), else the fallback. */
export const anchorOf = (anchors, name, fallback) => {
  try {
    let hit = null;
    if (typeof anchors === 'function') hit = anchors.get ? anchors.get(name) : anchors(name);
    else if (anchors?.get) hit = anchors.get(name);
    else if (anchors) hit = anchors[name];
    if (hit && finite(hit.x) && finite(hit.z)) return { ...fallback, ...hit };
  } catch {
    // Missing anchor: the synthetic fallback keeps the game playable.
  }
  return { ...fallback };
};

/** Terrain height at (x, z): sampler first, then a physics ray, then the layout base. */
export const groundAt = (S, x, z) => {
  const h = S.ctx.sampleHeight?.(x, z);
  if (finite(h)) return h;
  const g = S.physics.groundHeight(x, z);
  return finite(g) ? g : (S.layout?.baseY ?? 0);
};

export const templateOf = (S, kind, id) => {
  const assets = S.ctx.assets;
  if (!assets?.template) return null;
  if (assets.has && !assets.has(kind, id)) return null;
  return assets.template(kind, id) || null;
};

export const hooksOf = (S, id) => templateOf(S, 'models', id)?.hooks || EMPTY_HOOKS;

/** Builds a rig for a model id (an empty group when the template is missing) and shows it. */
export const makeRig = (S, id, { shadows = true } = {}) => {
  const rig = createRig(templateOf(S, 'models', id), { castShadow: shadows });
  rig.object.name = `game_${id}`;
  S.graphics.add(rig.object, { shadows });
  return rig;
};

/** Reads a CombatStateMeta-style number from compiled hook meta (`aggro_range`, ...). */
export const metaNumber = (hooks, pattern, fallback) => {
  for (const props of Object.values(hooks?.meta || {})) {
    for (const [key, value] of Object.entries(props || {})) {
      if (pattern.test(key) && finite(Number(value))) return Number(value);
    }
  }
  return fallback;
};

/** First ProjectileMuzzle anchor props of a model, or null. */
export const muzzleOf = (hooks) => {
  for (const a of Object.values(hooks?.anchors || {})) {
    if (/ProjectileMuzzle/i.test(a?.schema || '')) return a.props || {};
  }
  return null;
};

/** Normalised HitboxArc cue for `clip`, falling back to the given numbers. */
export const cueOf = (hooks, clip, fallback) => {
  const cue = (hooks?.cues || []).find((c) => c?.clip === clip);
  const props = cue?.props || {};
  const reach = finite(cue?.reach) ? cue.reach : finite(props.reach) ? props.reach / 16 : null;
  return {
    clip,
    from: finite(cue?.from) ? cue.from : fallback.from,
    damage: finite(props.damage) ? props.damage : fallback.damage,
    arcDeg: finite(props.arc_deg) ? props.arc_deg : finite(props.arc) ? props.arc : fallback.arcDeg,
    knockback: finite(props.knockback) ? props.knockback : (fallback.knockback ?? 0.4),
    reach: reach ?? fallback.reach,
    compiled: Boolean(cue),
  };
};

/** Clip length from the rig, else the known authored length, else 1 s. */
export const clipSeconds = (rig, name) => rig?.duration?.(name) || CLIP_SECONDS[name] || 1;

export const interest = (S, kind, position, weight, entity = null, ttl = 3) => {
  S.game.emit('interest', { position: toArr(position), weight, kind, entity, ttl });
};

export const sound = (S, id, position, { gain = 0.6, rate = 1, minGap = 0.08 } = {}) => {
  S.audio.play(id, { gain, rate, minGap, at: position ? toArr(position) : null });
};

export const vfx = (S, id, position, opts = {}) =>
  S.graphics.spawnVfx(id, { ...opts, position: toArr(position, opts.lift ?? 0.05) });

/**
 * A looping effect that stops after `seconds`. Its handle is tracked in `S.loops` so the
 * siege can stop it on teardown (sim timers die with the game; the graphics pool does not).
 */
export const loopVfx = (S, id, position, seconds, opts = {}) => {
  const h = vfx(S, id, position, { ...opts, loop: true });
  if (!h) return h;
  S.loops?.add(h);
  S.game.after(seconds, () => {
    h.stop?.();
    S.loops?.delete(h);
  });
  return h;
};

/**
 * Low-angle ballistic launch from `from` to `to` ([x,y,z]) at `speed` under gravity `g`.
 * Returns `{ v:[x,y,z], t }` or null when out of range.
 */
export const solveBallistic = (from, to, speed, g, high = false) => {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const d = Math.hypot(dx, dz);
  if (d < 1e-3) return null;
  const v2 = speed * speed;
  const disc = v2 * v2 - g * (g * d * d + 2 * dy * v2);
  if (disc < 0) return null;
  const angle = Math.atan((v2 + (high ? 1 : -1) * Math.sqrt(disc)) / (g * d));
  const vh = speed * Math.cos(angle);
  return { v: [(dx / d) * vh, speed * Math.sin(angle), (dz / d) * vh], t: d / vh };
};

/** Ballistic solve that leads a moving target (`velocity` {x,z}) over two iterations. */
export const solveLead = (from, target, aimY, speed, g, high = false) => {
  let aim = [target.position.x, target.position.y + aimY, target.position.z];
  let sol = solveBallistic(from, aim, speed, g, high);
  for (let i = 0; i < 2 && sol; i += 1) {
    const v = target.velocity || { x: 0, z: 0 };
    const t = sol.t;
    aim = [target.position.x + v.x * t, target.position.y + aimY, target.position.z + v.z * t];
    sol = solveBallistic(from, aim, speed, g, high) || sol;
  }
  return sol;
};

/** Height of a ballistic shot `sol` launched at `from` when it has covered `dist` metres. */
export const arcHeightAt = (from, sol, dist, g) => {
  const vh = Math.hypot(sol.v[0], sol.v[2]) || 1;
  const t = dist / vh;
  return from[1] + sol.v[1] * t - 0.5 * g * t * t;
};

const HUD_METHODS = ['update', 'toast', 'hitMarker', 'damageFlash', 'showMenu', 'kill', 'onAction'];

/** The session HUD, or a null object with the same methods (headless runs, older hosts). */
export const safeHud = (hud) => {
  const out = {};
  for (const name of HUD_METHODS) {
    out[name] = (...args) => {
      const fn = hud?.[name];
      return typeof fn === 'function' ? fn.apply(hud, args) : undefined;
    };
  }
  return out;
};

/** Fills `{n}`-style placeholders. */
export const fmt = (text, vars = {}) =>
  String(text ?? '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));

/** Forward unit vector (x, z) of a -Z-authored character at `yaw`. */
export const forwardOf = (yaw) => ({ x: -Math.sin(yaw), z: -Math.cos(yaw) });

/** Unsigned angle between the facing of `yaw` and the direction (dx, dz), in degrees. */
export const offFacingDeg = (yaw, dx, dz) => {
  const f = forwardOf(yaw);
  const len = Math.hypot(dx, dz) || 1;
  const dot = clamp((f.x * dx + f.z * dz) / len, -1, 1);
  return (Math.acos(dot) * 180) / Math.PI;
};
