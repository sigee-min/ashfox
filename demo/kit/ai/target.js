import { flatDist } from '../util/math.js';
import { foesOf, live } from './act.js';

/**
 * Target choice and barrier-aware goals shared by the brains (contract §6.3 `ai/target`):
 * `pick` (distance-weighted, player preference, wrong-side penalty, priority tags, attack
 * tokens), the token ledger that keeps melee contacts fair, `leash`, the brain's home and
 * thin wrappers over the `portals` module's crossing goals (`breachGoal` for attackers,
 * `crossGoal` for guards).
 */

/** The barrier a brain respects: `cfg.barrier` (id), else the first layout barrier. */
export const barrierOf = (K, cfg = {}) => {
  const bars = K.L?.barriers ?? {};
  if (cfg.barrier === false) return null;
  const id = typeof cfg.barrier === 'string' ? cfg.barrier : Object.keys(bars)[0];
  return id ? (bars[id] ?? null) : null;
};

/**
 * True when `p` stands on the barrier's outside (siege: `p.z > lineZ`). The crossing maths
 * has one implementation, `world/portals.js`; the brains reach it through these wrappers.
 */
export const isOutside = (K, B, p) => Boolean(B) && K.portals.isOutside(B.name, p);

export const sameSide = (K, B, a, b) => isOutside(K, B, a) === isOutside(K, B, b);

/** Siege horde `breachGoal`: `K.portals.crossGoal` (line up on an opening, go through). */
export const breachGoal = (K, B, e) => K.portals.crossGoal(e, B.name);

/** Siege allies `crossGoal`: `K.portals.gateGoal` (walk to the gate, step through). */
export const crossGoal = (K, B, p) => K.portals.gateGoal(p, B.name);

/** Point 5 m along the barrier's outward normal from `p` (the "face the warren" look). */
export const outward = (B, p) => {
  if (!B) return { x: p.x, z: p.z + 5 };
  const s = 5 * B.outside;
  return B.axis === 'x' ? { x: p.x + s, z: p.z } : { x: p.x, z: p.z + s };
};

/** Home of a guarding unit: squad slot, ordered goal, else its spawn post. */
export const homeOf = (e) => e.order ?? e.member?.slot ?? e.post;

/** True when `p` is farther than `r` from `home` (leash). */
export const leash = (e, home, r) => Boolean(home && flatDist(e.position, home) > r);

/**
 * Attack tokens: how many attackers are mid-swing on a target. Taken on attack enter,
 * freed on exit, death and despawn; counts equal a live scan of attacking brains.
 */
export const createTokens = () => {
  const byTarget = new Map();
  const held = new Map();
  const free = (e) => {
    const t = held.get(e);
    if (t === undefined) return;
    held.delete(e);
    const set = byTarget.get(t);
    set?.delete(e);
    if (set && set.size === 0) byTarget.delete(t);
  };
  return {
    take: (target, e) => {
      if (!target) return false;
      free(e);
      if (!byTarget.has(target)) byTarget.set(target, new Set());
      byTarget.get(target).add(e);
      held.set(e, target);
      return true;
    },
    free,
    count: (target) => byTarget.get(target)?.size ?? 0,
    clear: () => {
      byTarget.clear();
      held.clear();
    },
  };
};

/**
 * Distance-weighted target choice (siege `pickTarget` with defaults): foes beyond `aggro`
 * are ignored, a foe on the other side of the barrier costs `sidePenalty`, the player
 * within `prefer.player.within` gains `prefer.player.bonus`, priority tags gain
 * `priorityBonus`, and a target already holding `tokens` attackers costs `tokenPenalty`.
 */
export const pick = (K, e, opts = {}) => {
  const {
    aggro = 16,
    prefer = null,
    sidePenalty = 6,
    barrier = null,
    priorityTags = null,
    priorityBonus = 3,
    tokens = null,
    tokenPenalty = 2,
    from = e.position,
  } = opts;
  const within = prefer?.player?.within ?? 0;
  const bonus = prefer?.player?.bonus ?? 4;
  let best = null;
  let bestScore = aggro;
  const side = barrier ? isOutside(K, barrier, from) : false;
  for (const f of foesOf(K, e)) {
    if (f.dead) continue;
    const d = flatDist(from, f.position);
    if (d > aggro) continue;
    const blocked = barrier ? side !== isOutside(K, barrier, f.position) : false;
    let score = d + (blocked ? sidePenalty : 0);
    if (f.isPlayer && d < within) score -= bonus;
    if (priorityTags) for (const t of priorityTags) if (f.tags?.has?.(t)) score -= priorityBonus;
    if (tokens && tokens.max > 0 && tokens.ledger.count(f) >= tokens.max && !f.isPlayer)
      score += tokenPenalty;
    if (score < bestScore) {
      bestScore = score;
      best = f;
    }
  }
  return best;
};

/** True while `t` is a live, non-dead entity. */
export const valid = (t) => live(t);
