/**
 * Kit systems on top of `game.addSystem`: named phases map to fixed orders,
 * `needs` selects the id-ordered entity list from the store, `every` thins per-entity work
 * deterministically (`(frame + e.id) % every === 0`) and `budget` caps entities per step with
 * a stable rotating cursor by id. Per-step counters `{ ran, skipped }` and their peaks feed
 * the probe and the perf budgets.
 */

export const PHASES = Object.freeze({
  clock: 2,
  flow: 10,
  spawn: 14,
  sense: 16,
  brain: 20,
  act: 24,
  move: 30,
  squad: 34,
  econ: 40,
  shots: 110,
  remains: 120,
  status: 130,
  book: 140,
  cleanup: 190,
  render: 300,
  anim: 310,
  sky: 320,
  ui: 330,
  latch: 1000,
});

/** Flow order in siege legacy mode (hitstop, actors, flow 30, physics, shots, remains). */
export const LEGACY_FLOW_ORDER = 30;

const EMPTY = Object.freeze([]);

export const orderOf = (phase, flowOrder = 'kit') => {
  if (phase === 'flow' && flowOrder === 'legacy') return LEGACY_FLOW_ORDER;
  const order = PHASES[phase];
  if (order === undefined) throw new Error(`Unknown system phase ${phase}`);
  return order;
};

/** Applies `every` and `budget` to an id-ordered list; returns the entities to run. */
const select = (sys, list, frame, scratch) => {
  const { every, budget } = sys;
  let out = list;
  if (every) {
    scratch.length = 0;
    for (const e of list) {
      const n = typeof every === 'function' ? every(e) : every;
      if (!(n > 1) || (frame + e.id) % Math.floor(n) === 0) scratch.push(e);
    }
    out = scratch;
  }
  if (Number.isFinite(budget) && out.length > budget) {
    const start = out.findIndex((e) => e.id > sys.cursor);
    const from = start < 0 ? 0 : start;
    const picked = [];
    for (let i = 0; i < budget; i += 1) picked.push(out[(from + i) % out.length]);
    sys.cursor = picked[picked.length - 1].id;
    picked.sort((a, b) => a.id - b.id);
    out = picked;
  }
  return out;
};

export const createSystems = (K) => {
  const { game } = K;
  const counters = {};
  const peak = {};
  const entries = [];
  const flowOrder = K.spec?.sim?.flowOrder ?? 'kit';

  const count = (id, ran, skipped) => {
    const c = counters[id] ?? (counters[id] = { ran: 0, skipped: 0 });
    c.ran += ran;
    c.skipped += skipped;
    if (c.ran > (peak[id] ?? 0)) peak[id] = c.ran;
  };

  const listFor = (sys) => (sys.needs?.length ? K.store.with(...sys.needs) : EMPTY);

  const add = (sys) => {
    if (!sys?.id) throw new Error('kit system needs an id');
    const order = Number.isFinite(sys.order) ? sys.order : orderOf(sys.phase, flowOrder);
    const state = { ...sys, cursor: 0, scratch: [] };
    const platform = { name: sys.id, order, realtime: Boolean(sys.realtime) };
    if (sys.run) {
      platform.fixedUpdate = (g, dt) => {
        const all = listFor(state);
        const list = sys.needs?.length ? select(state, all, g.frame, state.scratch) : EMPTY;
        count(sys.id, sys.needs?.length ? list.length : 1, all.length - list.length);
        sys.run(K, list, dt);
      };
    }
    if (sys.frame) {
      platform.frameUpdate = (g, frameDt, alpha) => sys.frame(K, listFor(state), frameDt, alpha);
    }
    if (sys.dispose) platform.dispose = () => sys.dispose(K);
    const off = game.addSystem(platform);
    entries.push({ id: sys.id, order, needs: sys.needs ?? [] });
    return () => {
      off();
      const i = entries.findIndex((x) => x.id === sys.id);
      if (i >= 0) entries.splice(i, 1);
    };
  };

  // Resets the per-step counters before any kit system runs.
  game.addSystem({
    name: 'kit_counters',
    order: -1000,
    fixedUpdate() {
      for (const c of Object.values(counters)) {
        c.ran = 0;
        c.skipped = 0;
      }
    },
  });

  return {
    add,
    counters,
    peak,
    /** Registered kit systems in insertion order: `{ id, order, needs }`. */
    list: () => entries.slice(),
    /** Sum of this step's `ran` over systems whose `needs` include `name`. */
    ranWith: (name) =>
      entries.reduce((n, s) => n + (s.needs.includes(name) ? (counters[s.id]?.ran ?? 0) : 0), 0),
    resetPeak: () => {
      for (const k of Object.keys(peak)) delete peak[k];
    },
  };
};
