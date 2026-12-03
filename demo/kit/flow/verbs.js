import { layoutName } from '../world/layout.js';
import { finite } from '../util/math.js';
import { fmt } from '../util/text.js';
import { scoped } from '../util/scope.js';

/**
 * Flow action verbs (contract §6.4): a closed verb set run from phase `enter`/`exit` lists
 * and wave beats as `[verb, ...args]`, extendable with `registerAction(verb, fn(K, ...args))`.
 * While a list runs, `actionCtx()` returns `{ n, total, last, reason, phase }`. Point arguments are resolved
 * layout values (tables are resolved at createKit), `'player'`, `'focus'` or a
 * `'layout.<name>'` string. An unknown verb is counted as a game error, never thrown.
 */

const ACTIONS = new Map();

/** Registers (or replaces) a verb: `fn(K, ...args)`. Returns `fn`. */
export const registerAction = (verb, fn) => {
  if (typeof verb !== 'string' || typeof fn !== 'function') {
    throw new Error('registerAction needs a verb and a function');
  }
  ACTIONS.set(verb, fn);
  return fn;
};

let current = {};

/** The context of the action list being run: `{ n, total, last, reason, phase }`. */
export const actionCtx = () => current;

export const hasAction = (verb) => ACTIONS.has(verb);
export const actionNames = () => [...ACTIONS.keys()];

/** Registers a verb for one kit instance; the off restores the previous entry. */
export const scopeAction = (verb, fn) => scoped(ACTIONS, verb, () => registerAction(verb, fn));

/** Resolves a point argument to `{ point, entity }`. */
export const pointArg = (K, v) => {
  const p = K.units?.player ?? null;
  if (v === 'player') return { point: p?.position ?? null, entity: p };
  if (v === 'focus') return { point: { x: K.focus.x, y: 0, z: K.focus.z }, entity: null };
  if (typeof v === 'string') {
    const hit = K.L?.get?.(layoutName(v));
    return { point: hit && finite(hit.x) ? hit : null, entity: null };
  }
  if (v?.position) return { point: v.position, entity: v };
  return { point: v && finite(v.x) && finite(v.z) ? v : null, entity: null };
};

/**
 * A string key, or a choice object: `{ ifLast, else }` (last wave/night), `{ [reason]: key,
 * else }` (end reason) — the first matching entry wins.
 */
export const pickKey = (key, ctx = {}) => {
  if (typeof key === 'string' || key == null) return key;
  if (ctx.last && key.ifLast) return key.ifLast;
  if (ctx.reason != null && Object.hasOwn(key, ctx.reason)) return key[ctx.reason];
  return key.else ?? null;
};

const say = (K, key, vars, ms, ctx) => {
  const k = pickKey(key, ctx);
  if (!k) return;
  const text = K.S?.[k];
  if (text == null) return;
  K.svc.hud.toast?.(fmt(text, { n: ctx.n, total: ctx.total, ...(vars || {}) }), ms ?? 2600);
};

const soundOpts = (o) => (finite(o) ? { gain: o } : o || {});

const heal = (e, frac) => {
  if (!e || e.dead || e.alive === false || !finite(e.maxHp)) return;
  e.hp = Math.min(e.maxHp, e.hp + e.maxHp * frac);
};

const BUILT_IN = {
  toast: (K, key, vars, ms) => say(K, key, vars, ms, current),
  sound: (K, id, at, opts) => K.fx?.sound?.(id, pointArg(K, at).point, soundOpts(opts)),
  loop: (K, key, id, gain = 0.5) => K.svc.audio.loop?.(key, id, gain),
  stopLoop: (K, key) => K.svc.audio.loop?.(key, null, 0),
  vfx: (K, id, at, opts) => K.fx?.vfx?.(id, pointArg(K, at).point, opts || {}),
  interest: (K, kind, at, w = 0.6, ttl = 4) => {
    const { point, entity } = pointArg(K, at);
    K.fx?.interest?.(kind, point, w, entity, ttl);
  },
  heal: (K, who = 'player', frac = 0.25) => {
    const p = K.units?.player;
    if (who === 'player' || who === 'all') heal(p, frac);
    if (who === 'allies' || who === 'all') {
      for (const e of K.store.with('unit')) {
        if (e !== p && p && e.faction === p.faction) heal(e, frac);
      }
    }
  },
  waves: (K, setId) => K.waves?.start?.(setId, current.n ?? K.flow?.n ?? 1),
  econ: (K, op) => {
    if (op === 'bounty') return K.econ?.bounty?.(current.n ?? K.flow?.n);
    return op === 'upkeep' ? K.econ?.upkeep?.() : undefined;
  },
  progress: (K, op) => (op === 'promote' ? K.progress?.promote?.() : undefined),
  shop: (K, op) => (op === 'roll' ? K.shop?.roll?.(current.n ?? K.flow?.n) : undefined),
  sky: (K, t, blend) => K.clock?.to?.(t, { blend }),
  music: (K, id) => K.clock?.music?.(id ?? null),
  ui: (K, op, widget) => (op === 'close' ? K.ui?.close?.(widget) : K.ui?.open?.(widget)),
  emit: (K, name, payload) => K.emit(name, payload ?? null),
  end: (K, result, reason) => K.flow?.end?.(result, reason ?? null),
};

for (const [verb, fn] of Object.entries(BUILT_IN)) registerAction(verb, fn);

const report = (K, verb, err) => {
  const { game } = K;
  game.errors = (game.errors || 0) + 1;
  game.emit('error', { where: 'system', name: `action:${verb}`, err });
};

/** Runs `[[verb, ...args], ...]` in order; failures are reported and the list goes on. */
export const runActions = (K, list, ctx = {}) => {
  const prev = current;
  current = ctx;
  try {
    runList(K, list);
  } finally {
    current = prev;
  }
};

const runList = (K, list) => {
  for (const item of list || []) {
    if (!Array.isArray(item) || typeof item[0] !== 'string') continue;
    const [verb, ...args] = item;
    const fn = ACTIONS.get(verb);
    if (!fn) {
      report(K, verb, new Error(`unknown flow verb ${verb}`));
      continue;
    }
    try {
      fn(K, ...args);
    } catch (err) {
      report(K, verb, err);
    }
  }
};
