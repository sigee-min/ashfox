import { int, list, num, obj, opt, str } from '../schema.js';

/**
 * Wallet (contract §6.4 `econ`): gold, a capped ledger, earning and spending with reasons,
 * the per-night bounty and company upkeep. When upkeep cannot be paid the newest companies
 * desert (`squads.lose(c, 'unpaid')`, which emits `squad:lost {reason:'unpaid'}`) until the
 * rest is affordable. Emits `econ:gold {delta, total, reason}` and `econ:denied {cost,
 * reason}`. Table `economy` (shared with `loot` and `progress`).
 */

const LEDGER_CAP = 256;

export const ECONOMY_SCHEMA = obj({
  start: num(0, { min: 0 }),
  bounty: opt(list(num(0, { min: 0 }))),
  magnet: opt(num(undefined, { min: 0 })),
  collect: opt(num(undefined, { min: 0 })),
  pickupLife: opt(num(undefined, { min: 0 })),
  maxPickups: opt(int(undefined, { min: 1 })),
  upkeepAt: opt(str()),
  veteran: opt(obj({ maxRank: int(3, { min: 0 }) })),
});

export const createWallet = (K, cfg = {}) => {
  let gold = Math.max(0, cfg.start ?? 0);
  let earned = 0;
  let spent = 0;
  const ledger = [];

  const record = (delta, reason) => {
    ledger.push({ frame: K.game.frame, delta, total: gold, reason: reason ?? null });
    if (ledger.length > LEDGER_CAP) ledger.shift();
    K.emit('econ:gold', { delta, total: gold, reason: reason ?? null });
  };

  const valid = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

  const can = (n) => valid(n) && gold >= n;

  const earn = (n, reason = 'earn') => {
    if (!valid(n) || n === 0) return 0;
    gold += n;
    earned += n;
    record(n, reason);
    return n;
  };

  const spend = (n, reason = 'spend') => {
    if (!valid(n)) return false;
    if (gold < n) {
      K.emit('econ:denied', { cost: n, reason });
      return false;
    }
    if (n === 0) return true;
    gold -= n;
    spent += n;
    record(-n, reason);
    return true;
  };

  /** Night `n`'s bounty from `economy.bounty` (the last entry repeats). */
  const bountyOf = (n) => {
    const table = cfg.bounty || [];
    if (!table.length) return 0;
    const i = Math.max(0, Math.min(table.length - 1, Math.floor(n) - 1));
    return table[i] ?? 0;
  };

  const bounty = (n = K.flow?.n ?? 1) => earn(bountyOf(n), 'bounty');

  const upkeepOf = (c) => c.upkeep ?? K.T.companies?.[c.kind]?.upkeep ?? 0;

  /** Pays every company's upkeep; the newest companies desert while it is unaffordable. */
  const upkeep = () => {
    const list = K.squads?.list?.() ?? [];
    let total = list.reduce((s, c) => s + upkeepOf(c), 0);
    const deserted = [];
    for (let i = list.length - 1; i >= 0 && total > gold; i -= 1) {
      total -= upkeepOf(list[i]);
      deserted.push(list[i]);
      K.squads.lose(list[i], 'unpaid');
    }
    if (total > 0) spend(total, 'upkeep');
    return { paid: total, deserted };
  };

  return {
    get gold() {
      return gold;
    },
    get earned() {
      return earned;
    },
    get spent() {
      return spent;
    },
    ledger,
    can,
    earn,
    spend,
    bounty,
    bountyOf,
    upkeep,
  };
};

/** Kit module `econ` (wallet). */
export default {
  id: 'econ',
  needs: ['intents', 'book'],
  after: ['squads'],
  tables: ['economy'],
  schema: { economy: ECONOMY_SCHEMA },
  install: (K, cfg) => createWallet(K, cfg || {}),
};
