import { flatDist, finite } from '../util/math.js';
import { fmt } from '../util/text.js';
import { scoped } from '../util/scope.js';

/**
 * Win/lose rules (contract §6.4): `registerRule(name, (K, cfg) → { check(K) → null |
 * {result?, reason?}, progress?(K) → {n, max}, events? })`. `events` maps event names to
 * `true` or a filter `fn(payload) → bool`; a matching event re-evaluates the flow at once
 * (so a death or a raid ends the run in the same step, as siege does). The `rules` module
 * builds `flow.lose` and `flow.win` entries (`{ rule, reason, ...cfg }`); `evaluate()` checks
 * lose before win, in table order, and returns `{ result: 'defeat'|'victory', reason }`.
 * Built-ins: playerDead, reach, phase, wavesCleared, bossDead, timeCap, allDead.
 */

const RULES = new Map();

/** Registers (or replaces) a rule factory. Returns it. */
export const registerRule = (name, factory) => {
  if (typeof name !== 'string' || typeof factory !== 'function') {
    throw new Error('registerRule needs a name and a factory');
  }
  RULES.set(name, factory);
  return factory;
};

export const ruleNames = () => [...RULES.keys()];

/** Registers a rule for one kit instance; the off restores the previous entry. */
export const scopeRule = (name, factory) => scoped(RULES, name, () => registerRule(name, factory));

const isLive = (e) => e && e.alive !== false && !e.dead;

const playerDead = (K) => {
  const dead = () => {
    const p = K.units?.player;
    return Boolean(p && (p.dead || p.alive === false));
  };
  return {
    check: () => (dead() ? { reason: 'fallen' } : null),
    events: { 'hero:dead': true, 'unit:death': (p) => Boolean(p?.e?.isPlayer) },
  };
};

/** Inside test for a resolved zone (`{x, z, radius}`), barrier (`{axis, at, outside}`) or point. */
export const insideOf = (zone, radius) => {
  if (zone && (zone.axis === 'x' || zone.axis === 'z') && finite(zone.at)) {
    const s = zone.outside === -1 ? -1 : 1;
    return (p) => (p[zone.axis] - zone.at) * s <= 0;
  }
  const r = finite(radius) ? radius : (zone?.radius ?? 0);
  if (!zone || !finite(zone.x) || !finite(zone.z)) return () => false;
  return (p) => flatDist(p, zone) <= r;
};

/**
 * `reach {zone, radius?, faction?, tag?, count, warn?, despawn = true, poll = true}`: counts
 * each unit once when it is inside the zone (polled each step) or when a brain emits
 * `unit:reach {e}`; sets `e.raided`, adds the book counter `raided` and despawns it unless
 * `despawn: false`. Fires at `count`; below it, `warn` toasts `{n, max}`.
 */
const reach = (K, cfg) => {
  const max = cfg.count ?? 1;
  const inside = insideOf(cfg.zone, cfg.radius);
  const counted = new WeakSet();
  let n = 0;

  const match = (e) => {
    if (!isLive(e) || e.isPlayer) return false;
    if (cfg.tag && !e.tags?.has?.(cfg.tag)) return false;
    if (cfg.faction) return e.faction === cfg.faction;
    const pf = K.units?.player?.faction;
    return pf != null && e.faction !== pf;
  };

  const count = (e) => {
    if (counted.has(e) || n >= max || K.flow?.ended) return false;
    counted.add(e);
    e.raided = true;
    n += 1;
    K.book?.add?.('raided');
    K.emit('flow:warn', { rule: 'reach', n, max });
    if (n < max && cfg.warn && K.S?.[cfg.warn] != null) {
      K.svc.hud.toast?.(fmt(K.S[cfg.warn], { n, max }), 2200);
    }
    if (cfg.despawn !== false) K.game.despawn(e);
    return true;
  };

  return {
    check: () => {
      if (cfg.poll !== false && n < max) {
        for (const e of K.store.with('unit')) if (match(e) && inside(e.position)) count(e);
      }
      return n >= max ? { reason: 'reached' } : null;
    },
    progress: () => ({ n, max }),
    events: { 'unit:reach': (p) => (match(p?.e) ? count(p.e) : false) },
  };
};

