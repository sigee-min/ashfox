/**
 * Base HUD view composer (moved from the siege `view`). `compose()` returns the platform
 * HUD keys (hp, hpMax, stamina, staminaMax, abilityCd, abilityCdMax, wave, waves, enemies,
 * allies, objective, combo, time, phase, dead, feed, stats), each installed module's
 * `view(K)` under its id, `widgets: { [id]: model }` from registered parts, and finally the
 * game's `spec.view(K, base)` override. Reads optional module APIs defensively so a game
 * with few modules still gets a complete numeric view.
 */

const COMBO_WINDOW = 1.2;

const abilityId = (K) => {
  const bind = K.spec?.hero?.bind?.ability;
  return typeof bind === 'string' && bind.startsWith('ability:') ? bind.slice(8) : null;
};

const count = (K, pred) => {
  let n = 0;
  for (const e of K.store.with('unit')) if (pred(e)) n += 1;
  return n;
};

/** The base HUD keys only (no module slices, widgets or game override). */
export const baseView = (K) => {
  const { game } = K;
  const p = K.units?.player ?? null;
  const pf = p?.faction ?? null;
  const id = abilityId(K);
  const ability = id ? K.T.abilities?.[id] : null;
  const foes = count(K, (e) => pf != null && e.faction !== pf);
  const remaining = K.waves?.remaining?.();
  const wave = K.flow?.n ?? 0;
  const stats = { ...(K.book?.stats ?? {}), time: game.time, wave };
  return {
    hp: p ? Math.max(0, Math.round(p.hp ?? 0)) : 0,
    hpMax: p?.maxHp ?? 0,
    stamina: p ? Math.round(p.stamina ?? 0) : 0,
    staminaMax: p?.maxStamina ?? 0,
    abilityCd: p && id ? (K.abilities?.cd?.(p, id) ?? 0) : 0,
    abilityCdMax: (p && id ? K.abilities?.cdMax?.(p, id) : null) ?? ability?.cooldown ?? 0,
    wave,
    waves: K.flow?.total ?? K.T.flow?.total ?? 0,
    enemies: Number.isFinite(remaining) ? remaining : foes,
    allies: count(K, (e) => pf != null && e.faction === pf && !e.isPlayer),
    objective: K.flow?.objective?.() ?? '',
    combo: p && p.combo > 1 && game.time - (p.comboAt ?? -Infinity) < COMBO_WINDOW ? p.combo : 0,
    time: game.time,
    phase: K.flow?.phase ?? 'start_menu',
    dead: Boolean(p?.dead),
    feed: K.book?.lines?.() ?? [],
    stats,
  };
};

export const createView = (K) => {
  const parts = new Map();
  const compose = () => {
    const base = baseView(K);
    for (const m of K.modules ?? []) {
      if (typeof m.view !== 'function') continue;
      const slice = m.view(K);
      if (slice !== undefined) base[m.id] = slice;
    }
    const widgets = {};
    for (const [id, fn] of parts) {
      const model = fn(K, base);
      if (model !== undefined) widgets[id] = model;
    }
    base.widgets = widgets;
    const custom = K.spec?.view;
    return typeof custom === 'function' ? (custom(K, base) ?? base) : base;
  };
  return {
    compose,
    /** Registers a widget model slice: `fn(K, base) → model` lands in `view.widgets[id]`. */
    part: (id, fn) => {
      parts.set(id, fn);
      return () => parts.delete(id);
    },
    parts: () => [...parts.keys()],
  };
};

/** Kit module `view`: the HUD view composer. */
export default {
  id: 'view',
  install: (K) => createView(K),
};
