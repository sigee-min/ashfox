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

/** Canonical engine-agnostic wetness tuning contract (Layer 1 spec SSOT). */
export type WetnessTuningSpec = typeof WETNESS_TUNING;

/** Integration time constants and puddle curve projected from `WETNESS_TUNING` for runtime controllers. */
export const WETNESS_DYNAMICS = Object.freeze({
  wetSaturationRain: WETNESS_TUNING.wetSaturationRain,
  puddleThreshold: WETNESS_TUNING.puddleThreshold,
  puddleMaxCoverage: WETNESS_TUNING.puddleMaxCoverage,
  rainRampSec: WETNESS_TUNING.rainRampSec,
  wettingSec: WETNESS_TUNING.wettingSec,
  dryingSec: WETNESS_TUNING.dryingSec,
  puddleFillSec: WETNESS_TUNING.puddleFillSec,
  puddleDrainSec: WETNESS_TUNING.puddleDrainSec,
});

export type WetnessDynamicsSpec = typeof WETNESS_DYNAMICS;

/** Canonical uniform names every engine binds for the wetness shader core. */
export const WETNESS_UNIFORMS = Object.freeze({
  rainIntensity: 'uAshfoxRainIntensity',
  surfaceWetness: 'uAshfoxSurfaceWetness',
  puddleCoverage: 'uAshfoxPuddleCoverage',
  rippleTime: 'uAshfoxRippleTime',
  reflectionTier: 'uAshfoxReflectionTier',
});

const REFLECTION_TIERS: readonly AshfoxReflectionTier[] = ['off', 'puddle_env', 'ssr'];

/** Maps a reflection tier to its shader uniform scalar (`0 = off`, `1 = puddle_env`, `2 = ssr`). */
export const reflectionTierIndex = (tier: AshfoxReflectionTier): number => {
  const idx = REFLECTION_TIERS.indexOf(tier);
  return idx >= 0 ? idx : 1;
};

const toUnit = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
};

/** Maps a world weather preset name and precipitation intensity to target liquid-rain intensity. */
export const weatherRainTarget = (preset: string, precipIntensity = 0): number => {
  if (preset !== 'rain') return 0;
  return precipIntensity > 0 ? toUnit(precipIntensity, 1) : 1;
};

/** Largest internal sub-step; caps partition error far below perceptible levels. */
const WETNESS_SUBSTEP_SEC = 0.25;
/** Sub-step ceiling so pathological `dt` stays bounded; the integrator stays stable beyond it. */
const WETNESS_MAX_SUBSTEPS = 2048;

/**
 * Exact solution of `y' = (g(t) - y) / timeSec` over `dt` when the target `g`
 * moves linearly from `g0` to `g1`; reduces to plain exponential decay when
 * the target is constant.
 */
const approachMoving = (
  y0: number,
  g0: number,
  g1: number,
  dt: number,
  timeSec: number,
): number => {
  const decay = Math.exp(-dt / timeSec);
  const lag = ((g1 - g0) * timeSec * (1 - decay)) / dt;
  return g1 + (y0 - g0) * decay - lag;
};

/** Advances `y` toward a linearly moving target with separate rise and fall time constants. */
const approachAsymmetric = (
  y0: number,
  g0: number,
  g1: number,
  dt: number,
  riseSec: number,
  fallSec: number,
): number => approachMoving(y0, g0, g1, dt, (g0 + g1) / 2 > y0 ? riseSec : fallSec);

const puddleTargetFor = (wetness: number, t: WetnessDynamicsSpec): number =>
  (Math.max(0, wetness - t.puddleThreshold) / (1 - t.puddleThreshold)) * t.puddleMaxCoverage;

/**
 * Advances puddle coverage while surface wetness moves linearly from `w0` to
 * `w1`, splitting the interval where wetness crosses the puddle threshold so
 * the piecewise-linear puddle target is integrated exactly on each side.
 */
