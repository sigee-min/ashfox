import { finite, flatDist } from '../util/math.js';
import { enumOf, int, map, num, obj, opt, str, any } from '../schema.js';

/**
 * Kit module `status` (contract §6.2, §7.4): timed statuses with stacking, cached modifiers
 * and auras. A status entry on an entity is `{ id, stacks, left, src, acc }`; `mods(e)`
 * multiplies every active status's `mods` (each stack adds `m - 1`, so 2 stacks of 1.2 give
 * 1.4) and is cached until the entity's statuses change. `dot` / `hot` tick every 0.5 s;
 * auras re-apply their status every `every` seconds to units around the source.
 *
 * Table `STATUS.id = { dur, maxStacks, stack: 'refresh'|'add'|'max', mods: { speed, damage,
 * damageTaken, attackRate, cooldown, maxHp, magnet }, dot: { kind, perSec }, hot, vfx: { loop },
 * aura: { radius, faction } }`. A missing duration (or `dur <= 0`) is permanent.
 */

export const MOD_KEYS = Object.freeze([
  'speed',
  'damage',
  'damageTaken',
  'attackRate',
  'cooldown',
  'maxHp',
  'magnet',
]);

export const STATUS_SCHEMA = map(
  obj({
    dur: opt(num()),
    maxStacks: opt(int(1, { min: 1 })),
    stack: opt(enumOf(['refresh', 'add', 'max'])),
    mods: opt(obj(Object.fromEntries(MOD_KEYS.map((k) => [k, opt(num())])))),
    dot: opt(obj({ kind: opt(str()), perSec: num() })),
    hot: opt(num()),
    vfx: opt(obj({ loop: opt(any()) })),
    aura: opt(obj({ radius: num(), faction: opt(enumOf(['own', 'foe'])) })),
  }),
);

const NEUTRAL = Object.freeze(Object.fromEntries(MOD_KEYS.map((k) => [k, 1])));
const TICK = 0.5;

