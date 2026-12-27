import { LOOK_ANCHOR_STAGES, type StagePhotometry } from '../../spec/look';
import { ART_DIRECTION_STAGES } from '../../spec/artDirection';
import { readLookHex } from '../../spec/lookWire';
import { type AtmoTuningSpec, WORLD_ATMO_TUNING } from '../../spec/atmo';
import type { WorldAtmosphereWire } from '../../spec/lookWire';
import type { AshfoxWorldTimeStage } from './worldTypes';

const MOON = ART_DIRECTION_STAGES.night;
const CLEAR_DAY_REF_ELEVATION_DEG = 48;
// CIE D54 (~5400 K) base spectrum so neutral daylight looks (~[1, 1.01, 1.04]) calibrate to ~5500 K.
const CLEAR_DAY_SOLAR_SPECTRUM: Vec3 = [1.118, 0.985, 0.799];
// Non-anchor look defaults matching std/core/look/presets.ashfox so explicit non-anchor stages
// never inherit cool-white noon sun/bounce keys.
const NON_ANCHOR_STAGE_LOOK: Readonly<
  Partial<
    Record<
      string,
      {
        readonly sunKeyRgb: Vec3;
        readonly skyBounceRgb: Vec3;
        readonly groundBounceRgb: readonly [number, number, number];
      }
    >
  >
> = {
  dawn: {
    sunKeyRgb: [1.04, 0.78, 0.62],
    skyBounceRgb: [0.3, 0.34, 0.5],
    groundBounceRgb: [110, 102, 108],
  },
  golden_hour: {
    sunKeyRgb: [1.08, 0.8370196078431372, 0.44894117647058823],
    skyBounceRgb: [0.26, 0.35, 0.56],
    groundBounceRgb: [138, 111, 79],
  },
};
type Vec3Mut = { x: number; y: number; z: number };

export type WorldAtmoStageInput = Partial<AshfoxWorldTimeStage>;

export interface WorldAtmoStateInput {
  readonly defaultStage?: string;
  readonly timeStages?: readonly WorldAtmoStageInput[];
}

export interface ResolvedWorldAtmoStage extends AshfoxWorldTimeStage {
  readonly photometry: StagePhotometry;
  readonly sunKeyRgb: readonly [number, number, number];
  readonly skyBounceRgb: readonly [number, number, number];
  readonly groundBounceRgb: readonly [number, number, number];
  readonly cloudCoverage: number;
  readonly cloudAltitude: number;
  readonly cloudDensity: number;
  readonly cloudContrast: number;
  readonly alpenglow: number;
  readonly mieHalo: number;
  readonly fogHeightFalloff: number;
  readonly valleyMistAltitude: number;
  readonly valleyMistDensity: number;
  readonly weather?: {
    readonly rain: number;
    readonly wetness: number;
    readonly puddleLevel: number;
    readonly rippleRate: number;
  };
}

export interface ComputedWorldSunParams {
  readonly daylight: number;
  readonly warmth: number;
  readonly sunDir: readonly [number, number, number];
  readonly lightDir: readonly [number, number, number];
  readonly sunHex: string;
  readonly sunIntensity: number;
  /** Effective solar key relative to the same look at full daylight. */
  readonly stageLightScale: number;
  readonly hemiIntensity: number;
}

export interface ResolvedLightSchedule {
  /** Stage reference pre-exposure, applied before writing to the half-float scene. */
  readonly preExposure: number;
  readonly minShift: number;
  readonly maxShift: number;
  /** Incident daylight at a room opening, before the glass. */
  readonly room?: { sky: number[]; sun: number[]; direction: Vec3; bounce: number[] };
  /** Normalized emission schedule in [0, 1] driving lamps (0 at noon, 1 at night). */
  readonly emissionLevel: number;
  /** Outdoor point-light level in [0, 1] (continuous across dusk, capped per stage policy). */
  readonly outdoorLightLevel: number;
}

