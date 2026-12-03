import { createRng } from '../../platform/rng.js';
import { any, int, list, map, num, obj, opt, ref, str } from '../schema.js';

/**
 * Shop (contract §6.4): seeded company offers, rerolls and purchases. Offers for a night are
 * reproducible: they come from a non-drawing derived stream `K.rng('shop').derive('n:r')`
 * keyed by the night and the reroll count, so they never depend on what else drew. `fixed`
 * companies are always offered first; the rest are weighted picks without replacement from
 * `pool` (companies whose `minNight` is above the night are left out). Items grant a repair,
 * a placeable, a hire or a perk. Intents: `hire {offer, post?}`, `reroll`, `buy {item,
 * slot?}`, `perk {id}`. Emits `shop:offers`, `shop:buy` and `shop:reroll`.
 */

export const SHOP_SCHEMA = obj({
  reroll: num(25, { min: 0 }),
  offerCount: int(3, { min: 0 }),
  fixed: opt(list(ref('companies'))),
  pool: opt(map(num(1, { min: 0 }))),
  items: opt(
    map(
      obj({
        category: str('fortify'),
        cost: num(0, { min: 0 }),
        max: opt(int(undefined, { min: 0 })),
        nameKey: opt(ref('strings')),
        grant: obj(
          {
            repair: opt(str()),
            amount: opt(num()),
            place: opt(any()),
            unit: opt(str()),
            hire: opt(ref('companies')),
            perk: opt(str()),
          },
          { def: () => ({}) },
        ),
      }),
    ),
  ),
});

const hashSalt = (salt) => {
  let h = 0x811c9dc5;
  const text = String(salt);
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h >>> 0;
};

/** Non-drawing child stream of `base` keyed by `salt`. */
export const deriveOf = (base, salt) =>
  base?.derive ? base.derive(salt) : createRng((((base?.seed ?? 1) >>> 0) ^ hashSalt(salt)) >>> 0);

const weightedPick = (rng, entries) => {
  let total = 0;
  for (const [, w] of entries) total += w;
  if (!(total > 0)) return -1;
  let r = rng.next() * total;
  for (let i = 0; i < entries.length; i += 1) {
    r -= entries[i][1];
    if (r < 0) return i;
  }
  return entries.length - 1;
};

