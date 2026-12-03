import { any, enumOf, int, list, map, num, obj, opt, range, ref, str } from '../schema.js';
import { fmt } from '../util/text.js';
import { flatDist } from '../util/math.js';
import { EXECUTORS as BUILTIN, fxCue } from './exec.js';
import { scoped } from '../util/scope.js';

/**
 * Kit module `abilities` (contract §6.3, §7.4): the executor registry, per-entity cooldowns
 * and `use(e, id, {target, at})`. An executor `fn(K, caster, ability, ctx) → true | reason`
 * does the work; `use` checks the cooldown and the cost, runs it and, on success, sets the
 * cooldown, pays, plays `fx.cast` and toasts (hero only). `best(e, {target})` is the AI
 * choice: the ready ability with the highest `priority` whose `when` and `range` hold (no
 * random draws). Additive API: `run(e, id, ctx)` executes without cooldown or cost (an
 * order's payload, e.g. a channelled burst) and `spend(e, id)` only starts the cooldown.
 * Emits `ability:use {e, id, ok, reason}`; executors emit `ability:release {e, id, at}`.
 */

const EXECUTORS = new Map(Object.entries(BUILTIN));

/** Registers a executor kind: `fn(K, caster, ability, ctx) → true | reason`. */
export const registerExecutor = (id, value) => {
  EXECUTORS.set(id, value);
  return value;
};

/** Registered executor kinds (built-ins and plugins). */
export const executorIds = () => [...EXECUTORS.keys()];

/** Registers an executor for one kit instance; the off restores the previous entry. */
export const scopeExecutor = (id, value) =>
  scoped(EXECUTORS, id, () => registerExecutor(id, value));

const FX = opt(any());

export const ABILITIES_SCHEMA = map(
  obj({
    exec: str(),
    role: opt(str()),
    rate: opt(num()),
    windup: opt(num()),
    release: opt(num()),
    recover: opt(num()),
    cue: opt(
      obj({
        from: opt(num()),
        damage: opt(num()),
        arcDeg: opt(num()),
        reach: opt(num()),
        knockback: opt(num()),
      }),
    ),
    damage: opt(num()),
    kind: opt(str()),
    knock: opt(num()),
    range: opt(range()),
    cooldown: num(0),
    cost: opt(obj({ stamina: opt(num()), gold: opt(num()) })),
    shot: opt(ref('shots')),
    count: opt(int(1, { min: 1 })),
    spreadDeg: opt(num()),
    radius: opt(num()),
    status: opt(obj({ id: ref('status'), dur: opt(num()), stacks: opt(int(1, { min: 1 })) })),
    targets: opt(enumOf(['foe', 'ally', 'self', 'point', 'prop'])),
    priority: opt(num()),
    when: opt(obj({ allyHpBelow: opt(num()), foesWithin: opt(list(num())) })),
    delegate: opt(obj({ arch: str(), order: str() })),
    aim: opt(enumOf(['camera', 'target'])),
    maxRange: opt(num()),
    fx: opt(obj({ cast: FX, release: FX, impact: FX })),
    toast: opt(obj({ ok: opt(str()), fail: opt(str()), wait: opt(str()) })),
    // Additive keys (P5): heal amount, blast shape, prop damage, summons.
    heal: opt(num()),
    impulse: opt(num()),
    falloff: opt(num()),
    propDamage: opt(num()),
    propTag: opt(str()),
    summon: opt(obj({ arch: ref('units'), count: opt(int(1, { min: 1 })), spread: opt(num()) })),
  }),
);

