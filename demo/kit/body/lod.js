import { list, num, int, obj, opt, str } from '../schema.js';

/**
 * Kit module `lod` (contract §6.1, D9): sim-only LOD tiers keyed on `K.focus` (the player),
 * never the camera. Tier 0 within `near` (or targeting / targeted by the player, or an
 * elite tag), tier 1 up to `mid`, tier 2 beyond; demotion waits `hysteresis` metres.
 * Each unit is re-staged every `restage` steps, staggered by `id % restage`, and on spawn.
 * Effects: brain rate (`rate(e)`: 1, 4, 12 steps) and the mover (`body_move` uses
 * `tier(e)` and `budget()`: tier 0 KCC, tier 1 KCC within the budget else rail, tier 2
 * rail). Inline mode (`sim.move: 'inline'`) has no LOD: every unit is tier 0 and the
 * budget is unlimited.
 */

export const LOD = Object.freeze({
  near: 28,
  mid: 70,
  hysteresis: 5,
  restage: 30,
  kccBudget: 48,
  elite: ['boss', 'large'],
});

export const LOD_SCHEMA = obj({
  near: opt(num()),
  mid: opt(num()),
  hysteresis: opt(num()),
  restage: opt(int(30, { min: 1 })),
  kccBudget: opt(int()),
  elite: opt(list(str())),
});

export const RATES = Object.freeze([1, 4, 12]);

export const createLod = (K, cfg = {}) => {
  const C = { ...LOD, ...(cfg || {}) };
  if (Number.isFinite(K.spec?.perf?.kccPerStep) && !cfg?.kccBudget)
    C.kccBudget = K.spec.perf.kccPerStep;
  const inline = K.spec?.sim?.move !== 'deferred';
  const elite = new Set(C.elite);

  const engaged = (e) => {
    const p = K.units?.player;
    if (!p || p === e) return Boolean(p);
    return e.target === p || p.target === e || p.lock === e;
  };

  /** Pure tier rule from the distance to the focus and the current tier. */
  const tierFor = (e, d, cur = 0) => {
    if (e.isPlayer || engaged(e)) return 0;
    for (const t of e.tags || []) if (elite.has(t)) return 0;
    const near = cur === 0 ? C.near + C.hysteresis : C.near;
    if (d <= near) return 0;
    const mid = cur <= 1 ? C.mid + C.hysteresis : C.mid;
    return d <= mid ? 1 : 2;
  };

  const stage = (e) => {
    const f = K.focus;
    const d = Math.hypot(e.position.x - f.x, e.position.z - f.z);
    const cur = e.lod?.tier ?? 0;
    const next = tierFor(e, d, cur);
    if (e.lod) e.lod.tier = next;
    return next;
  };

  const step = (frame) => {
    if (inline) return;
    for (const e of K.store.with('lod')) if ((frame + e.id) % C.restage === 0) stage(e);
  };

  const tier = (e) => (inline ? 0 : (e?.lod?.tier ?? 0));

  return {
    config: C,
    tier,
    tierFor,
    stage,
    step,
    /** Brain thinking period in steps (1, 4 or 12). */
    rate: (e) => RATES[tier(e)] ?? 1,
    /** KCC moves allowed per step (Infinity in inline mode). */
    budget: () => (inline ? Infinity : C.kccBudget),
    get inline() {
      return inline;
    },
  };
};

/** Kit module `lod`. Every unit gets the `lod` component `{ kind, tier }` on spawn. */
export default {
  id: 'lod',
  needs: ['units'],
  tables: ['lod'],
  schema: { lod: LOD_SCHEMA },
  install(K, cfg) {
    const api = createLod(K, cfg);
    const off = K.on('unit:spawn', ({ e } = {}) => {
      if (!e) return;
      K.store.add(e, 'lod', { kind: e.unit?.spec?.lod ?? 'hero', tier: 0 });
      if (!api.inline) api.stage(e);
    });
    K.systems.add({
      id: 'kit_lod',
      phase: 'sense',
      order: 16.5,
      run: (k) => api.step(k.game.frame),
    });
    api.dispose = off;
    return api;
  },
  dispose: (K) => K.lod?.dispose?.(),
};
