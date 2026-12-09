/** Reflection quality tier a host may grant to wet surfaces and puddles. */
export type AshfoxReflectionTier = 'off' | 'puddle_env' | 'ssr';

/** Global rain wetness state shared by every engine SDK; all scalars are in [0, 1]. */
export interface AshfoxWetnessState {
  readonly rainIntensity: number;
  readonly surfaceWetness: number;
  readonly puddleCoverage: number;
  readonly reflectionTier: AshfoxReflectionTier;
}

export const DEFAULT_WETNESS_STATE: AshfoxWetnessState = Object.freeze({
  rainIntensity: 0,
  surfaceWetness: 0,
  puddleCoverage: 0,
  reflectionTier: 'puddle_env',
});

/**
 * Porosity, puddle, roughness and time constants for the wetness model.
 * Time constants are exponential e-folding times in seconds.
 */
export const WETNESS_TUNING = Object.freeze({
  porosityDarkening: 0.42,
  roughnessDrop: 0.65,
  minWetRoughness: 0.08,
  normalFlatten: 0.7,
  wetSaturationRain: 0.4,
  puddleThreshold: 0.55,
  puddleMaxCoverage: 0.85,
  rainRampSec: 4,
  wettingSec: 18,
  dryingSec: 90,
  puddleFillSec: 60,
  puddleDrainSec: 240,
  rippleFrequency: 9,
  rippleSpeed: 1.6,
  verticalSheenGain: 0.35,
  skyExposureDryCutoff: 0.02,
});

/** Canonical uniform names every engine binds for the wetness shader core. */
export const WETNESS_UNIFORMS = Object.freeze({
  rainIntensity: 'uAshfoxRainIntensity',
  surfaceWetness: 'uAshfoxSurfaceWetness',
  puddleCoverage: 'uAshfoxPuddleCoverage',
  rippleTime: 'uAshfoxRippleTime',
  reflectionTier: 'uAshfoxReflectionTier',
});

const REFLECTION_TIERS: readonly AshfoxReflectionTier[] = ['off', 'puddle_env', 'ssr'];

const toUnit = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
};

const approach = (current: number, target: number, dt: number, timeSec: number): number =>
  target + (current - target) * Math.exp(-dt / timeSec);

/** Clamps a partial wetness state onto `base`, rejecting non-finite scalars and unknown tiers. */
export const normalizeWetnessState = (
  partial: Partial<AshfoxWetnessState>,
  base: AshfoxWetnessState = DEFAULT_WETNESS_STATE,
): AshfoxWetnessState => {
  const tier = partial.reflectionTier;
  return Object.freeze({
    rainIntensity: toUnit(partial.rainIntensity, base.rainIntensity),
    surfaceWetness: toUnit(partial.surfaceWetness, base.surfaceWetness),
    puddleCoverage: toUnit(partial.puddleCoverage, base.puddleCoverage),
    reflectionTier:
      tier !== undefined && REFLECTION_TIERS.includes(tier) ? tier : base.reflectionTier,
  });
};

/**
 * Advances the wetness state by `dt` seconds toward `targetRainIntensity`.
 *
 * Pure and frame-rate independent: surfaces wet quickly and dry slowly, while
 * puddles only fill once wetness exceeds the puddle threshold and lag behind it.
 */
export const stepWetnessState = (
  state: AshfoxWetnessState,
  targetRainIntensity: number,
  dt: number,
): AshfoxWetnessState => {
  const current = normalizeWetnessState(state);
  if (!Number.isFinite(dt) || dt <= 0) return current;
  const t = WETNESS_TUNING;
  const rain = approach(current.rainIntensity, toUnit(targetRainIntensity, 0), dt, t.rainRampSec);
  const wetTarget = Math.min(1, rain / t.wetSaturationRain);
  const wetTime = wetTarget > current.surfaceWetness ? t.wettingSec : t.dryingSec;
  const wetness = approach(current.surfaceWetness, wetTarget, dt, wetTime);
  const pooled = Math.max(0, (wetness - t.puddleThreshold) / (1 - t.puddleThreshold));
  const puddleTarget = pooled * t.puddleMaxCoverage;
  const puddleTime = puddleTarget > current.puddleCoverage ? t.puddleFillSec : t.puddleDrainSec;
  return Object.freeze({
    rainIntensity: rain,
    surfaceWetness: wetness,
    puddleCoverage: approach(current.puddleCoverage, puddleTarget, dt, puddleTime),
    reflectionTier: current.reflectionTier,
  });
};
