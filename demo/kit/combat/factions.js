import { flatDist, offFacingDeg } from '../util/math.js';
import { list, map, obj, opt, str } from '../schema.js';

/**
 * Kit module `factions` (contract §6.2): a hostility matrix over faction names, `isFoe`,
 * id-ordered live foe lists (cached per step and store version) and siege `nearestFoe`
 * (same scoring and tie order: the later of equal distances wins, as siege did).
 *
 * Table `factions: { relations: { horde: ['defenders'] }, oneWay: ['a>b'] }`. Relations are
 * mutual unless listed in `oneWay` as `'a>b'` (a hates b, b does not hate a). Without a
 * table: `{ horde: ['defenders'], defenders: ['horde'] }`.
 */

export const DEFAULT_RELATIONS = Object.freeze({ horde: ['defenders'], defenders: ['horde'] });

export const FACTIONS_SCHEMA = obj({
  relations: opt(map(list(str()))),
  oneWay: opt(list(str())),
});

/** Builds `Map<faction, Set<hostileFaction>>` and the ordered faction list. */
export const buildMatrix = (cfg = {}) => {
  const relations = cfg?.relations ?? DEFAULT_RELATIONS;
  const oneWay = new Set(cfg?.oneWay ?? []);
  const hostile = new Map();
  const order = [];
  const note = (f) => {
    if (!hostile.has(f)) {
      hostile.set(f, new Set());
      order.push(f);
    }
    return hostile.get(f);
  };
  for (const [a, foes] of Object.entries(relations)) {
    note(a);
    for (const b of foes) {
      note(a).add(b);
      if (!oneWay.has(`${a}>${b}`)) note(b).add(a);
    }
  }
  return { hostile, order };
};

export const createFactions = (K, cfg) => {
  const { hostile, order } = buildMatrix(cfg);
  const cache = new Map();
  let stamp = '';
  const EMPTY = Object.freeze([]);

  const isFoe = (a, b) => Boolean(a && b && hostile.get(a.faction)?.has(b.faction));

  /** Live units of `faction` in id order (cached per frame and store version). */
  const members = (faction) => {
    const s = `${K.game.frame}:${K.store.version}`;
    if (s !== stamp) {
      cache.clear();
      stamp = s;
    }
    const key = `=${faction}`;
    let hit = cache.get(key);
    if (!hit) {
      hit = K.store.with('unit').filter((u) => u.faction === faction && u.alive);
      cache.set(key, hit);
    }
    return hit;
  };

  /** Live foes of `e` in id order (cached per frame and store version). */
  const foes = (e) => {
    const set = hostile.get(e?.faction);
    if (!set || set.size === 0) return EMPTY;
    const s = `${K.game.frame}:${K.store.version}`;
    if (s !== stamp) {
      cache.clear();
      stamp = s;
    }
    const key = `!${e.faction}`;
    let hit = cache.get(key);
    if (!hit) {
      hit = K.store.with('unit').filter((u) => set.has(u.faction) && u.alive);
      cache.set(key, hit);
    }
    return hit;
  };

  /** Siege `nearestFoe`: nearest live foe within `range` (minus radius), optional cone. */
  const nearestFoe = (e, range, coneDeg = 360, yaw = e.yaw) => {
    let best = null;
    let bestD = range;
    for (const f of foes(e)) {
      if (f.dead) continue;
      const d = flatDist(e.position, f.position) - (f.radius ?? 0.3);
      if (d > bestD) continue;
      if (coneDeg < 360) {
        const off = offFacingDeg(yaw, f.position.x - e.position.x, f.position.z - e.position.z);
        if (off > coneDeg / 2) continue;
      }
      bestD = d;
      best = f;
    }
    return best;
  };

  /** Live same-faction units within `r` (flat) of `e`, excluding `e`, in id order. */
  const allies = (e, r, out = []) => {
    out.length = 0;
    for (const u of members(e.faction)) {
      if (u === e || u.dead) continue;
      if (flatDist(e.position, u.position) <= r) out.push(u);
    }
    return out;
  };

  return {
    isFoe,
    foes,
    members,
    nearestFoe,
    allies,
    /** Faction names in table order (blast default order). */
    order: () => order.slice(),
    hostileTo: (faction) => [...(hostile.get(faction) ?? [])],
  };
};

/** Kit module `factions`. */
export default {
  id: 'factions',
  needs: ['units'],
  tables: ['factions'],
  schema: { factions: FACTIONS_SCHEMA },
  install: (K, cfg) => createFactions(K, cfg),
};
