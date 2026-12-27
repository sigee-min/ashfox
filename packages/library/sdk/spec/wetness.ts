import { SURFACE_RESPONSE } from './surface.ts';

/** Global rain wetness state shared by every engine SDK; scalars are in [0, 1], rippleRate in Hz (>= 0). */
export interface AshfoxWetnessState {
  readonly rainIntensity: number;
  readonly surfaceWetness: number;
  readonly puddleCoverage: number;
  readonly rippleRate?: number;
}

export const DEFAULT_WETNESS_STATE: AshfoxWetnessState = Object.freeze({
  rainIntensity: 0,
  surfaceWetness: 0,
  puddleCoverage: 0,
});

/**
 * Porosity, puddle, roughness and time constants for the wetness model.
 * Time constants are exponential e-folding times in seconds.
 */
export const WETNESS_TUNING = Object.freeze({
  porosityDarkening: 0.42,
  roughnessDrop: 0.65,
  wetRoughnessFloor: SURFACE_RESPONSE.wetRoughnessFloor,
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

/** Integration time constants and puddle curve shared from `WETNESS_TUNING`. */
export type WetnessDynamicsSpec = Pick<
  WetnessTuningSpec,
  | 'wetSaturationRain'
  | 'puddleThreshold'
  | 'puddleMaxCoverage'
  | 'rainRampSec'
  | 'wettingSec'
  | 'dryingSec'
  | 'puddleFillSec'
  | 'puddleDrainSec'
>;
export const WETNESS_DYNAMICS: WetnessDynamicsSpec = WETNESS_TUNING;

const toUnit = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
};

/** Canonical precipitation kind shared between compiled weather presets and runtime weather VFX. */
export const WORLD_PRECIP_KINDS = Object.freeze(['none', 'rain', 'snow', 'ash'] as const);
export type WorldPrecipKind = (typeof WORLD_PRECIP_KINDS)[number];

const toNonNeg = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
};

interface WeatherTarget {
  readonly response?: {
    readonly wetness: number;
    readonly rain?: number;
    readonly puddleLevel?: number;
    readonly rippleRate?: number;
  };
  readonly precipKind: WorldPrecipKind;
  readonly precipIntensity?: number;
}

/** Precipitation physics is independent of the display label. */
export const weatherRainTarget = ({
  response,
  precipKind,
  precipIntensity,
}: WeatherTarget): number =>
  response ? toUnit(response.wetness, 0) : precipKind === 'rain' ? toUnit(precipIntensity, 1) : 0;

export const weatherSnowTarget = ({ precipKind, precipIntensity }: WeatherTarget): number =>
  precipKind === 'snow' ? toUnit(precipIntensity, 1) : 0;

/** Largest internal sub-step; caps partition error far below perceptible levels. */
const WETNESS_SUBSTEP_SEC = 0.25;
/** Sub-step ceiling so pathological `dt` stays bounded; the integrator stays stable beyond it. */
const WETNESS_MAX_SUBSTEPS = 2048;

/** Advances `y` toward a linearly moving target with separate rise and fall time constants. */
const approachAsymmetric = (
  y0: number,
  g0: number,
  g1: number,
  dt: number,
  riseSec: number,
  fallSec: number,
): number => {
  const timeSec = (g0 + g1) / 2 > y0 ? riseSec : fallSec;
  const decay = Math.exp(-dt / timeSec);
  return g1 + (y0 - g0) * decay - ((g1 - g0) * timeSec * (1 - decay)) / dt;
};

export const puddleTargetFor = (
  wetness: number,
  t: WetnessDynamicsSpec = WETNESS_DYNAMICS,
): number =>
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
  return Object.freeze({
    rainIntensity: toUnit(partial.rainIntensity, base.rainIntensity),
    surfaceWetness: toUnit(partial.surfaceWetness, base.surfaceWetness),
    puddleCoverage: toUnit(partial.puddleCoverage, base.puddleCoverage),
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
  puddleTarget?: number,
): AshfoxWetnessState => {
  const current = normalizeWetnessState(state);
  if (!Number.isFinite(dt) || dt <= 0) return current;
  const t = dynamics;
  const targetRain = toUnit(targetRainIntensity, 0);
  const targetPuddle =
    typeof puddleTarget === 'number' && Number.isFinite(puddleTarget)
      ? toUnit(puddleTarget, 0)
      : undefined;
  const rainAt = (elapsed: number): number =>
    targetRain + (current.rainIntensity - targetRain) * Math.exp(-elapsed / t.rainRampSec);
  const wetTargetAt = (elapsed: number): number =>
    Math.min(1, rainAt(elapsed) / t.wetSaturationRain);
  const steps = Math.min(WETNESS_MAX_SUBSTEPS, Math.max(1, Math.ceil(dt / WETNESS_SUBSTEP_SEC)));
  const h = dt / steps;
  let wetness = current.surfaceWetness;
  let puddles =
    targetPuddle === undefined
      ? current.puddleCoverage
      : approachAsymmetric(
          current.puddleCoverage,
          targetPuddle,
          targetPuddle,
          dt,
          t.puddleFillSec,
          t.puddleDrainSec,
        );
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
    if (targetPuddle === undefined) puddles = advancePuddles(puddles, w0, wetness, h, t);
  }
  return Object.freeze({
    rainIntensity: rainAt(dt),
    surfaceWetness: Math.min(1, Math.max(0, wetness)),
    puddleCoverage: Math.min(1, Math.max(0, puddles)),
  });
};

const WETNESS_RIPPLE_WRAP_SEC = 3600;

