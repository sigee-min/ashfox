import { any, int, list, map, num, obj, oneOf, opt, str } from '../schema.js';
import { finite } from '../util/math.js';
import { layoutName } from '../world/layout.js';
import { registerAction } from '../flow/verbs.js';
import { createBeats } from './beats.js';

/**
 * Waves (contract §6.4, §7.5): a per-wave spawn queue released from gates on a cadence.
 * `start(setId, n)` builds wave `n` of a set (the last entry repeats past the end):
 * - `mix: 'trail'` interleaves each later `fixed` entry into the first one with siege's
 *   sapper formula (`at = min(len, round((i + 1) * lead / (count + 1)))`, insert at `at + i`);
 * - `mix: 'fixed'` queues the `fixed` entries in order (an entry's `after` holds it until that
 *   many seconds into the wave);
 * - `mix: 'budget'` queues `fixed` first, then spends `budget` points on `weights` with
 *   `costs`, drawn on `K.rng('spawn')`. A `boss` unit is queued last.
 * Release: while units are queued and fewer than `cap` wave units live, `spawnT -= dt`; at
 * `<= 0` it resets to `spawnEvery * rng.range(cadence)` (`K.rng('waves')`), then the head unit
 * spawns at its gate plus `rng.spread(jitter)` on x and z. The first release is on the first
 * step after `start`. `cleared()` holds once the queue is empty and no wave unit lives.
 * In siege legacy mode (`sim.flowOrder: 'legacy'`) the system runs at order 30, before flow.
 */

const ENTRY = obj({
  budget: opt(num(undefined, { min: 0 })),
  mix: str('fixed'),
  weights: opt(map(num(undefined, { min: 0 }))),
  fixed: opt(
    list(
      obj({
        unit: str(),
        count: int(1, { min: 0 }),
        gate: opt(str()),
        after: opt(num(undefined, { min: 0 })),
        over: opt(any()),
      }),
    ),
  ),
  gates: opt(map(num(undefined, { min: 0 }))),
  beats: opt(list(obj({ at: str(), do: list(list(any())), id: opt(str()) }))),
  boss: opt(str()),
  yaw: opt(num()),
  over: opt(any()),
});

export const WAVES_SCHEMA = obj({
  gates: map(any(), () => ({})),
  costs: map(num(undefined, { min: 0 }), () => ({})),
  cap: int(120, { min: 1 }),
  cadence: list(num(), () => [0.7, 1.3]),
  spawnEvery: num(1.1, { min: 0 }),
  jitter: opt(oneOf([num(), list(num())])),
  yaw: opt(num()),
  faction: opt(str()),
  sets: map(list(ENTRY), () => ({})),
});

const jitterOf = (j) => {
  if (finite(j)) return [j, j];
  if (Array.isArray(j)) return [j[0] ?? 0, j[1] ?? j[0] ?? 0];
  return [0, 0];
};

/** Siege's trail interleave: later entries trail the lead entry's rush. */
export const trailQueue = (lead, trails) => {
  const out = [];
  for (let i = 0; i < lead.count; i += 1) out.push(lead);
  for (const t of trails) {
    for (let i = 0; i < t.count; i += 1) {
      const at = Math.min(out.length, Math.round(((i + 1) * lead.count) / (t.count + 1)));
      out.splice(at + i, 0, t);
    }
  }
  return out;
};

const weighted = (rng, entries) => {
  let sum = 0;
  for (const [, w] of entries) sum += w;
  if (sum <= 0) return null;
  let r = rng.next() * sum;
  for (const [k, w] of entries) {
    r -= w;
    if (r < 0) return k;
  }
  return entries[entries.length - 1][0];
};

/** Spends `budget` points on `weights` (only units costing at most what is left). */
export const budgetUnits = (rng, budget, weights, costs) => {
  const out = [];
  let left = budget;
  for (let guard = 0; guard < 4096; guard += 1) {
    const fit = Object.entries(weights || {}).filter(
      ([u, w]) => w > 0 && (costs?.[u] ?? 1) > 0 && (costs?.[u] ?? 1) <= left,
    );
    if (!fit.length) break;
    const u = weighted(rng, fit);
    if (u == null) break;
    out.push(u);
    left -= costs?.[u] ?? 1;
  }
  return out;
};

