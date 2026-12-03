import { layoutName } from './layout.js';
import { flatDist, finite } from '../util/math.js';

/**
 * Interact spots (contract §6.4): `add({ id, at, radius = 2.2, label, when, intent })`.
 * `at` is a layout point (or `'layout.<name>'`) or an entity; `when` is `{ phase }` (a phase
 * id or list) or `fn(K) → bool`; `intent` is `{ kind, payload }`. Each step the focus is the
 * nearest enabled spot within its radius of the player (ties → the earlier spot). On the
 * interact edge (`K.hero.edge('interact')`, else the input's `pressed('interact')` latched
 * once per frame) the spot's intent is pushed with `K.intent`. Intent `use {spot}` does the
 * same for scripted bots. Emits `interact:focus {id | null}` and `interact:use {id}`.
 */

const RADIUS = 2.2;

export const createInteract = (K) => {
  const spots = [];
  let focus = null;
  let latched = false;

  const posOf = (spot) => {
    const a = spot.at;
    if (a?.position) return a.alive === false || a.dead ? null : a.position;
    if (typeof a === 'string') return K.L?.has?.(a) ? K.L.point(layoutName(a)) : null;
    return a && finite(a.x) && finite(a.z) ? a : null;
  };

  const enabled = (spot) => {
    const w = spot.when;
    if (!w) return true;
    if (typeof w === 'function') return Boolean(w(K));
    if (w.phase != null) {
      const list = Array.isArray(w.phase) ? w.phase : [w.phase];
      if (!list.includes(K.flow?.phase)) return false;
    }
    return true;
  };

  const add = (def) => {
    if (!def?.id) throw new Error('interact.add needs an id');
    const spot = {
      id: def.id,
      at: def.at,
      radius: finite(def.radius) ? def.radius : RADIUS,
      label: def.label ?? null,
      key: def.key ?? 'E',
      when: def.when ?? null,
      intent: def.intent ?? null,
    };
    const i = spots.findIndex((s) => s.id === spot.id);
    if (i >= 0) spots[i] = spot;
    else spots.push(spot);
    return spot;
  };

  const remove = (id) => {
    const i = spots.findIndex((s) => s.id === id);
    if (i >= 0) spots.splice(i, 1);
    if (focus?.id === id) setFocus(null);
  };

  const setFocus = (spot) => {
    if (spot === focus) return;
    focus = spot;
    K.emit('interact:focus', { id: spot?.id ?? null });
  };

  /** Nearest enabled spot within its radius of `who` (ties → earlier spot). */
  const nearest = (who) => {
    const p = who?.position;
    if (!p || who.dead) return null;
    let best = null;
    let bestD = Infinity;
    for (const s of spots) {
      if (!enabled(s)) continue;
      const at = posOf(s);
      if (!at) continue;
      const d = flatDist(p, at);
      if (d <= s.radius && d < bestD) [best, bestD] = [s, d];
    }
    return best;
  };

  const use = (id) => {
    const spot = spots.find((s) => s.id === id);
    if (!spot) return 'no spot';
    if (!enabled(spot)) return 'disabled';
    const p = K.units?.player;
    const at = posOf(spot);
    if (p && at && flatDist(p.position, at) > spot.radius + 0.5) return 'too far';
    K.emit('interact:use', { id: spot.id });
    if (spot.intent?.kind) K.intent(spot.intent.kind, spot.intent.payload ?? null);
    return true;
  };

  const edge = () => {
    if (K.hero?.edge) return Boolean(K.hero.edge('interact'));
    if (latched) return false;
    const hit = Boolean(K.svc.input?.pressed?.('interact'));
    if (hit) latched = true;
    return hit;
  };

  const step = () => {
    setFocus(nearest(K.units?.player));
    if (focus && edge()) {
      K.emit('interact:use', { id: focus.id });
      if (focus.intent?.kind) K.intent(focus.intent.kind, focus.intent.payload ?? null);
    }
  };

  return {
    add,
    remove,
    use,
    step,
    nearest,
    enabled,
    list: () => spots.slice(),
    get focus() {
      return focus;
    },
    /** Frame-side latch reset (siege-style edge latch, order 1000). */
    unlatch: () => {
      latched = false;
    },
  };
};

/** Kit module `interact`. */
export default {
  id: 'interact',
  needs: ['intents', 'units'],
  after: ['hero'],
  install(K) {
    const api = createInteract(K);
    K.intents.on('use', (k, p) => api.use(p?.spot));
    K.systems.add({ id: 'interact', phase: 'econ', run: () => api.step() });
    K.systems.add({ id: 'interact_latch', phase: 'latch', frame: () => api.unlatch() });
    return api;
  },
};