/**
 * Canonical global rain/snow/ash wetness and precipitation state controller.
 * Integrates rain ramp, surface wetting/drying, puddle lag/drainage, and ripple phase time.
 */
export class WetnessController {
  private state: AshfoxWetnessState;
  private targetRain: number;
  private puddleTarget: number | undefined;
  private drops = 0;
  private targetDrops = 0;
  private snowIntensity = 0;
  private targetSnow = 0;
  private ashIntensity = 0;
  private rippleTime = 0;
  private rippleRate = 0;
  private readonly dynamics: WetnessDynamicsSpec;

  constructor(
    initial: Partial<AshfoxWetnessState> = DEFAULT_WETNESS_STATE,
    dynamics: WetnessDynamicsSpec = WETNESS_TUNING,
  ) {
    this.state = normalizeWetnessState(initial);
    this.drops = this.targetDrops = this.targetRain = this.state.rainIntensity;
    this.rippleRate =
      initial.rippleRate !== undefined
        ? toNonNeg(initial.rippleRate, 0)
        : this.state.rainIntensity > 0
          ? WETNESS_TUNING.rippleSpeed
          : 0;
    this.dynamics = dynamics;
  }

  getState(): AshfoxWetnessState {
    return this.state;
  }
  getSnowIntensity(): number {
    return this.snowIntensity;
  }
  getRippleTime(): number {
    return this.rippleTime;
  }
  getRippleRate(): number {
    return this.rippleRate;
  }
  getDropIntensity(): number {
    return this.drops;
  }

  applyProfile(row: WeatherTarget): void {
    this.ashIntensity = row.precipKind === 'ash' ? toUnit(row.precipIntensity, 1) : 0;
    const rainTarget =
      row.response && Object.hasOwn(row.response, 'rain') && row.response.rain !== undefined
        ? toUnit(row.response.rain, 0)
        : row.precipKind === 'rain'
          ? toUnit(row.precipIntensity, 1)
          : 0;
    this.rippleRate =
      row.response &&
      Object.hasOwn(row.response, 'rippleRate') &&
      row.response.rippleRate !== undefined
        ? toNonNeg(row.response.rippleRate, 0)
        : rainTarget > 0
          ? WETNESS_TUNING.rippleSpeed
          : 0;
    const puddle =
      row.response && Object.hasOwn(row.response, 'puddleLevel')
        ? row.response.puddleLevel
        : undefined;
    this.puddleTarget =
      typeof puddle === 'number' && Number.isFinite(puddle) ? toUnit(puddle, 0) : undefined;
    this.setTargetRain(weatherRainTarget(row), rainTarget);
    this.setTargetSnow(weatherSnowTarget(row));
  }

  resolvePrecipitation(
    hint: WorldPrecipKind | undefined,
    epsilon: number,
  ): { readonly kind: WorldPrecipKind; readonly intensity: number } {
    if (this.ashIntensity > epsilon) return { kind: 'ash', intensity: this.ashIntensity };
    if (this.drops <= epsilon && this.snowIntensity <= epsilon)
      return { kind: 'none', intensity: 0 };
    const useSnow =
      (hint === 'snow' && this.snowIntensity > epsilon) ||
      (!(hint === 'rain' && this.drops > epsilon) && this.snowIntensity > this.drops);
    return useSnow
      ? { kind: 'snow', intensity: this.snowIntensity }
      : { kind: 'rain', intensity: this.drops };
  }

  setTargetRain(intensity: number, drops = intensity): void {
    this.targetRain = toUnit(intensity, 0);
    this.targetDrops = toUnit(drops, 0);
  }

  setTargetSnow(intensity: number): void {
    this.targetSnow = toUnit(intensity, 0);
  }

  setWetness(partial: Partial<AshfoxWetnessState>): AshfoxWetnessState {
    this.state = normalizeWetnessState(partial, this.state);
    if (typeof partial.rainIntensity === 'number' && Number.isFinite(partial.rainIntensity)) {
      this.drops = this.targetDrops = this.targetRain = this.state.rainIntensity;
    }
    if (Object.hasOwn(partial, 'rippleRate') && partial.rippleRate !== undefined) {
      this.rippleRate = toNonNeg(partial.rippleRate, this.rippleRate);
    } else if (
      typeof partial.rainIntensity === 'number' &&
      Number.isFinite(partial.rainIntensity)
    ) {
      this.rippleRate = this.state.rainIntensity > 0 ? WETNESS_TUNING.rippleSpeed : 0;
    }
    return this.state;
  }

  update(dt: number): AshfoxWetnessState {
    if (!Number.isFinite(dt) || dt <= 0) return this.state;
    const decay = Math.exp(-dt / this.dynamics.rainRampSec);
    this.state = stepWetnessState(
      this.state,
      this.targetRain,
      dt,
      this.dynamics,
      this.puddleTarget,
    );
    this.drops = this.targetDrops + (this.drops - this.targetDrops) * decay;
    if (this.snowIntensity !== this.targetSnow) {
      this.snowIntensity = this.targetSnow + (this.snowIntensity - this.targetSnow) * decay;
      if (Math.abs(this.snowIntensity - this.targetSnow) < 1e-6) {
        this.snowIntensity = this.targetSnow;
      }
    }
    if (this.rippleRate > 0 && (this.state.rainIntensity > 0 || this.state.surfaceWetness > 0)) {
      this.rippleTime = (this.rippleTime + dt) % WETNESS_RIPPLE_WRAP_SEC;
    }
    return this.state;
  }
}

/** Static scatter probes use exported TRS origin, independent of mesh bounds, LOD and scale. */
export const SCATTER_WET_PROBE_Y = 0.5;