export function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function rgbLuma(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function computeGradeTint(rgb: readonly [number, number, number], out: Vec3Mut): void {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [lin(rgb[0]), lin(rgb[1]), lin(rgb[2])];
  const w = 0.35 / Math.max(rgbLuma(r, g, b), 0.001);
  out.x = 0.65 + r * w;
  out.y = 0.65 + g * w;
  out.z = 0.65 + b * w;
}

export function blendRainMistInto(target: Vec3Mut, mistMix: number): void {
  const targetLuma = rgbLuma(target.x, target.y, target.z);
  target.x = lerpNum(target.x, targetLuma, mistMix);
  target.y = lerpNum(target.y, targetLuma, mistMix);
  target.z = lerpNum(target.z, targetLuma, mistMix);
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function parseHexBytes(hex: string): readonly [number, number, number] {
  const n = parseInt(readLookHex(hex, 'atmosphere color').slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHexColor(r: number, g: number, b: number): string {
  return `#${[r, g, b]
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

function mixSrgbHex(a: string, b: string, t: number): string {
  const pa = parseHexBytes(a);
  const pb = parseHexBytes(b);
  const k = clamp01(t);
  return toHexColor(lerpNum(pa[0], pb[0], k), lerpNum(pa[1], pb[1], k), lerpNum(pa[2], pb[2], k));
}

function pickNum(a: number | undefined, b: number | undefined, fallback: number): number {
  if (typeof a === 'number') return a;
  return typeof b === 'number' ? b : fallback;
}

function linearToSrgbByte(v: number): number {
  const c = clamp01(v);
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(clamp01(s) * 255);
}

// Clock fractions also distinguish anchors with equal solar elevation.
export function sampleWorldTime(
  stages: readonly AshfoxWorldTimeStage[],
  stage: AshfoxWorldTimeStage,
  fraction: number,
) {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1)
    throw new RangeError('Expected a stage fraction in [0, 1]');
  if (!fraction) return stage;
  const i = LOOK_ANCHOR_STAGES.findIndex((name) => name === stage.stage);
  const next = stages.find(
    (s) => s.stage === LOOK_ANCHOR_STAGES[(i + 1) % LOOK_ANCHOR_STAGES.length],
  );
  if (!next || i < 0) return stage;
  if (fraction === 1) return next;
  const azimuth = ((next.sunAzimuthDeg - stage.sunAzimuthDeg + 540) % 360) - 180;
  return {
    ...stage,
    fraction,
    sunElevationDeg: lerpNum(stage.sunElevationDeg, next.sunElevationDeg, fraction),
    sunAzimuthDeg: stage.sunAzimuthDeg + azimuth * fraction,
    skyColor: mixSrgbHex(stage.skyColor, next.skyColor, fraction),
    horizonColor: mixSrgbHex(stage.horizonColor, next.horizonColor, fraction),
    fogColor: mixSrgbHex(stage.fogColor, next.fogColor, fraction),
    fogDensity: lerpNum(stage.fogDensity, next.fogDensity, fraction),
  };
}

function stagePhotometry(
  rows: readonly StagePhotometry[] | undefined,
  anchors: readonly WorldAtmoStageInput[],
  stage: string,
  elevation: number,
  fraction?: number,
): StagePhotometry {
  if (!rows) return { sunLux: 0, moonLux: 0, skyCdM2: 0, ev100: 0, minEv100: 0, maxEv100: 0 };
  const height = (index: number) =>
    anchors.find((a) => a.stage === LOOK_ANCHOR_STAGES[index])?.sunElevationDeg;
  let i = LOOK_ANCHOR_STAGES.findIndex((name) => name === stage);
  if (i < 0) i = 1;
  const fixed = rows[i]!;
  if (fraction === undefined) {
    if (height(i) === elevation) return fixed;
    const key = height(i === 0 ? 0 : 2);
    if (key === undefined) return fixed;
    i = i === 0 ? (elevation < key ? 3 : 0) : elevation < key ? 2 : 1;
  }
  const j = (i + 1) % rows.length;
  const lo = height(i),
    hi = height(j);
  if (lo === undefined || hi === undefined || (hi === lo && fraction === undefined)) return fixed;
  const t = fraction ?? clamp01((elevation - lo) / (hi - lo));
  const a = rows[i]!,
    b = rows[j]!;
  const day = lo > hi ? a : b,
    night = lo > hi ? b : a;
  const crosses = Math.min(lo, hi) < 0 && Math.max(lo, hi) > 0;
  const blend = (x: number, y: number) =>
    x > 0 && y > 0 ? x ** (1 - t) * y ** t : lerpNum(x, y, t);
  return {
    sunLux: crosses
      ? day.sunLux * smooth01(0, Math.max(lo, hi), elevation)
      : blend(a.sunLux, b.sunLux),
    moonLux: crosses
      ? night.moonLux * smooth01(0, -Math.min(lo, hi), -elevation)
      : blend(a.moonLux, b.moonLux),
    skyCdM2: blend(a.skyCdM2, b.skyCdM2),
    ev100: lerpNum(a.ev100, b.ev100, t),
    minEv100: lerpNum(a.minEv100, b.minEv100, t),
    maxEv100: lerpNum(a.maxEv100, b.maxEv100, t),
  };
}

/**
 * Resolves the canonical world stage from authored `worldState` and manifest `atmosphere`.
 * Precedence:
 * 1. An explicit `stageName` selects that stage entry (else `defaultStage`, `'noon'`, or first).
 * 2. When the resolved stage matches the look's `defaultStage` anchor, `atmosphere` supplies
 *    `sunKeyRgb`, `skyBounceRgb` and `groundBounceRgb` directly (explicit look overrides win).
 * 3. Non-anchor stages fall back to `NON_ANCHOR_STAGE_LOOK` (or `tuning.default*` for `noon`).
 */
export function resolveWorldAtmoStage(
  worldState?: WorldAtmoStateInput | null,
  stageName?: string,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
  atmosphere?: WorldAtmosphereWire | null,
  anchors = worldState?.timeStages,
): ResolvedWorldAtmoStage {
  const stages = Array.isArray(worldState?.timeStages) ? worldState.timeStages : [];
  const named = (name?: string) => (name ? stages.find((s) => s.stage === name) : undefined);
  const s = named(stageName) ?? named(worldState?.defaultStage) ?? named('noon') ?? stages[0];
  const skyColor = readLookHex(s?.skyColor ?? tuning.fallbackSkyColor, 'skyColor');
  const horizonColor = s?.horizonColor ?? tuning.fallbackHorizonColor;
  const rawFog = s?.fogColor ?? atmosphere?.fogColor ?? tuning.fallbackFogColor;
  const amb = s?.ambientRgb ?? tuning.fallbackAmbientRgb;
  const stage = s?.stage || worldState?.defaultStage || 'noon';
  const anchorLook = !worldState?.defaultStage || stage === worldState.defaultStage;
  const lookSrc = anchorLook ? atmosphere : NON_ANCHOR_STAGE_LOOK[stage];
  const sunElevationDeg = pickNum(
    s?.sunElevationDeg,
    atmosphere?.sunElevationDeg,
    tuning.fallbackSunElevationDeg,
  );
  return {
    stage,
    photometry: stagePhotometry(
      atmosphere?.photometry,
      anchors ?? [],
      stage,
      sunElevationDeg,
      s?.fraction,
    ),
    skyColor,
    horizonColor,
    fogColor: mixSrgbHex(rawFog, horizonColor, tuning.fogHorizonMix),
    fogDensity: pickNum(s?.fogDensity, atmosphere?.fogDensity, tuning.fallbackFogDensity),
    ambientRgb: [amb[0] ?? 0.88, amb[1] ?? 0.91, amb[2] ?? 0.96],
    sunAzimuthDeg: pickNum(
      s?.sunAzimuthDeg,
      atmosphere?.sunAzimuthDeg,
      tuning.fallbackSunAzimuthDeg,
    ),
    sunElevationDeg,
    sunKeyRgb: lookSrc?.sunKeyRgb ?? tuning.defaultSunKeyRgb,
    skyBounceRgb: lookSrc?.skyBounceRgb ?? tuning.defaultSkyBounceRgb,
    groundBounceRgb: lookSrc?.groundBounceRgb ?? tuning.defaultGroundBounceRgb,
    cloudCoverage: atmosphere?.clouds.coverage ?? tuning.defaultCloudCoverage,
    cloudAltitude: atmosphere?.clouds.altitude ?? tuning.defaultCloudAltitude,
    cloudDensity: atmosphere?.clouds.density ?? tuning.defaultCloudDensity,
    cloudContrast: atmosphere?.clouds.contrast ?? tuning.defaultCloudContrast,
    alpenglow: atmosphere?.alpenglow ?? tuning.defaultAlpenglow,
    mieHalo: atmosphere?.mieHalo ?? tuning.defaultMieHalo,
    fogHeightFalloff: atmosphere?.fogHeightFalloff ?? tuning.defaultFogHeightFalloff,
    valleyMistAltitude: atmosphere?.valleyMist?.altitude ?? 0,
    valleyMistDensity:
      Math.max(0, atmosphere?.valleyMist?.density ?? 0) * tuning.valleyMistExtinctionScale,
    ...(atmosphere?.weather ? { weather: atmosphere.weather } : {}),
  };
}

function dirFromAngles(azDeg: number, elDeg: number): readonly [number, number, number] {
  const az = (azDeg * Math.PI) / 180;
  const el = (elDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const x = Math.sin(az) * cosEl;
  const y = Math.sin(el);
  const z = Math.cos(az) * cosEl;
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/** Single continuous schedule driving lamps, windows and point lights. */
function computeStageEmissionSchedule(
  { stage, photometry }: ResolvedWorldAtmoStage,
  daylight: number,
  urbanStageLighting: boolean | undefined = false,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
): ResolvedLightSchedule {
  const isNight = stage === 'night';
  const emissionLevel = isNight ? 1 : stage === 'noon' && daylight >= 1 ? 0 : clamp01(1 - daylight);
  const outdoorCap = urbanStageLighting ? tuning.outdoorUrbanNightLevel : tuning.outdoorNightLevel;
  return {
    preExposure: 2 ** -photometry.ev100 / 1.2,
    minShift: photometry.ev100 - photometry.maxEv100,
    maxShift: photometry.ev100 - photometry.minEv100,
    emissionLevel,
    outdoorLightLevel: emissionLevel * outdoorCap,
  };
}

/** Computes solar vectors, look-driven sun key, and sky-bounce fill intensities from a stage. */
export function computeWorldSunParams(
  stage: ResolvedWorldAtmoStage,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
): ComputedWorldSunParams {
  const elevation = stage.sunElevationDeg;
  const daylight = clamp01((elevation + 6) / 24);
  // Reuse the directional light only when the sun has completely set.
  const moon = smooth01(0, 6, -elevation);
  const lightEl = elevation < 0 ? MOON.sunElevationDeg * moon : elevation;
  const warmth = 1 - clamp01((elevation - 4) / 28);
  const [kr, kg, kb] = stage.sunKeyRgb ?? tuning.defaultSunKeyRgb;
  const keyMax = Math.max(kr, kg, kb);
  // Apply D54 noon calibration only near high noon; avoid double-warming low noon sun.
  const noonWeight =
    stage.stage === 'noon'
      ? daylight * smooth01(24, CLEAR_DAY_REF_ELEVATION_DEG, stage.sunElevationDeg)
      : 0;
  let sr = kr * lerpNum(1, CLEAR_DAY_SOLAR_SPECTRUM[0], noonWeight);
  let sg = kg * lerpNum(1, CLEAR_DAY_SOLAR_SPECTRUM[1], noonWeight);
  let sb = kb * lerpNum(1, CLEAR_DAY_SOLAR_SPECTRUM[2], noonWeight);
  if (stage.sunElevationDeg < CLEAR_DAY_REF_ELEVATION_DEG && daylight > 0) {
    const elRad = (Math.max(stage.sunElevationDeg, 4) * Math.PI) / 180;
    const refRad = (CLEAR_DAY_REF_ELEVATION_DEG * Math.PI) / 180;
    const tEl = sunOdTransAt(0, elRad, 0, stage.mieHalo);
    const tRef = sunOdTransAt(0, refRad, 0, stage.mieHalo);
    sr *= lerpNum(1, tEl[0] / Math.max(tRef[0], 1e-4), daylight);
    sg *= lerpNum(1, tEl[1] / Math.max(tRef[1], 1e-4), daylight);
    sb *= lerpNum(1, tEl[2] / Math.max(tRef[2], 1e-4), daylight);
  }
  const specMax = Math.max(sr, sg, sb, 1e-4);
  const lookSunHex = toHexColor(
    linearToSrgbByte(sr / specMax),
    linearToSrgbByte(sg / specMax),
    linearToSrgbByte(sb / specMax),
  );
  let sunHex = mixSrgbHex(lookSunHex, tuning.sunWarmHex, warmth * tuning.sunWarmMix);
  if (daylight < 1) sunHex = mixSrgbHex(tuning.sunNightHex, sunHex, daylight);
  const { sunLux, moonLux, skyCdM2, ev100 } = stage.photometry;
  const exposure = 2 ** -ev100 / 1.2;
  const sunIntensity = keyMax > 0 ? (elevation < 0 ? moonLux : sunLux) * exposure : 0;
  return {
    daylight,
    warmth,
    sunDir: dirFromAngles(stage.sunAzimuthDeg, elevation),
    lightDir: dirFromAngles(stage.sunAzimuthDeg, lightEl),
    sunHex,
    sunIntensity,
    stageLightScale: sunLux > 0 ? daylight : 0,
    hemiIntensity: stage.skyBounceRgb.some((c) => c > 0) ? Math.PI * skyCdM2 * exposure : 0,
  };
}

/** Computes effective exponential fog density from authored density and weather multiplier. */
export function computeWorldFogDensity(
  _worldSize: number,
  fogDensity: number,
  weatherMultiplier = 1,
): number {
  return Math.max(0, fogDensity) * Math.max(0.1, weatherMultiplier);
}

export function computeWorldStageParams(
  resolved: ResolvedWorldAtmoStage,
  weatherMult: number,
  urbanStageLighting: boolean | undefined,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
) {
  const sun = computeWorldSunParams(resolved, tuning);
  const isNight = resolved.stage === 'night';
  const nightness = 1 - sun.daylight;
  const horizonDaylight = sun.daylight;
  const nightWeight = 1 - smooth01(0, 6, resolved.sunElevationDeg);
  const rainHaze = clamp01((weatherMult - 1) / 0.8);
  const fogDensityScale = !urbanStageLighting ? 1 : isNight ? 1.18 : 1.08;
  const [sbr, sbg, sbb] = resolved.skyBounceRgb;
  const sbMax = Math.max(sbr, sbg, sbb, 1e-4);
  // Cloud shadows sample the actual volume per receiver. Rain is the separate curtain below it.
  const sunScale = 1 - 0.9 * rainHaze;
  const rainSun: ComputedWorldSunParams =
    sunScale < 1
      ? {
          ...sun,
          sunIntensity: sun.sunIntensity * sunScale,
          stageLightScale: clamp01(sun.stageLightScale * sunScale),
        }
      : sun;
  return {
    sun: rainSun,
    nightWeight,
    schedule: computeStageEmissionSchedule(resolved, rainSun.daylight, urbanStageLighting, tuning),
    nightness,
    horizonDaylight,
    rainHaze,
    fogDensity: computeWorldFogDensity(0, resolved.fogDensity, weatherMult) * fogDensityScale,
    hemiIntensity: sun.hemiIntensity * lerpNum(1, 0.5, rainHaze),
    environmentIntensity: sun.hemiIntensity > 0 ? 1 : 0,
    skySunScale: (sun.hemiIntensity * lerpNum(1, 0.5, rainHaze)) / Math.PI,
    groundBounceMix: 0.35 * (0.25 + 0.75 * sun.daylight),
    gradeHorizonMix: horizonDaylight * 0.58 * (1 - rainHaze * 0.65),
    gradeMieMix: 0.35 + horizonDaylight * 0.2 * (1 - rainHaze * 0.65),
    skyBounceNorm: [sbr / sbMax, sbg / sbMax, sbb / sbMax] as const,
  };
}

type Vec3 = readonly [number, number, number];
const smooth01 = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const rayDist = (r: number, mu: number): number =>
  Math.max(-r * mu + Math.sqrt(Math.max(r * r * (mu * mu - 1) + 41216400, 0)), 0);
const BETA_R: Vec3 = [0.005802, 0.013558, 0.0331];
const BETA_O: Vec3 = [0.00065, 0.001881, 0.000085];

const ATMO_PLANET_R_KM = 6360;
const SUN_ANGULAR_RADIUS_RAD = 0.004654211;
const HORIZON_REFRAC_RAD = 0.009948377;

const horizonDipRad = (heightKm: number): number => {
  const h = Math.max(heightKm, 0);
  const r = ATMO_PLANET_R_KM + h;
  return Math.asin(clamp01(Math.sqrt(Math.max(h * (2 * ATMO_PLANET_R_KM + h), 0)) / r));
};

const solarDiskVisFromEl = (heightKm: number, sunEl: number): number => {
  const dip = horizonDipRad(heightKm);
  const x = (sunEl + dip + HORIZON_REFRAC_RAD) / SUN_ANGULAR_RADIUS_RAD;
  if (x >= 1) return 1;
  if (x <= -1) return 0;
  return clamp01(0.5 + (x * Math.sqrt(Math.max(1 - x * x, 0)) + Math.asin(x)) / Math.PI);
};

/** Exact circular solar disk fraction visible above the refracted curved planet horizon at heightM. */
export function solarHorizonVisibility(heightM: number, sunDirY: number): number {
  const sunEl = Math.asin(Math.min(1, Math.max(-1, sunDirY)));
  return solarDiskVisFromEl(Math.max(heightM, 0) * 0.001, sunEl);
}

const refractedSunMuFromEl = (heightKm: number, sunEl: number, refracEl: number): number => {
  const dip = horizonDipRad(heightKm);
  return Math.sin(Math.max(sunEl + refracEl, -dip));
};

/** Sun samples of the sun colour and the cloud slab, which the sky table does not feed. */
const DIRECT_SUN_SAMPLES = 3;

const sunOpticalDepth = (r: number, muSun: number): Vec3 => {
  const tS = rayDist(r, muSun);
  let sR = 0;
  let sM = 0;
  let sO = 0;
  for (let j = 0; j < DIRECT_SUN_SAMPLES; j += 1) {
    const u = (j + 0.5) / DIRECT_SUN_SAMPLES;
    const t = tS * u * u;
    const dS = (tS * 2 * u) / DIRECT_SUN_SAMPLES;
    const a = Math.max(Math.sqrt(Math.max(r * r + 2 * r * t * muSun + t * t, 40449600)) - 6360, 0);
    sR += Math.exp(-a / 8) * dS;
    sM += Math.exp(-a / 1.2) * dS;
    sO += Math.max(0, 1 - Math.abs(a - 25) / 15) * dS;
  }
  return [sR, sM, sO];
};

const sunOdTransAt = (heightM: number, sunEl: number, refracEl: number, mieHalo: number): Vec3 => {
  const hKm = Math.max(heightM, 0) * 0.001;
  const r = ATMO_PLANET_R_KM + hKm;
  const muSun = refractedSunMuFromEl(hKm, sunEl, refracEl);
  const od = sunOpticalDepth(r, muSun);
  const betaMExt = 0.0044 * (0.65 + Math.min(2, Math.max(0, mieHalo)) * 1.45);
  return [
    Math.exp(-Math.min(BETA_R[0] * od[0] + betaMExt * od[1] + BETA_O[0] * od[2], 40)),
    Math.exp(-Math.min(BETA_R[1] * od[0] + betaMExt * od[1] + BETA_O[1] * od[2], 40)),
    Math.exp(-Math.min(BETA_R[2] * od[0] + betaMExt * od[1] + BETA_O[2] * od[2], 40)),
  ];
};

export interface CloudSolarSlab {
  readonly odLo: Vec3;
  readonly odMid: Vec3;
  readonly odHi: Vec3;
  /** `[visLo, visHi, sunElRad]` matching `ashfoxSolarDiskVis` at slab base and top. */
  readonly vis: Vec3;
}

/** Precomputes altitude-dependent solar transmittance across `[baseAltM, baseAltM + slabThickM]`. */
export function evalCloudSolarSlab(
  baseAltM: number,
  slabThickM: number,
  sunDirY: number,
  mieHalo: number,
): CloudSolarSlab {
  const sunEl = Math.asin(Math.min(1, Math.max(-1, sunDirY)));
  const hLo = Math.max(baseAltM, 0);
  const hHi = hLo + Math.max(slabThickM, 0);
  const visLo = solarDiskVisFromEl(hLo * 0.001, sunEl);
  const visHi = solarDiskVisFromEl(hHi * 0.001, sunEl);
  if (visHi <= 0.0001) {
    const z: Vec3 = [0, 0, 0];
    return { odLo: z, odMid: z, odHi: z, vis: [0, 0, sunEl] };
  }
  const refracEl = HORIZON_REFRAC_RAD * (1 - smooth01(0, 0.25, sunEl));
  return {
    odLo: sunOdTransAt(hLo, sunEl, refracEl, mieHalo),
    odMid: sunOdTransAt(0.5 * (hLo + hHi), sunEl, refracEl, mieHalo),
    odHi: sunOdTransAt(hHi, sunEl, refracEl, mieHalo),
    vis: [visLo, visHi, sunEl],
  };
}

/** Computes 1..4 cascade split fractions (2-cascade keeps 32 m hero; 3/4 scale geometrically). */
export function computeCsmSplits(
  amount: number,
  _near: number,
  far: number,
  target: number[],
): void {
  if (amount <= 1) {
    target.push(1);
    return;
  }
  const heroMeters = amount === 2 ? 32 : amount === 3 ? 24 : 20;
  const hero = Math.min(Math.pow(0.85, amount - 1), heroMeters / Math.max(far, 1));
  target.push(hero);
  const ratio = 1 / hero;
  for (let i = 2; i < amount; i += 1) {
    target.push(hero * Math.pow(ratio, (i - 1) / (amount - 1)));
  }
  target.push(1);
}