export const createShop = (K, cfg = {}) => {
  let night = 0;
  let rerolls = 0;
  let offers = [];
  const bought = new Map();
  const companies = () => K.T.companies ?? {};

  const offerOf = (i, company) => {
    const def = companies()[company] ?? {};
    return {
      i,
      id: `o${i}`,
      company,
      unit: def.unit ?? null,
      size: def.size ?? 1,
      price: def.price ?? 0,
      upkeep: def.upkeep ?? 0,
      nameKey: def.nameKey ?? null,
      sold: false,
    };
  };

  /** Offers for night `n` at reroll `r` (pure: same inputs, same offers). */
  const generate = (n, r) => {
    const rng = deriveOf(K.rng('shop'), `${n}:${r}`);
    const picks = [...(cfg.fixed || [])];
    const pool = Object.entries(cfg.pool || {}).filter(([id, w]) => {
      const min = companies()[id]?.minNight ?? 0;
      return w > 0 && min <= n && !picks.includes(id);
    });
    while (picks.length < (cfg.offerCount ?? 3) && pool.length) {
      const i = weightedPick(rng, pool);
      if (i < 0) break;
      picks.push(pool[i][0]);
      pool.splice(i, 1);
    }
    return picks.map((company, i) => offerOf(i, company));
  };

  const publish = () => K.emit('shop:offers', { offers, night, rerolls });

  const roll = (n = K.flow?.n ?? 1) => {
    night = n;
    rerolls = 0;
    offers = generate(night, rerolls);
    publish();
    return offers;
  };

  const reroll = () => {
    const cost = cfg.reroll ?? 0;
    if (K.econ && !K.econ.spend(cost, 'reroll')) return 'gold';
    rerolls += 1;
    offers = generate(night, rerolls);
    K.emit('shop:reroll', { night, rerolls, cost });
    publish();
    return true;
  };

  const hireOffer = (idx, { post } = {}) => {
    const o = offers[idx];
    if (!o) return 'no offer';
    if (o.sold) return 'sold';
    if (!K.squads?.hire) return 'no squads';
    if (K.econ && !K.econ.spend(o.price, `hire:${o.company}`)) return 'gold';
    const c = K.squads.hire(o.company);
    o.sold = true;
    if (c && post) K.squads.assign(c, post);
    K.emit('shop:buy', { offer: o, company: c, cost: o.price });
    return true;
  };

  const repairTarget = (tag) => {
    let best = null;
    let bestFrac = 1;
    for (const p of K.props?.list?.(tag) ?? []) {
      const max = p.maxHp ?? p.hpMax ?? 0;
      if (!(max > 0) || p.broken || p.dead) continue;
      const frac = (p.hp ?? max) / max;
      if (frac < bestFrac) [best, bestFrac] = [p, frac];
    }
    return best;
  };

  /** Checks an item grant; returns an apply function or a reason string. */
  const plan = (item, opts) => {
    const g = item.grant;
    if (g.repair) {
      const p = repairTarget(g.repair);
      return p ? () => K.props.repair(p, g.amount ?? 0) : 'nothing to repair';
    }
    if (g.place) {
      if (!K.place?.place) return 'no place';
      const slot = K.place.free(g.place, opts.slot);
      return slot ? () => K.place.place(g.place, g.unit, slot.id) : 'no slot';
    }
    if (g.hire) return K.squads?.hire ? () => K.squads.hire(g.hire) : 'no squads';
    if (g.perk) {
      if (!K.progress?.perk) return 'no progress';
      return K.progress.has(g.perk) ? 'owned' : () => K.progress.perk(g.perk);
    }
    return 'empty grant';
  };

  const buyItem = (id, opts = {}) => {
    const item = cfg.items?.[id];
    if (!item) return 'no item';
    const n = bought.get(id) ?? 0;
    if (item.max !== undefined && n >= item.max) return 'sold out';
    const apply = plan(item, opts);
    if (typeof apply === 'string') return apply;
    if (K.econ && !K.econ.spend(item.cost, `buy:${id}`)) return 'gold';
    bought.set(id, n + 1);
    apply();
    K.emit('shop:buy', { item: id, cost: item.cost });
    return true;
  };

  const buy = (ref, opts = {}) =>
    typeof ref === 'number' ? hireOffer(ref, opts) : buyItem(ref, opts);

  const buyPerk = (id) => {
    const perk = K.T.perks?.[id];
    if (!perk) return 'no perk';
    if (!K.progress?.perk) return 'no progress';
    if (K.progress.has(id)) return 'owned';
    if (K.econ && !K.econ.spend(perk.cost ?? 0, `perk:${id}`)) return 'gold';
    K.progress.perk(id);
    K.emit('shop:buy', { perk: id, cost: perk.cost ?? 0 });
    return true;
  };

  const catalog = (category) =>
    Object.entries(cfg.items || {})
      .filter(([, it]) => category == null || it.category === category)
      .map(([id, it]) => {
        const n = bought.get(id) ?? 0;
        const soldOut = it.max !== undefined && n >= it.max;
        return {
          id,
          category: it.category,
          cost: it.cost,
          nameKey: it.nameKey ?? null,
          bought: n,
          max: it.max ?? null,
          soldOut,
          can: !soldOut && (K.econ?.can?.(it.cost) ?? true),
        };
      });

  return {
    roll,
    reroll,
    buy,
    buyPerk,
    catalog,
    generate,
    offers: () => offers,
    get night() {
      return night;
    },
    get rerolls() {
      return rerolls;
    },
    get rerollCost() {
      return cfg.reroll ?? 0;
    },
    bought: (id) => bought.get(id) ?? 0,
  };
};

/** Kit module `shop`. */
export default {
  id: 'shop',
  needs: ['intents', 'econ'],
  after: ['squads', 'place', 'progress', 'props'],
  tables: ['shop'],
  schema: { shop: SHOP_SCHEMA },
  install(K, cfg) {
    const api = createShop(K, cfg || {});
    K.intents.on('hire', (k, p) => {
      if (p?.offer === undefined && p?.company) {
        const def = k.T.companies?.[p.company];
        if (!def || !k.squads?.hire) return 'no company';
        if (k.econ && !k.econ.spend(def.price ?? 0, `hire:${p.company}`)) return 'gold';
        const c = k.squads.hire(p.company);
        if (c && p.post) k.squads.assign(c, p.post);
        return true;
      }
      return api.buy(Number(p?.offer), { post: p?.post });
    });
    K.intents.on('reroll', () => api.reroll());
    K.intents.on('buy', (k, p) => {
      if (typeof p?.item === 'number') return api.buy(p.item, p);
      return p?.item ? api.buy(String(p.item), { slot: p.slot }) : 'no item';
    });
    K.intents.on('perk', (k, p) => api.buyPerk(p?.id));
    return api;
  },
};
