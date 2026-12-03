/**
 * Deterministic perf counters for the soak test and `bench.mjs`: per-step peaks of KCC
 * moves, rays and overlaps (from `physics.stats`), brains run, entities, units, live shots by
 * mode and corpses. `time(id, fn)` samples wall time when `performance` exists; it feeds
 * `bench.mjs` only and never the sim.
 */

const KEYS = [
  'kccMoves',
  'rays',
  'overlaps',
  'brains',
  'entities',
  'units',
  'shotsBody',
  'shotsRay',
  'corpses',
];

const zero = () => Object.fromEntries(KEYS.map((k) => [k, 0]));

export const createProbe = (K) => {
  const peak = zero();
  const last = zero();
  const walls = new Map();

  const sample = () => {
    const stats = K.svc.physics?.stats;
    last.kccMoves = stats?.kccMoves ?? 0;
    last.rays = stats?.rays ?? 0;
    last.overlaps = stats?.overlaps ?? 0;
    last.brains = K.systems.ranWith('brain');
    last.entities = K.game.entities.size;
    last.units = K.store.count('unit');
    let body = 0;
    let ray = 0;
    for (const e of K.store.with('shot')) {
      if (e.shot?.mode === 'ray') ray += 1;
      else body += 1;
    }
    last.shotsBody = body;
    last.shotsRay = ray;
    last.corpses = K.store.with('corpse').length;
    for (const k of KEYS) if (last[k] > peak[k]) peak[k] = last[k];
    // physics.stats resets inside physics.step; its own peak covers moves made before it.
    for (const k of ['kccMoves', 'rays', 'overlaps']) {
      const p = stats?.peak?.[k];
      if (Number.isFinite(p) && p > peak[k]) peak[k] = p;
    }
  };

  const time = (id, fn) => {
    if (typeof performance === 'undefined' || typeof performance.now !== 'function') return fn();
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      const dt = performance.now() - t0;
      const w = walls.get(id) ?? { n: 0, total: 0, max: 0 };
      w.n += 1;
      w.total += dt;
      if (dt > w.max) w.max = dt;
      walls.set(id, w);
    }
  };

  return {
    sample,
    /** Peak per-step counters since the last reset. */
    counters: () => ({ ...peak }),
    /** Counters of the most recent step. */
    current: () => ({ ...last }),
    reset: () => {
      Object.assign(peak, zero());
      const physics = K.svc.physics;
      if (physics?.stats?.resetPeak) physics.stats.resetPeak();
      else physics?.resetPeak?.();
      K.systems.resetPeak();
    },
    time,
    /** Wall-time samples `{ [id]: { n, total, max } }` (ms; bench only). */
    walls: () => Object.fromEntries(walls),
  };
};
