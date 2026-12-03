/**
 * Time-of-day adapter over the world atmosphere (`scripts/landing/viewer/worldAtmosphere.js`, injected by the site viewer). It blends the
 * compiled `manifest.worldState.timeStages` (dawn, noon, golden_hour, night) at any time
 * `t01` in [0, 1) (0 = midnight, 0.5 = noon) and pushes the plain stage through
 * `atmosphere.setStage`. Frame side only: the sim owns the time value (kit/flow/clock.js) and
 * never reads anything back from here. No three.js import, so it runs headless.
 */

const DEFAULT_STAGES = Object.freeze({
  dawn: {
    sunElevationDeg: 10,
    sunAzimuthDeg: 95,
    skyColor: '#6f87b2',
    horizonColor: '#f2b88a',
    fogColor: '#dfb89c',
    fogDensity: 0.0024,
    ambientRgb: [0.68, 0.62, 0.72],
  },
  noon: {
    sunElevationDeg: 58,
    sunAzimuthDeg: 205,
    skyColor: '#5c93d4',
    horizonColor: '#c6dff4',
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  golden_hour: {
    sunElevationDeg: 14,
    sunAzimuthDeg: 238,
    skyColor: '#5c72a4',
    horizonColor: '#f4b572',
    fogColor: '#e8c49e',
    fogDensity: 0.0022,
    ambientRgb: [0.82, 0.72, 0.62],
  },
  night: {
    sunElevationDeg: -14,
    sunAzimuthDeg: 315,
    skyColor: '#12182b',
    horizonColor: '#243052',
    fogColor: '#1d2642',
    fogDensity: 0.0028,
    ambientRgb: [0.24, 0.3, 0.46],
  },
});

/** Key times over one day; the curve wraps (t = 1 is midnight again). */
const KEYS = Object.freeze([
  [0, 'night'],
  [0.2, 'night'],
  [0.27, 'dawn'],
  [0.5, 'noon'],
  [0.7, 'golden_hour'],
  [0.8, 'night'],
  [1, 'night'],
]);

export const SKY_PRESETS = Object.freeze({
  night: 0,
  dawn: 0.27,
  day: 0.5,
  noon: 0.5,
  dusk: 0.7,
  golden_hour: 0.7,
});

const BAKE_STEP = 0.03;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const lerp = (a, b, t) => a + (b - a) * t;
const wrap01 = (t) => ((t % 1) + 1) % 1;
const smooth = (t) => t * t * (3 - 2 * t);
const circDist = (a, b) => {
  const d = Math.abs(wrap01(a) - wrap01(b));
  return Math.min(d, 1 - d);
};

const parseHex = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  const n = m ? parseInt(m[1], 16) : 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const toHex = (rgb) =>
  `#${rgb
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
const mixHex = (a, b, t) => {
  const pa = parseHex(a);
  const pb = parseHex(b);
  return toHex(pa.map((v, i) => lerp(v, pb[i], t)));
};
const mixDeg = (a, b, t) => {
  const d = ((((b - a) % 360) + 540) % 360) - 180;
  return (((a + d * t) % 360) + 360) % 360;
};

/** Mixes two plain stages (`t` = 0 gives `a`). */
export const mixStage = (a, b, t) => ({
  skyColor: mixHex(a.skyColor, b.skyColor, t),
  horizonColor: mixHex(a.horizonColor, b.horizonColor, t),
  fogColor: mixHex(a.fogColor, b.fogColor, t),
  fogDensity: lerp(a.fogDensity, b.fogDensity, t),
  ambientRgb: a.ambientRgb.map((v, i) => lerp(v, b.ambientRgb[i] ?? v, t)),
  sunAzimuthDeg: mixDeg(a.sunAzimuthDeg, b.sunAzimuthDeg, t),
  sunElevationDeg: lerp(a.sunElevationDeg, b.sunElevationDeg, t),
});

/** Named stages from the manifest, with compiler defaults for any missing field or stage. */
export const stagesOf = (manifest) => {
  const list = Array.isArray(manifest?.worldState?.timeStages)
    ? manifest.worldState.timeStages
    : [];
  const out = {};
  for (const [name, base] of Object.entries(DEFAULT_STAGES)) {
    const authored = list.find((s) => s?.stage === name) || {};
    const ambient = Array.isArray(authored.ambientRgb) ? authored.ambientRgb : base.ambientRgb;
    out[name] = {
      skyColor: authored.skyColor || base.skyColor,
      horizonColor: authored.horizonColor || base.horizonColor,
      fogColor: authored.fogColor || base.fogColor,
      fogDensity: finite(authored.fogDensity) ? authored.fogDensity : base.fogDensity,
      ambientRgb: base.ambientRgb.map((v, i) => (finite(ambient[i]) ? ambient[i] : v)),
      sunAzimuthDeg: finite(authored.sunAzimuthDeg) ? authored.sunAzimuthDeg : base.sunAzimuthDeg,
      sunElevationDeg: finite(authored.sunElevationDeg)
        ? authored.sunElevationDeg
        : base.sunElevationDeg,
    };
  }
  return out;
};

/** The plain stage at time `t01` (wrapped), smoothstepped between the day's key stages. */
export const resolveSkyStage = (stages, t01) => {
  const t = wrap01(finite(t01) ? t01 : 0.5);
  for (let i = 1; i < KEYS.length; i += 1) {
    const [t1, name1] = KEYS[i];
    if (t > t1) continue;
    const [t0, name0] = KEYS[i - 1];
    const u = t1 > t0 ? smooth((t - t0) / (t1 - t0)) : 0;
    return mixStage(stages[name0], stages[name1], u);
  }
  return mixStage(stages.night, stages.night, 0);
};

const presetTime = (name) => (Object.hasOwn(SKY_PRESETS, name) ? SKY_PRESETS[name] : null);

/** Start time: the compiled `worldState.defaultStage` key time, noon when the manifest has none. */
const startTime = (manifest) => presetTime(manifest?.worldState?.defaultStage) ?? 0.5;

/** Nearest preset name to `t` within 0.02, else null. */
const presetAt = (t) => {
  for (const [name, at] of Object.entries(SKY_PRESETS)) if (circDist(t, at) < 0.02) return name;
  return null;
};

/**
 * @param {{atmosphere?:{setStage?:Function}|null, manifest?:object|null}} opts
 */
export const createSky = ({ atmosphere = null, manifest = null } = {}) => {
  const stages = stagesOf(manifest);
  let t = startTime(manifest);
  let applied = null;
  let live = false;
  let bakedAt = null;

  const push = (target, blend, forceBake) => {
    const keep = finite(blend) ? Math.min(0.999, Math.max(0, blend)) : 0;
    applied = applied && keep > 0 ? mixStage(applied, target, 1 - keep) : target;
    const bake = forceBake || bakedAt == null || circDist(bakedAt, t) >= BAKE_STEP;
    live = Boolean(atmosphere?.setStage?.(applied, { bake }));
    if (!live) bakedAt = null;
    else if (bake) bakedAt = t;
    return live;
  };

  return {
    /**
     * Applies time `t01`. `blend` in [0, 1) is the share of the previously applied stage kept
     * this call (0 snaps; e.g. 0.9 eases toward the target over successive frames).
     */
    setTime: (t01, { blend = 0 } = {}) => {
      if (!finite(t01)) return false;
      t = wrap01(t01);
      return push(resolveSkyStage(stages, t), blend, false);
    },
    /** Jumps to a named time ('day', 'dusk', 'night', 'dawn'); unknown names are ignored. */
    preset: (name) => {
      const at = presetTime(name);
      if (at == null) return false;
      t = at;
      applied = null;
      return push(resolveSkyStage(stages, t), 0, true);
    },
    getState: () => ({ t, preset: presetAt(t), stage: applied, live }),
  };
};

/** Headless sky: same API, records every call in `.calls` and resolves stages without output. */
export const createNullSky = ({ manifest = null } = {}) => {
  const stages = stagesOf(manifest);
  const calls = [];
  let t = startTime(manifest);
  let stage = null;
  return {
    isNull: true,
    calls,
    setTime: (t01, { blend = 0 } = {}) => {
      calls.push({ op: 'setTime', t: t01, blend });
      if (!finite(t01)) return false;
      t = wrap01(t01);
      stage = resolveSkyStage(stages, t);
      return false;
    },
    preset: (name) => {
      calls.push({ op: 'preset', name });
      const at = presetTime(name);
      if (at == null) return false;
      t = at;
      stage = resolveSkyStage(stages, t);
      return false;
    },
    getState: () => ({ t, preset: presetAt(t), stage, live: false }),
  };
};