const phase = (K, cfg) => ({
  check: () => (K.flow?.phase === cfg.is ? { reason: cfg.is } : null),
});

const wavesCleared = (K, cfg) => ({
  check: () => {
    if (!K.waves?.cleared?.()) return null;
    if (cfg.last && (K.flow?.n ?? 0) < (K.flow?.total ?? 0)) return null;
    return { reason: 'cleared' };
  },
});

/** Tracks spawns of units matching `pred`; fires once at least one existed and none live. */
const tracker = (K, pred) => {
  let seen = 0;
  const off = K.on('unit:spawn', ({ e } = {}) => {
    if (pred(e)) seen += 1;
  });
  const alive = () => {
    let a = 0;
    for (const e of K.store.with('unit')) if (pred(e)) a += 1;
    return a;
  };
  return { seen: () => seen, alive, off };
};

const bossDead = (K, cfg) => {
  const t = tracker(K, (e) =>
    cfg.arch ? e?.unit?.arch === cfg.arch : Boolean(e?.unit?.spec?.boss),
  );
  return {
    check: () => (t.seen() > 0 && t.alive() === 0 ? { reason: 'boss' } : null),
    events: { 'unit:death': (p) => Boolean(p?.e?.unit) },
    dispose: t.off,
  };
};

const timeCap = (K, cfg) => ({
  check: () => (K.game.time >= (cfg.sec ?? Infinity) ? { reason: 'time' } : null),
});

const allDead = (K, cfg) => {
  const t = tracker(K, (e) => Boolean(e?.tags?.has?.(cfg.tag)));
  return {
    check: () => (t.seen() > 0 && t.alive() === 0 ? { reason: 'cleared' } : null),
    dispose: t.off,
  };
};

const BUILT_IN = { playerDead, reach, phase, wavesCleared, bossDead, timeCap, allDead };
for (const [name, f] of Object.entries(BUILT_IN)) registerRule(name, f);

export const createRules = (K, flowTable = {}) => {
  const offs = [];
  const named = new Map();

  const make = (entry) => {
    const factory = RULES.get(entry.rule);
    if (!factory) throw new Error(`unknown rule ${entry.rule}`);
    const inst = factory(K, entry) || {};
    for (const [name, filter] of Object.entries(inst.events || {})) {
      offs.push(
        K.on(name, (payload) => {
          if (typeof filter === 'function' && !filter(payload)) return;
          K.flow?.evaluate?.();
        }),
      );
    }
    if (inst.dispose) offs.push(inst.dispose);
    return { entry, inst };
  };

  const lose = (flowTable.lose || []).map(make);
  const win = (flowTable.win || []).map(make);

  const first = (list, result) => {
    for (const { entry, inst } of list) {
      const r = inst.check?.(K);
      if (r) return { result, reason: entry.reason ?? r.reason ?? entry.rule };
    }
    return null;
  };

  return {
    evaluate: () => first(lose, 'defeat') ?? first(win, 'victory'),
    /** True when the named rule (built once with `cfg`) currently fires. */
    test: (name, cfg = {}) => {
      if (!named.has(name)) named.set(name, make({ rule: name, ...cfg }));
      return Boolean(named.get(name).inst.check?.(K));
    },
    progress: () =>
      [...lose, ...win]
        .filter(({ inst }) => inst.progress)
        .map(({ entry, inst }) => ({ rule: entry.rule, ...inst.progress(K) })),
    lose,
    win,
    dispose: () => offs.forEach((off) => off()),
  };
};

/** Kit module `rules`. */
export default {
  id: 'rules',
  needs: ['flow'],
  install: (K) => createRules(K, K.T.flow || {}),
  dispose: (K) => K.rules?.dispose?.(),
};
