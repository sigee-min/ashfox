import { finite, clamp } from '../util/math.js';

/**
 * Clock: time of day as a sim value `tod` in 0..1, read from the current
 * flow phase's `tod` (a number, or `[from, to]` interpolated over the phase `duration`) or a
 * `sky` verb override (`to(t | [from, to], { ease })`, which lasts until the next phase).
 * Frame side only (`sky` order 320) it calls `svc.sky.setTime(tod, { ease })` when tod moved
 * (`ease` = easing time constant in seconds; the override's, else `cfg.ease`) and
 * `svc.sky.tick(dt)` every frame, so the sky owns the easing and converges after a jump. `music(id | null)` switches the `'music'` audio loop channel; a phase's `music`
 * key is applied when the phase starts. Phases without a `tod` keep the tod the previous
 * phase ended on.
 */

const EPS = 1e-4;
/** Seconds the sky takes to cover ~63% of a time-of-day change (exponential easing). */
const DEFAULT_EASE = 0.6;

const wrap01 = (t) => (t >= 0 && t < 1 ? t : ((t % 1) + 1) % 1);

/** tod of a `tod` spec at fraction `f` of the phase. */
export const todAt = (spec, f) => {
  if (finite(spec)) return wrap01(spec);
  if (Array.isArray(spec) && spec.length >= 2) {
    const [a, b] = spec;
    return wrap01(a + (b - a) * clamp(f, 0, 1));
  }
  return null;
};

export const createClock = (K, cfg = {}) => {
  let base = finite(cfg.start) ? cfg.start : 0.5;
  let override = null;
  let music = undefined;
  let shown = null;
  const ease = cfg.ease ?? DEFAULT_EASE;
  const gain = cfg.musicGain ?? 0.35;

  const phaseFraction = () => {
    const d = K.flow?.def?.()?.duration;
    const t = K.flow?.time ?? 0;
    return d > 0 ? t / d : 0;
  };

  const tod = () => {
    if (override) return todAt(override.spec, phaseFraction()) ?? base;
    const spec = K.flow?.def?.()?.tod;
    const t = todAt(spec, phaseFraction());
    return t === null ? base : t;
  };

  const resolveMusic = (id) => {
    if (id == null) return null;
    const list = Array.isArray(id) ? id : [id];
    const has = K.svc.assets?.has;
    if (typeof has !== 'function') return list[0];
    return list.find((x) => has('sounds', x)) ?? (list.length === 1 ? list[0] : null);
  };

  const setMusic = (id) => {
    const hit = resolveMusic(id);
    if (hit === music) return music;
    music = hit;
    K.svc.audio.loop?.('music', hit, hit ? gain : 0);
    K.emit('clock:music', { id: hit });
    return music;
  };

  const onPhase = ({ from, to } = {}) => {
    // Phases without a tod keep the tod the old phase ended on (sim-derived, deterministic).
    const old = override?.spec ?? K.flow?.def?.(from)?.tod;
    const ended = todAt(old, K.flow?.def?.(from)?.duration > 0 ? 1 : 0);
    if (ended !== null) base = ended;
    override = null;
    const def = K.flow?.def?.(to);
    if (def && def.music !== undefined) setMusic(def.music);
  };

  const frame = (dt) => {
    const t = tod();
    if (shown === null || Math.abs(t - shown) >= EPS) {
      const first = shown === null;
      shown = t;
      const e = finite(override?.ease) ? override.ease : ease;
      K.svc.sky.setTime?.(t, { ease: first || K.svc.reducedMotion ? 0 : e });
    }
    K.svc.sky.tick?.(dt);
  };

  const off = K.on('flow:phase', onPhase);
  return {
    get tod() {
      return tod();
    },
    to: (spec, { ease: e } = {}) => {
      override = { spec, ease: e };
      return true;
    },
    music: setMusic,
    get current() {
      return music ?? null;
    },
    frame,
    dispose: () => {
      off();
      if (music) K.svc.audio.loop?.('music', null, 0);
    },
  };
};

/** Kit module `clock`. */
export default {
  id: 'clock',
  after: ['flow'],
  install(K) {
    const api = createClock(K, {});
    K.systems.add({ id: 'clock_sky', phase: 'sky', frame: (_K, _list, dt) => api.frame(dt) });
    return api;
  },
  dispose: (K) => K.clock?.dispose?.(),
};