const advancePuddles = (
  p0: number,
  w0: number,
  w1: number,
  dt: number,
  t: WetnessDynamicsSpec,
): number => {
  const advance = (p: number, wa: number, wb: number, h: number): number =>
    h > 0
      ? approachAsymmetric(
          p,
          puddleTargetFor(wa, t),
          puddleTargetFor(wb, t),
          h,
          t.puddleFillSec,
          t.puddleDrainSec,
        )
      : p;
  const crosses = (w0 - t.puddleThreshold) * (w1 - t.puddleThreshold) < 0;
  if (!crosses) return advance(p0, w0, w1, dt);
  const split = (dt * (t.puddleThreshold - w0)) / (w1 - w0);
  return advance(advance(p0, w0, t.puddleThreshold, split), t.puddleThreshold, w1, dt - split);
};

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
 * Pure and frame-rate independent: rain ramps in closed form, and surface
 * wetness and puddle coverage integrate their moving targets over the whole
 * interval (fixed-size internal sub-steps, exact for linearly moving targets,
 * split at puddle-threshold crossings), so one long step and many short steps
 * over the same elapsed time agree. Surfaces wet quickly and dry slowly, while
 * puddles only fill once wetness exceeds the puddle threshold and lag behind it.
 */
export const stepWetnessState = (
  state: AshfoxWetnessState,
  targetRainIntensity: number,
  dt: number,
  dynamics: WetnessDynamicsSpec = WETNESS_DYNAMICS,
): AshfoxWetnessState => {
  const current = normalizeWetnessState(state);
  if (!Number.isFinite(dt) || dt <= 0) return current;
  const t = dynamics;
  const targetRain = toUnit(targetRainIntensity, 0);
  const rainAt = (elapsed: number): number =>
    targetRain + (current.rainIntensity - targetRain) * Math.exp(-elapsed / t.rainRampSec);
  const wetTargetAt = (elapsed: number): number =>
    Math.min(1, rainAt(elapsed) / t.wetSaturationRain);
  const steps = Math.min(WETNESS_MAX_SUBSTEPS, Math.max(1, Math.ceil(dt / WETNESS_SUBSTEP_SEC)));
  const h = dt / steps;
  let wetness = current.surfaceWetness;
  let puddles = current.puddleCoverage;
  for (let i = 0; i < steps; i += 1) {
    const w0 = wetness;
    wetness = approachAsymmetric(
      w0,
      wetTargetAt(i * h),
      wetTargetAt((i + 1) * h),
      h,
      t.wettingSec,
      t.dryingSec,
    );
    puddles = advancePuddles(puddles, w0, wetness, h, t);
  }
  return Object.freeze({
    rainIntensity: rainAt(dt),
    surfaceWetness: Math.min(1, Math.max(0, wetness)),
    puddleCoverage: Math.min(1, Math.max(0, puddles)),
    reflectionTier: current.reflectionTier,
  });
};

const WETNESS_RIPPLE_WRAP_SEC = 3600;

/**
 * Canonical global rain wetness runtime controller shared across worlds and downstream rain VFX.
 * Integrates rain ramp, surface wetting/drying, puddle lag/drainage, and ripple phase time.
 */
export class WetnessController {
  private state: AshfoxWetnessState;
  private targetRain: number;
  private rippleTime = 0;
  private readonly dynamics: WetnessDynamicsSpec;

  constructor(
    initial: Partial<AshfoxWetnessState> = DEFAULT_WETNESS_STATE,
    dynamics: WetnessDynamicsSpec = WETNESS_DYNAMICS,
  ) {
    this.state = normalizeWetnessState(initial);
    this.targetRain = this.state.rainIntensity;
    this.dynamics = dynamics;
  }

  getState(): AshfoxWetnessState {
    return this.state;
  }

  getTargetRain(): number {
    return this.targetRain;
  }

  getRippleTime(): number {
    return this.rippleTime;
  }

  setTargetRain(intensity: number): void {
    this.targetRain = toUnit(intensity, 0);
  }

  setWetness(partial: Partial<AshfoxWetnessState>): AshfoxWetnessState {
    this.state = normalizeWetnessState(partial, this.state);
    if (partial.rainIntensity !== undefined) {
      this.targetRain = this.state.rainIntensity;
    }
    return this.state;
  }

  update(dt: number): AshfoxWetnessState {
    if (!Number.isFinite(dt) || dt <= 0) return this.state;
    this.state = stepWetnessState(this.state, this.targetRain, dt, this.dynamics);
    if (this.state.rainIntensity > 0 || this.state.surfaceWetness > 0) {
      this.rippleTime = (this.rippleTime + dt) % WETNESS_RIPPLE_WRAP_SEC;
    }
    return this.state;
  }
}