export const createAbilities = (K) => {
  const table = () => K.T.abilities || {};
  const slot = (e) => e.abilities ?? (e.abilities = { ids: [], cd: {} });

  const cd = (e, id) => Math.max(0, slot(e).cd[id] ?? 0);
  const ready = (e, id) => Boolean(table()[id]) && cd(e, id) <= 0;

  /** Cooldown after the status `cooldown` modifier and any owned perk for this ability. */
  const cooldownOf = (e, id, ab) => {
    const m = K.status?.mods?.(e)?.cooldown;
    const p = K.progress?.cooldown?.(e, id);
    const factor = (Number.isFinite(m) ? m : 1) * (Number.isFinite(p) ? p : 1);
    return (ab.cooldown ?? 0) * factor;
  };

  const toast = (e, key, vars, ms) => {
    if (!e?.isPlayer || !key) return;
    const text = K.S?.[key] ?? key;
    K.svc.hud.toast?.(fmt(text, vars || {}), ms);
  };

  const affordable = (e, ab) => {
    const c = ab.cost;
    if (!c) return true;
    if (c.stamina && !((e.stamina ?? 0) >= c.stamina)) return 'stamina';
    if (c.gold && K.econ?.can && !K.econ.can(c.gold)) return 'gold';
    return true;
  };

  const pay = (e, ab) => {
    const c = ab.cost;
    if (!c) return;
    if (c.stamina) {
      e.stamina = Math.max(0, (e.stamina ?? 0) - c.stamina);
      e.staminaAt = K.game.time;
    }
    if (c.gold) K.econ?.spend?.(c.gold, 'ability');
  };

  const spend = (e, id) => {
    const ab = table()[id];
    if (!ab) return false;
    const s = slot(e);
    s.cd[id] = cooldownOf(e, id, ab);
    (s.cdMax ?? (s.cdMax = {}))[id] = s.cd[id];
    pay(e, ab);
    return true;
  };

  const run = (e, id, ctx = {}) => {
    const ab = table()[id];
    const exec = ab ? EXECUTORS.get(ab.exec) : null;
    if (!exec) return ab ? 'exec' : 'unknown';
    return exec(K, e, ab, { ...ctx, id });
  };

  const emit = (e, id, ok, reason = null) => {
    K.emit('ability:use', { e, id, ok, reason });
    return ok;
  };

  /** Uses ability `id`: cooldown, cost, executor; true on success. */
  const use = (e, id, ctx = {}) => {
    const ab = table()[id];
    if (!ab || !e || e.dead) return emit(e, id, false, ab ? 'dead' : 'unknown');
    const left = cd(e, id);
    if (left > 0) {
      toast(e, ab.toast?.wait, { s: Math.ceil(left) }, 900);
      return emit(e, id, false, 'cooldown');
    }
    const can = affordable(e, ab);
    if (can !== true) return emit(e, id, false, can);
    const res = run(e, id, ctx);
    if (res !== true) {
      toast(e, ab.toast?.fail, {}, 1200);
      return emit(e, id, false, typeof res === 'string' ? res : 'failed');
    }
    spend(e, id);
    toast(e, ab.toast?.ok, {}, 1400);
    fxCue(K, ab.fx?.cast, e.position, e);
    return emit(e, id, true);
  };

  const foesNear = (e, at, r) => {
    let n = 0;
    for (const f of K.factions?.foes?.(e) ?? [])
      if (!f.dead && flatDist(f.position, at) <= r) n += 1;
    return n;
  };

  const whenHolds = (e, ab, target) => {
    const w = ab.when;
    if (!w) return true;
    if (w.allyHpBelow !== undefined) {
      const r = ab.radius ?? 8;
      const list = [e, ...(K.factions?.allies?.(e, r) ?? [])];
      if (!list.some((a) => a.maxHp > 0 && a.hp / a.maxHp < w.allyHpBelow)) return false;
    }
    if (w.foesWithin) {
      const [r, n] = w.foesWithin;
      if (foesNear(e, target?.position ?? e.position, r) < n) return false;
    }
    return true;
  };

  const inRange = (e, ab, target) => {
    if (!ab.range) return true;
    if (!target?.position) return ab.targets === 'self' || ab.targets === 'ally';
    const [lo, hi] = Array.isArray(ab.range) ? ab.range : [0, ab.range];
    const d = flatDist(e.position, target.position);
    return d >= lo && d <= hi;
  };

  /** Best ready ability for the AI (highest priority, then list order); null when none. */
  const best = (e, { target = e?.target ?? null, exclude = null } = {}) => {
    const ids = e?.abilities?.ids;
    if (!ids?.length) return null;
    let pick = null;
    let top = -Infinity;
    for (const id of ids) {
      if (exclude && [].concat(exclude).includes(id)) continue;
      const ab = table()[id];
      if (!ab || cd(e, id) > 0 || affordable(e, ab) !== true) continue;
      if (!whenHolds(e, ab, target) || !inRange(e, ab, target)) continue;
      const p = ab.priority ?? 0;
      if (p > top) {
        top = p;
        pick = id;
      }
    }
    return pick;
  };

  /** Advances the cooldowns of `e` by `dt`. */
  const tick = (e, dt) => {
    const c = e?.abilities?.cd;
    if (!c) return;
    for (const id of Object.keys(c)) if (c[id] > 0) c[id] = Math.max(0, c[id] - dt);
  };

  /** Length of the cooldown `id` last started on `e` (perks and status mods applied). */
  const cdMax = (e, id) => {
    const ab = table()[id];
    if (!ab) return 0;
    return slot(e).cdMax?.[id] ?? cooldownOf(e, id, ab);
  };

  return { use, ready, cd, cdMax, best, tick, run, spend, kinds: () => [...EXECUTORS.keys()] };
};

/** Kit module `abilities`. Component `abilities` from the archetype ability list. */
export default {
  id: 'abilities',
  needs: ['units'],
  tables: ['abilities'],
  schema: { abilities: ABILITIES_SCHEMA },
  install(K) {
    K.arch.component('abilities', (k, e, spec) => ({ ids: [...spec.abilities], cd: {} }));
    return createAbilities(K);
  },
};
