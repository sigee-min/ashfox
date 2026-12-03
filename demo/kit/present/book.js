import { fmt } from '../util/text.js';
import { list, map, obj, opt, ref, str } from '../schema.js';

/**
 * Stats ledger and kill feed built from events (moved from siege `wireBookkeeping`).
 * Counters: kills, slain, dealt, taken, spawned, raided, wallsLost, alliesLost, time, plus
 * `T.book.counters`. Feed templates come from `T.book.feed` (string keys); unit names from
 * the archetype `nameKey`. The player's faction is the hero archetype's faction.
 */

export const BASE_COUNTERS = Object.freeze([
  'kills',
  'slain',
  'dealt',
  'taken',
  'spawned',
  'raided',
  'wallsLost',
  'alliesLost',
  'time',
]);

const FEED_MAX = 5;

export const BOOK_SCHEMA = obj({
  counters: opt(list(str())),
  feed: opt(
    obj({
      kill: opt(ref('strings')),
      allyKill: opt(ref('strings')),
      allyDown: opt(ref('strings')),
    }),
  ),
  names: opt(map(ref('strings'))),
});

export const createBook = (K, cfg = {}) => {
  const stats = {};
  for (const key of [...BASE_COUNTERS, ...(cfg.counters || [])]) stats[key] = 0;
  const feed = [];
  const templates = {
    kill: 'feedKill',
    allyKill: 'feedAllyKill',
    allyDown: 'feedAllyDown',
    ...cfg.feed,
  };

  const playerFaction = () => {
    const p = K.units?.player;
    if (p) return p.faction;
    const arch = K.spec?.hero?.arch;
    return arch ? (K.T.units?.[arch]?.faction ?? null) : null;
  };

  const nameOf = (e) => {
    const key = e?.unit?.nameKey ?? cfg.names?.[e?.unit?.arch] ?? null;
    return key ? K.S.t(key) : (e?.kind ?? '');
  };

  const push = (text) => {
    if (!text) return;
    feed.push({ text, at: K.game.time });
    if (feed.length > FEED_MAX) feed.shift();
    K.svc.hud.kill?.(text);
  };

  const line = (kind, vars) => {
    const key = templates[kind];
    const text = key ? K.S[key] : null;
    return text ? fmt(text, vars) : '';
  };

  const add = (key, n = 1) => {
    stats[key] = (stats[key] ?? 0) + n;
    return stats[key];
  };

  const onDamage = ({ e, amount, from }) => {
    const pf = playerFaction();
    if (from?.isPlayer && e?.faction !== pf) stats.dealt += amount;
    if (e?.isPlayer) stats.taken += amount;
  };

  const onDeath = ({ e, from }) => {
    const pf = playerFaction();
    if (!e || e.isPlayer) return;
    if (e.faction !== pf) {
      stats.slain += 1;
      if (from?.isPlayer) {
        stats.kills += 1;
        push(line('kill', { foe: nameOf(e) }));
      } else if (from && from.faction === pf) {
        push(line('allyKill', { who: nameOf(from), foe: nameOf(e) }));
      }
    } else if (e.tags?.has('ally')) {
      stats.alliesLost += 1;
      push(line('allyDown', { who: nameOf(e) }));
    }
  };

  const onSpawn = ({ e }) => {
    const pf = playerFaction();
    if (e && !e.isPlayer && pf != null && e.faction !== pf) stats.spawned += 1;
  };

  const onBroken = ({ p }) => {
    if (p?.tags?.has?.('wall') || p?.tags?.includes?.('wall')) stats.wallsLost += 1;
  };

  const offs = [
    K.game.on('unit:damage', onDamage),
    K.game.on('unit:death', onDeath),
    K.game.on('unit:spawn', onSpawn),
    K.game.on('prop:broken', onBroken),
  ];

  return {
    stats,
    feed,
    add,
    push,
    nameOf,
    /** Feed lines (newest last) for the HUD view. */
    lines: () => feed.map((f) => f.text),
    /** End-of-run stats: counters plus time and the HUD's damage aliases. */
    summary: () => ({
      ...stats,
      time: K.game.time,
      damageDealt: stats.dealt,
      damageTaken: stats.taken,
    }),
    dispose: () => offs.forEach((off) => off()),
  };
};

/** Kit module `book`: stats and kill feed. */
export default {
  id: 'book',
  tables: ['book'],
  schema: { book: BOOK_SCHEMA },
  install: (K, cfg) => createBook(K, cfg || {}),
  dispose: (K) => K.book?.dispose(),
};
