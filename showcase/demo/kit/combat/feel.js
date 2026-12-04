import { clamp } from '../util/math.js';

/**
 * Kit module `feel`: hitstop (siege `hitstopSystem` + `hitFeedback`
 * verbatim), a keyed time-scale stack (`push(key, scale)` / `pop(key)`; the radial menu's
 * slow-down) and presentation helpers (`shake`, `marker`, `flash`). `K.timeScale` is the
 * hitstop scale times the stack product. It is stored on `game.timeScale`, so every fixed
 * system's `dt`, `K.dt` and the physics step are scaled by it (D13).
 *
 * It listens to `combat:hit` from the player (hit feedback) and to `unit:damage` on the
 * player (flash + shake) unless the player defines its own `onHurt` hook (verbatim siege
 * hero, which already gives that feedback). Hitstop numbers come from `T.hero.hitstop`
 * (default `{ time: 0.06, scale: 0.05 }`).
 */

export const HITSTOP = Object.freeze({ time: 0.06, scale: 0.05 });
/** Feel runs at the clock phase after the intent drain (replaces siege order 5). */
export const FEEL_ORDER = 2.5;

export const createFeel = (K, cfg = {}) => {
  const hs = { ...HITSTOP, ...(cfg.hitstop || {}) };
  const stack = new Map();
  const state = { hitstop: 0, scale: hs.scale };

  const product = () => {
    let p = 1;
    for (const v of stack.values()) p *= v;
    return p;
  };

  const hitstop = (time, scale = hs.scale) => {
    state.hitstop = Math.max(state.hitstop, time);
    state.scale = scale;
  };

  const shake = (a) => K.svc.follow?.shake?.(a);
  const marker = (opts = {}) => K.svc.hud?.hitMarker?.(opts);
  const flash = (n) => K.svc.hud?.damageFlash?.(n);

  /** Siege `hitFeedback`: brief slow-motion on a landed player hit, shake and a marker. */
  const hitFeedback = (victims) => {
    if (!victims?.length) return;
    const killed = victims.some((v) => v.dead);
    hitstop(hs.time * (killed ? 1.6 : 1), hs.scale);
    shake(killed ? 0.35 : 0.2);
    marker({ kill: killed });
  };

  /** Siege `hitstopSystem` in unscaled step time, times the stack product. */
  const step = (dt) => {
    let base = 1;
    if (state.hitstop > 0) {
      state.hitstop = Math.max(0, state.hitstop - dt);
      base = state.scale ?? 0.05;
    }
    const p = stack.size ? product() : 1;
    K.timeScale = p === 1 ? base : base * p;
  };

  return {
    hitstop,
    hitFeedback,
    push: (key, scale) => {
      stack.set(key, scale);
    },
    pop: (key) => stack.delete(key),
    shake,
    marker,
    flash,
    step,
    get hitstopLeft() {
      return state.hitstop;
    },
  };
};

/** Kit module `feel`. */
export default {
  id: 'feel',
  install(K) {
    const api = createFeel(K, { hitstop: K.T.hero?.hitstop });
    K.systems.add({
      id: 'feel_hitstop',
      phase: 'clock',
      order: FEEL_ORDER,
      // Hitstop decays in real step time; every other fixed system steps on `K.timeScale`.
      realtime: true,
      run: (k, list, dt) => api.step(dt),
    });
    const offs = [
      K.on('combat:hit', ({ attacker, victims } = {}) => {
        if (attacker?.isPlayer) api.hitFeedback(victims);
      }),
      K.on('unit:damage', ({ e, amount } = {}) => {
        if (!e?.isPlayer || e.onHurt || !(amount > 0)) return;
        api.flash(clamp(amount / 40, 0.2, 1));
        api.shake(clamp(amount / 50, 0.15, 0.5));
      }),
    ];
    api.dispose = () => offs.forEach((off) => off());
    return api;
  },
  dispose: (K) => K.feel?.dispose?.(),
};