export const createStatus = (K, table = {}) => {
  const T = table || {};
  const auras = [];

  const listOf = (e) => e.status ?? null;
  const defOf = (id) => T[id] ?? null;

  const invalidate = (e) => {
    if (e.status) e.status.mods = null;
  };

  const apply = (e, id, { dur, stacks = 1, src = null } = {}) => {
    if (!e || e.dead || e.alive === false) return null;
    const def = defOf(id) ?? {};
    if (!e.status) K.store.add(e, 'status', { list: [], mods: null });
    const s = e.status;
    const max = def.maxStacks ?? 1;
    const life = finite(dur) ? dur : (def.dur ?? 0);
    let hit = s.list.find((x) => x.id === id);
    if (!hit) {
      hit = { id, stacks: Math.min(max, stacks), left: life, src, acc: 0 };
      s.list.push(hit);
      if (def.vfx?.loop && K.fx?.vfx) {
        hit.fx = K.fx.vfx(def.vfx.loop, e.position, { loop: true, follow: e.rig?.object });
      }
    } else {
      const mode = def.stack ?? 'refresh';
      if (mode === 'add') hit.stacks = Math.min(max, hit.stacks + stacks);
      else if (mode === 'max') hit.stacks = Math.min(max, Math.max(hit.stacks, stacks));
      hit.left = life > 0 ? Math.max(hit.left, life) : 0;
      hit.src = src ?? hit.src;
    }
    invalidate(e);
    K.emit('status:apply', { e, id, stacks: hit.stacks });
    return hit;
  };

  const drop = (e, i, emit) => {
    const [hit] = e.status.list.splice(i, 1);
    hit.fx?.stop?.();
    invalidate(e);
    if (emit) K.emit('status:expire', { e, id: hit.id });
  };

  /** Drops every status of `e` without events (death, despawn): stops looping VFX. */
  const clear = (e) => {
    const list = listOf(e)?.list;
    if (!list?.length) return;
    for (const hit of list) hit.fx?.stop?.();
    list.length = 0;
    invalidate(e);
  };

  const remove = (e, id) => {
    const i = listOf(e)?.list.findIndex((x) => x.id === id) ?? -1;
    if (i < 0) return false;
    drop(e, i, true);
    return true;
  };

  const has = (e, id) => Boolean(listOf(e)?.list.some((x) => x.id === id));
  const stacksOf = (e, id) => listOf(e)?.list.find((x) => x.id === id)?.stacks ?? 0;

  const mods = (e) => {
    const s = listOf(e);
    if (!s || s.list.length === 0) return NEUTRAL;
    if (s.mods) return s.mods;
    const out = { ...NEUTRAL };
    for (const x of s.list) {
      const m = defOf(x.id)?.mods;
      if (!m) continue;
      for (const k of MOD_KEYS) if (finite(m[k])) out[k] *= 1 + (m[k] - 1) * x.stacks;
    }
    s.mods = Object.freeze(out);
    return s.mods;
  };

  /** Re-applies `status` every `every` s to units around `source`; returns an off function. */
  const aura = (source, { status, radius, faction = 'own', every = TICK, stacks = 1 } = {}) => {
    const a = { source, status, radius, faction, every, stacks, acc: every };
    auras.push(a);
    return () => {
      const i = auras.indexOf(a);
      if (i >= 0) auras.splice(i, 1);
    };
  };

  const auraTargets = (a) => {
    const src = a.source;
    const own = src.faction;
    const out = [];
    for (const u of K.store.with('unit')) {
      if (u.dead) continue;
      const ok =
        a.faction === 'foe'
          ? K.factions
            ? K.factions.isFoe(src, u)
            : u.faction !== own
          : u.faction === own;
      if (ok && flatDist(u.position, src.position) <= a.radius) out.push(u);
    }
    return out;
  };

  const tickAuras = (dt) => {
    for (let i = auras.length - 1; i >= 0; i -= 1) {
      const a = auras[i];
      if (a.source?.alive === false || a.source?.dead || a.source?.broken) auras.splice(i, 1);
    }
    for (const a of auras) {
      a.acc += dt;
      if (a.acc < a.every) continue;
      a.acc = 0;
      for (const u of auraTargets(a))
        apply(u, a.status, { dur: a.every * 2, stacks: a.stacks, src: a.source });
    }
  };

  const tickEntity = (e, dt) => {
    const list = e.status.list;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const x = list[i];
      const def = defOf(x.id) ?? {};
      if (def.dot || finite(def.hot)) {
        x.acc += dt;
        while (x.acc >= TICK && !e.dead) {
          x.acc -= TICK;
          if (def.dot) {
            const info = { from: x.src, kind: def.dot.kind ?? 'status', knock: 0 };
            K.health?.hurt(e, def.dot.perSec * TICK * x.stacks, info);
          }
          if (finite(def.hot)) K.health?.heal(e, def.hot * TICK * x.stacks, x.src);
        }
      }
      if (e.dead || !e.status) {
        clear(e);
        return;
      }
      if (x.left > 0) {
        x.left -= dt;
        if (x.left <= 0 && list[i] === x) drop(e, i, true);
      }
    }
  };

  const step = (dt) => {
    tickAuras(dt);
    for (const e of K.store.with('status')) if (e.status.list.length) tickEntity(e, dt);
  };

  return {
    apply,
    remove,
    clear,
    has,
    stacks: stacksOf,
    mods,
    aura,
    step,
    auras: () => auras.slice(),
  };
};

/** Kit module `status`. */
export default {
  id: 'status',
  needs: ['units'],
  tables: ['status'],
  schema: { status: STATUS_SCHEMA },
  install(K, table) {
    const api = createStatus(K, table);
    K.systems.add({ id: 'status_tick', phase: 'status', run: (k) => api.step(k.dt) });
    // A dead or despawned unit leaves `store.with('status')`: stop its looping VFX now.
    const gone = ({ e } = {}) => e && api.clear(e);
    api.offs = [K.on('unit:death', gone), K.on('unit:despawn', gone)];
    return api;
  },
  dispose(K) {
    for (const off of K.status?.offs ?? []) off();
    for (const e of K.store.with('status')) K.status.clear(e);
  },
};