export const createWaves = (K, cfg = {}) => {
  const sets = cfg.sets || {};
  const gateIds = Object.keys(cfg.gates || {});
  const [c0, c1] = cfg.cadence?.length >= 2 ? cfg.cadence : [0.7, 1.3];
  const [jx, jz] = jitterOf(cfg.jitter);
  const cap = cfg.cap ?? 120;
  const every = cfg.spawnEvery ?? 1.1;

  let setId = null;
  let n = 0;
  let entry = null;
  let queue = [];
  let spawnT = 0;
  let time = 0;
  let planned = 0;
  let spawned = 0;
  let active = false;
  let begun = false;
  let beats = null;
  const live = new Set();

  const gatePoint = (id) => {
    const v = cfg.gates?.[id] ?? id;
    let p = v;
    if (typeof v === 'string') p = K.L?.point?.(layoutName(v)) ?? K.L?.get?.(layoutName(v));
    if (Array.isArray(p)) p = p.length ? p[K.rng('waves').int(0, p.length - 1)] : null;
    if (!p || !finite(p.x) || !finite(p.z)) throw new Error(`waves: bad gate ${id}`);
    return p;
  };

  const pickGate = (item) => {
    if (item.gate) return item.gate;
    const w = Object.entries(entry?.gates || {}).filter(([, x]) => x > 0);
    if (w.length > 1) return weighted(K.rng('waves'), w);
    if (w.length === 1) return w[0][0];
    return gateIds[0] ?? null;
  };

  const buildQueue = (e) => {
    const fixed = (e.fixed || []).filter((f) => f.count > 0);
    let items = [];
    if (e.mix === 'trail' && fixed.length) items = trailQueue(fixed[0], fixed.slice(1));
    else for (const f of fixed) for (let i = 0; i < f.count; i += 1) items.push(f);
    let out = items.map((f) => ({ unit: f.unit, gate: f.gate, after: f.after, over: f.over }));
    if (e.mix === 'budget' && e.budget > 0) {
      const units = budgetUnits(K.rng('spawn'), e.budget, e.weights, cfg.costs);
      out = out.concat(units.map((unit) => ({ unit })));
    }
    if (e.boss) out.push({ unit: e.boss, boss: true });
    for (const item of out) item.gate = pickGate(item);
    return out;
  };

  const release = (item, gate = item.gate) => {
    const rng = K.rng('waves');
    const g = gatePoint(gate);
    const x = g.x + (jx ? rng.spread(jx) : 0);
    const z = g.z + (jz ? rng.spread(jz) : 0);
    const yaw = entry?.yaw ?? cfg.yaw ?? (finite(g.yaw) ? g.yaw : 0);
    const over = { ...(entry?.over || {}), ...(item.over || {}), wave: n };
    if (cfg.faction && over.faction === undefined) over.faction = cfg.faction;
    if (item.boss) over.boss = true;
    const e = K.units.spawn(item.unit, { x, z, yaw }, over);
    e.wave = n;
    // A phased boss brain keeps its state in `e.boss`; only flag units that have none.
    if (item.boss && e.boss == null) e.boss = true;
    live.add(e);
    spawned += 1;
    K.emit('wave:spawn', { e, n, gate });
    return e;
  };

  const aliveCount = () => {
    let a = 0;
    for (const e of live) if (e.alive !== false && !e.dead) a += 1;
    return a;
  };

  const forget = ({ e } = {}) => {
    if (e) live.delete(e);
  };
  const offs = [K.on('unit:death', forget), K.on('unit:despawn', forget)];

  const start = (id, waveN = 1) => {
    const lists = sets[id];
    if (!lists?.length) throw new Error(`waves: unknown set ${id}`);
    beats?.dispose();
    setId = id;
    n = waveN;
    entry = lists[Math.max(0, Math.min(lists.length, waveN) - 1)];
    queue = buildQueue(entry);
    planned = queue.length;
    spawned = 0;
    spawnT = 0;
    time = 0;
    active = true;
    begun = true;
    beats = createBeats(K, entry.beats, { set: id, n, total: K.flow?.total, phase: K.flow?.phase });
    K.emit('wave:start', { set: id, n, budget: entry.budget ?? planned });
    return true;
  };

  const cleared = () => begun && queue.length === 0 && aliveCount() === 0;

  const step = (dt) => {
    if (!active) return;
    time += dt;
    beats?.step({ spawned, planned, time });
    if (queue.length) {
      if (aliveCount() >= cap) return;
      spawnT -= dt;
      if (spawnT > 0) return;
      const head = queue[0];
      if (finite(head.after) && time < head.after) return;
      spawnT = every * K.rng('waves').range(c0, c1);
      queue.shift();
      release(head);
      return;
    }
    if (aliveCount() === 0) {
      active = false;
      K.emit('wave:clear', { n, set: setId });
    }
  };

  /** Spawns `count` units now (beats, scripted events); they count as alive wave units. */
  const inject = (unit, count = 1, gate = null, over = {}) => {
    const out = [];
    for (let i = 0; i < count; i += 1) {
      out.push(release({ unit, over, gate: gate ?? pickGate({}) }));
    }
    if (out.length && begun && !active && queue.length === 0) active = true;
    return out;
  };

  return {
    start,
    step,
    inject,
    cleared,
    remaining: () => queue.length + aliveCount(),
    queued: () => queue.length,
    alive: aliveCount,
    get active() {
      return active;
    },
    get set() {
      return setId;
    },
    get n() {
      return n;
    },
    get spawned() {
      return spawned;
    },
    get planned() {
      return planned;
    },
    dispose: () => {
      beats?.dispose();
      offs.forEach((off) => off());
    },
  };
};

registerAction('spawn', (K, unit, count = 1, gate = null, over = {}) =>
  K.waves?.inject?.(unit, count, gate, over),
);

/** Kit module `waves`. */
export default {
  id: 'waves',
  needs: ['units'],
  tables: ['waves'],
  schema: { waves: WAVES_SCHEMA },
  install(K, cfg) {
    const api = createWaves(K, cfg || {});
    const legacy = K.spec?.sim?.flowOrder === 'legacy';
    K.systems.add({
      id: 'waves',
      phase: 'spawn',
      ...(legacy ? { order: 30 } : {}),
      run: (k, l, dt) => api.step(dt),
    });
    return api;
  },
  dispose: (K) => K.waves?.dispose?.(),
};
