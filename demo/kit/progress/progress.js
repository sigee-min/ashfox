import { enumOf, map, num, obj, opt, ref, str } from '../schema.js';
import { finite } from '../util/math.js';

/**
 * Progress (contract §6.4): veterancy and captain perks. `promote()` (the dawn action) gives
 * every surviving company one rank up to `economy.veteran.maxRank`; each rank applies one
 * stack of the permanent status `veteran` (when the status module and the `veteran` status
 * exist). `perk(id)` grants a `perks` entry once: `maxHp` multiplies the target's max and
 * current hp at once; every other status key is kept as a permanent multiplier read with
 * `mod(e, key)` (loot reads `magnet`); `ability` + `cooldown` scale that ability's cooldown
 * (`cooldown(e, abilityId)`, read by abilities). Emits `progress:rank {company, rank}` and
 * `progress:perk {id}`.
 */

export const PERKS_SCHEMA = map(
  obj({
    cost: num(0, { min: 0 }),
    nameKey: opt(ref('strings')),
    status: opt(map(num())),
    target: opt(enumOf(['player', 'allies', 'all'])),
    ability: opt(str()),
    cooldown: opt(num(undefined, { min: 0 })),
  }),
);

export const createProgress = (K, cfg = {}) => {
  const owned = [];
  const mods = { player: {}, allies: {} };
  const cooldowns = {};
  const perks = () => cfg.perks ?? K.T.perks ?? {};
  const maxRank = () => K.T.economy?.veteran?.maxRank ?? 3;

  const isAlly = (e) => {
    const p = K.units?.player;
    return Boolean(e && p && !e.isPlayer && e.faction === p.faction);
  };

  const scaleHp = (e, k) => {
    if (!e || !finite(e.maxHp)) return;
    e.maxHp = Math.round(e.maxHp * k);
    if (finite(e.hp) && !e.dead) e.hp = Math.min(e.maxHp, e.hp * k);
  };

  const targetsOf = (target) => {
    const p = K.units?.player;
    const out = [];
    if (target !== 'allies' && p) out.push(p);
    if (target === 'allies' || target === 'all') {
      for (const e of K.store.with('unit')) if (isAlly(e)) out.push(e);
    }
    return out;
  };

  const perk = (id) => {
    const def = perks()[id];
    if (!def || owned.includes(id)) return false;
    owned.push(id);
    const target = def.target ?? 'player';
    for (const [key, v] of Object.entries(def.status || {})) {
      if (key === 'maxHp') for (const e of targetsOf(target)) scaleHp(e, v);
      else {
        for (const who of target === 'all' ? ['player', 'allies'] : [target]) {
          mods[who][key] = (mods[who][key] ?? 1) * v;
        }
      }
    }
    if (def.ability && finite(def.cooldown)) {
      cooldowns[def.ability] = (cooldowns[def.ability] ?? 1) * def.cooldown;
    }
    K.emit('progress:perk', { id });
    return true;
  };

  const promote = () => {
    const out = [];
    const veteran = Boolean(K.T.status?.veteran) && typeof K.status?.apply === 'function';
    for (const c of K.squads?.list?.() ?? []) {
      if ((c.rank ?? 0) >= maxRank()) continue;
      const rank = (c.rank ?? 0) + 1;
      K.squads.setRank(c, rank);
      if (veteran) {
        for (const e of c.members) {
          if (e.alive !== false && !e.dead) K.status.apply(e, 'veteran', { stacks: 1, src: c });
        }
      }
      K.emit('progress:rank', { company: c, rank });
      out.push(c);
    }
    return out;
  };

  return {
    promote,
    perk,
    has: (id) => owned.includes(id),
    owned: () => owned.slice(),
    /** Permanent perk multiplier `key` for `e` (1 when none). */
    mod: (e, key) => {
      if (e?.isPlayer) return mods.player[key] ?? 1;
      return isAlly(e) ? (mods.allies[key] ?? 1) : 1;
    },
    /** Perk cooldown factor for `abilityId` on `e` (perks apply to the player only). */
    cooldown: (e, abilityId) => (e?.isPlayer ? (cooldowns[abilityId] ?? 1) : 1),
    get maxRank() {
      return maxRank();
    },
  };
};

/** Kit module `progress`. */
export default {
  id: 'progress',
  needs: ['units'],
  after: ['squads', 'status'],
  tables: ['perks'],
  schema: { perks: PERKS_SCHEMA },
  install: (K, perks) => createProgress(K, { perks }),
};
