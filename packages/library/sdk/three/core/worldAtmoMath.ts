import { readLookHex } from '../../spec/lookWire';
import { type AtmoTuningSpec, WORLD_ATMO_TUNING } from '../../spec/atmo';
import { windowNightLevel } from '../../spec/timeStages';
import type { WorldAtmosphereWire } from '../../spec/worldManifest';
import type { AshfoxWorldTimeStage } from './worldTypes';

export const WORLD_SCENE_ENV_BASE = 0.3;
const NIGHT_SKY_SUN_ELEVATION_DEG = -16;
const CLEAR_DAY_SUN_IRRADIANCE = 5.4;
const CLEAR_DAY_HEMI_IRRADIANCE = 0.65;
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
const NIGHT_MOON_KEY_BOOST = 0.42;
const NIGHT_HEMI_CONTRAST_SCALE = 0.09;
const NIGHT_SKY_BASE_HORIZON: Vec3 = [0.0006, 0.001, 0.0026];
const NIGHT_SKY_BASE_ZENITH: Vec3 = [0.0002, 0.0004, 0.0012];
const NIGHT_GRAD_SCALE = 0.0;
const NIGHT_STORM_HORIZON_LUMA = 0.0015;

type Vec3Mut = { x: number; y: number; z: number };

export type WorldAtmoStageInput = Partial<AshfoxWorldTimeStage>;

export interface WorldAtmoStateInput {
  readonly defaultStage?: string;
  readonly timeStages?: readonly WorldAtmoStageInput[];
}

export interface ResolvedWorldAtmoStage extends AshfoxWorldTimeStage {
  readonly sunKeyRgb: readonly [number, number, number];
  readonly skyBounceRgb: readonly [number, number, number];
  readonly groundBounceRgb: readonly [number, number, number];
  readonly blockLightRgb: readonly [number, number, number];
  readonly nightEmissiveGain: number;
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
  readonly bounceScale: number;
}

export interface ResolvedLightSchedule {
  /** Normalized emission schedule in [0, 1] driving lamps and windows (0 at noon, 1 at night). */
  readonly emissionLevel: number;
  /** Outdoor point-light level in [0, 1] (continuous across dusk, capped per stage policy). */
  readonly outdoorLightLevel: number;
  /** Effective baked emissive block-light bounce gain (emissionLevel * max(0, nightEmissiveGain)). */
  readonly emissiveGain: number;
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

export function blendRainMistInto(
  target: Vec3Mut,
  mistMix: number,
  minLuma: number,
  _tinted: boolean,
  _horizonDaylight = 1,
): void {
  // Desaturate overcast rain mist toward its actual physical sky luminance (zero bright veil floor).
  const targetLuma = Math.max(minLuma, rgbLuma(target.x, target.y, target.z));
  target.x = lerpNum(target.x, targetLuma, mistMix);
  target.y = lerpNum(target.y, targetLuma, mistMix);
  target.z = lerpNum(target.z, targetLuma, mistMix);
}

/** Shared storm-night horizon mist target matching worldSky.frag.glsl cloud-deck scatter. */
export function nightStormHorizonLuma(rainHaze: number, horizonDaylight: number): number {
  const night = 1 - clamp01(horizonDaylight);
  return NIGHT_STORM_HORIZON_LUMA * clamp01(rainHaze) * night;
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
  return {
    stage,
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
    sunElevationDeg: pickNum(
      s?.sunElevationDeg,
      atmosphere?.sunElevationDeg,
      tuning.fallbackSunElevationDeg,
    ),
    sunKeyRgb: lookSrc?.sunKeyRgb ?? tuning.defaultSunKeyRgb,
    skyBounceRgb: lookSrc?.skyBounceRgb ?? tuning.defaultSkyBounceRgb,
    groundBounceRgb: lookSrc?.groundBounceRgb ?? tuning.defaultGroundBounceRgb,
    blockLightRgb: atmosphere?.blockLightRgb ?? tuning.defaultBlockLightRgb,
    nightEmissiveGain: atmosphere?.nightEmissiveGain ?? tuning.defaultNightEmissiveGain,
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

/** Stage gain for baked `_LIGHT_ST.y` emissive block light: 0 at noon, full at night. */
export function computeStageEmissiveGain(
  stage: string,
  nightEmissiveGain = 1,
  _tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
): number {
  return windowNightLevel(stage) * Math.max(0, nightEmissiveGain);
}

/** Single continuous schedule driving lamps, windows, point lights and baked emissive bounce. */
export function computeStageEmissionSchedule(
  stage: string,
  daylight: number,
  nightEmissiveGain = 1,
  urbanStageLighting: boolean | undefined = false,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
): ResolvedLightSchedule {
  const isNight = stage === 'night';
  const emissionLevel = isNight ? 1 : stage === 'noon' && daylight >= 1 ? 0 : clamp01(1 - daylight);
  const outdoorCap = urbanStageLighting ? tuning.outdoorUrbanNightLevel : tuning.outdoorNightLevel;
  return {
    emissionLevel,
    outdoorLightLevel: emissionLevel * outdoorCap,
    emissiveGain: emissionLevel * Math.max(0, nightEmissiveGain),
  };
}

/** Computes solar vectors, look-driven sun key, and sky-bounce fill intensities from a stage. */
export function computeWorldSunParams(
  stage: ResolvedWorldAtmoStage,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
): ComputedWorldSunParams {
  const isNight = stage.stage === 'night';
  // Night stage must never evaluate positive solar elevation as daytime Rayleigh/Mie sky.
  const daylight = isNight ? 0 : clamp01((stage.sunElevationDeg + 6) / 24);
  const skyEl = isNight
    ? Math.min(stage.sunElevationDeg, NIGHT_SKY_SUN_ELEVATION_DEG)
    : stage.sunElevationDeg;
  const lightEl =
    stage.sunElevationDeg >= 0
      ? isNight
        ? Math.max(20, stage.sunElevationDeg)
        : stage.sunElevationDeg
      : Math.max(22, -stage.sunElevationDeg + 10);
  const warmth = 1 - clamp01((lightEl - 4) / 28);
  const [kr, kg, kb] = stage.sunKeyRgb ?? tuning.defaultSunKeyRgb;
  const keyMax = Math.max(kr, kg, kb, 1e-4);
  // Apply D54 noon calibration only near high noon; avoid double-warming low noon sun.
  const noonWeight =
    stage.stage === 'noon'
      ? daylight * smooth01(24, CLEAR_DAY_REF_ELEVATION_DEG, stage.sunElevationDeg)
      : 0;
  let sr = kr * lerpNum(1, CLEAR_DAY_SOLAR_SPECTRUM[0], noonWeight);
  let sg = kg * lerpNum(1, CLEAR_DAY_SOLAR_SPECTRUM[1], noonWeight);
  let sb = kb * lerpNum(1, CLEAR_DAY_SOLAR_SPECTRUM[2], noonWeight);
  if (!isNight && stage.sunElevationDeg < CLEAR_DAY_REF_ELEVATION_DEG && daylight > 0) {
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
  const [ax, ay, az] = stage.ambientRgb;
  const ambLuma = clamp01(rgbLuma(ax, ay, az));
  const [bR, bG, bB] = stage.skyBounceRgb ?? tuning.defaultSkyBounceRgb;
  const bounceLuma = rgbLuma(bR, bG, bB);
  const bounceScale = Math.max(0, bounceLuma / tuning.refSkyBounceLuma);
  const nightIntensity = Math.max(
    tuning.sunNightMin,
    tuning.sunNightBase * (keyMax / tuning.refSunKeyMax),
  );
  const dayIntensity = CLEAR_DAY_SUN_IRRADIANCE * (keyMax / tuning.refSunKeyMax);
  const twilightness = isNight ? 0 : 1 - daylight;
  const sunIntensity =
    (lerpNum(nightIntensity, dayIntensity, daylight) + tuning.twilightKeyBoost * twilightness) *
    (isNight ? tuning.nightFillRatio * NIGHT_MOON_KEY_BOOST : 1);
  return {
    daylight,
    warmth,
    sunDir: dirFromAngles(stage.sunAzimuthDeg, skyEl),
    lightDir: dirFromAngles(stage.sunAzimuthDeg, lightEl),
    sunHex,
    sunIntensity,
    stageLightScale: clamp01(sunIntensity / Math.max(dayIntensity, nightIntensity, 1e-6)),
    hemiIntensity: isNight
      ? tuning.hemiNightBase * ambLuma * bounceScale
      : lerpNum(tuning.hemiNightBase * ambLuma, CLEAR_DAY_HEMI_IRRADIANCE * bounceScale, daylight),
    bounceScale,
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
  const horizonDaylight = isNight ? 0 : sun.daylight;
  const rainHaze = clamp01((weatherMult - 1) / 0.8);
  const fogDensityScale = !urbanStageLighting ? 1 : isNight ? 1.18 : 1.08;
  const [sbr, sbg, sbb] = resolved.skyBounceRgb;
  const sbMax = Math.max(sbr, sbg, sbb, 1e-4);
  const sunScale = lerpNum(1, 0.52, rainHaze * sun.daylight);
  const rainSun: ComputedWorldSunParams =
    rainHaze > 0
      ? {
          ...sun,
          sunIntensity: sun.sunIntensity * sunScale,
          stageLightScale: clamp01(sun.stageLightScale * sunScale),
        }
      : sun;
  return {
    sun: rainSun,
    schedule: computeStageEmissionSchedule(
      resolved.stage,
      rainSun.daylight,
      resolved.nightEmissiveGain,
      urbanStageLighting,
      tuning,
    ),
    nightness,
    horizonDaylight,
    rainHaze,
    fogDensity: computeWorldFogDensity(0, resolved.fogDensity, weatherMult) * fogDensityScale,
    hemiIntensity:
      sun.hemiIntensity *
      (isNight
        ? (1 + tuning.nightHemiBoost * nightness) *
          tuning.nightFillRatio *
          NIGHT_HEMI_CONTRAST_SCALE
        : lerpNum(NIGHT_HEMI_CONTRAST_SCALE, 1, sun.daylight) *
          lerpNum(1, 1.15, rainHaze * sun.daylight)),
    environmentIntensity:
      WORLD_SCENE_ENV_BASE * sun.bounceScale * sun.stageLightScale * lerpNum(1, 0.78, rainHaze),
    skySunScale: tuning.skyNightSunScale + (1 - tuning.skyNightSunScale) * sun.daylight,
    groundBounceMix: 0.35 * (0.25 + 0.75 * sun.daylight),
    gradeHorizonMix: horizonDaylight * 0.58 * (1 - rainHaze * 0.65),
    gradeMieMix: 0.35 + horizonDaylight * 0.2 * (1 - rainHaze * 0.65),
    skyBounceNorm: [sbr / sbMax, sbg / sbMax, sbb / sbMax] as const,
  };
}

type Vec3 = readonly [number, number, number];
export type PhysicalSkyHorizonBasis = readonly [Vec3, Vec3, Vec3, Vec3];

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

const refractedSunMu = (heightKm: number, sunDirY: number): number => {
  const sunEl = Math.asin(Math.min(1, Math.max(-1, sunDirY)));
  const refracEl = HORIZON_REFRAC_RAD * (1 - smooth01(0, 0.25, sunEl));
  return refractedSunMuFromEl(heightKm, sunEl, refracEl);
};

/**
 * Samples of the sky integral in Three.js, along the view and toward the sun: those of the converged
 * reference, which differs from 384 and 48 by at most 0.15 display codes.
 */
export const SKY_SAMPLES = Object.freeze({ view: 256, sun: 32 });
/** Sun samples of the sun colour and the cloud slab, which the sky table does not feed. */
const DIRECT_SUN_SAMPLES = 3;

const sunOpticalDepth = (r: number, muSun: number, samples: number): Vec3 => {
  const tS = rayDist(r, muSun);
  let sR = 0;
  let sM = 0;
  let sO = 0;
  for (let j = 0; j < samples; j += 1) {
    const u = (j + 0.5) / samples;
    const t = tS * u * u;
    const dS = (tS * 2 * u) / samples;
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
  const od = sunOpticalDepth(r, muSun, DIRECT_SUN_SAMPLES);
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

function evalSkySlice(mu: number, sunY: number, s: Vec3, mie: number): [Vec3, Vec3, Vec3] {
  const tMax = rayDist(6360.2, mu);
  const mSc = 0.65 + Math.min(2, Math.max(0, mie)) * 1.45;
  const betaMExt = 0.0044 * mSc;
  const muS = Math.min(1, Math.max(-1, sunY));
  const sunEl = Math.asin(muS);
  const refracEl = HORIZON_REFRAC_RAD * (1 - smooth01(0, 0.25, sunEl));
  const sinSunRefrac = Math.sin(sunEl + refracEl);
  const sumR = [0, 0, 0];
  const sumM = [0, 0, 0];
  const odV = [0, 0, 0];
  for (let i = 0; i < SKY_SAMPLES.view; i += 1) {
    const t0 = tMax * (i / SKY_SAMPLES.view) ** 2;
    const t1 = tMax * ((i + 1) / SKY_SAMPLES.view) ** 2;
    const tm = 0.5 * (t0 + t1);
    const ds = t1 - t0;
    const r = Math.sqrt(Math.max(40452144.04 + 12720.4 * tm * mu + tm * tm, 40449600));
    const alt = Math.max(r - ATMO_PLANET_R_KM, 0);
    const dR = Math.exp(-alt / 8) * ds;
    const dM = Math.exp(-alt / 1.2) * ds;
    odV[0]! += dR;
    odV[1]! += dM;
    odV[2]! += Math.max(0, 1 - Math.abs(alt - 25) / 15) * ds;
    const vis = solarHorizonVisibility(alt * 1000, muS);
    if (vis <= 0.0001) continue;
    const muSC = refractedSunMu(alt, muS);
    const od = sunOpticalDepth(r, muSC, SKY_SAMPLES.sun);
    const sR = odV[0]! + od[0];
    const sM = odV[1]! + od[1];
    const sO = odV[2]! + od[2];
    for (let k = 0; k < 3; k += 1) {
      const tau = BETA_R[k]! * sR + betaMExt * sM + BETA_O[k]! * sO;
      const tr = Math.exp(-Math.min(tau, 40)) * vis;
      sumR[k]! += tr * dR;
      sumM[k]! += tr * dM;
    }
  }
  const odZ = sunOpticalDepth(6360.2, Math.max(sinSunRefrac, 0.25), SKY_SAMPLES.sun);
  const msGate = smooth01(-0.08, 0.12, muS);
  const sunLuma = Math.max(rgbLuma(s[0], s[1], s[2]), 0.0001);
  const msScale = sunLuma * (18 * 0.0596831 * 0.9 * 0.65) * msGate;
  const msCh = (k: 0 | 1 | 2): number => {
    const trZ = Math.exp(-Math.min(BETA_R[k] * odZ[0] * 0.3 + betaMExt * odZ[1] * 0.3, 40));
    return (1 - Math.exp(-Math.min(BETA_R[k] * odV[0], 40))) * (BETA_R[k] / 0.0331) * trZ * msScale;
  };
  const ms: Vec3 = [msCh(0), msCh(1), msCh(2)];
  const sc = 18;
  const r: Vec3 = [
    sumR[0]! * BETA_R[0]! * sc * s[0]!,
    sumR[1]! * BETA_R[1]! * sc * s[1]!,
    sumR[2]! * BETA_R[2]! * sc * s[2]!,
  ];
  const m: Vec3 = [
    sumM[0]! * 0.003996 * mSc * sc * s[0]!,
    sumM[1]! * 0.003996 * mSc * sc * s[1]!,
    sumM[2]! * 0.003996 * mSc * sc * s[2]!,
  ];
  return [r, m, ms];
}

const rayleighPhase = (cosTheta: number): number => 0.0596831 * (1 + cosTheta * cosTheta);
const miePhase = (cosTheta: number, g: number): number => {
  const g2 = g * g;
  return (
    (0.1193662 * (1 - g2) * (1 + cosTheta * cosTheta)) /
    ((2 + g2) * Math.max(1 + g2 - 2 * g * cosTheta, 0.001) ** 1.5)
  );
};

const evalPhysicalSkyDir = (
  dir: Vec3,
  sunDir: Vec3,
  sunCol: Vec3,
  zenTint: Vec3,
  horTint: Vec3,
  mieHalo: number,
  alpenglow: number,
  hasSun: boolean,
  rayleighSun: Vec3,
): Vec3 => {
  const mu = Math.min(1, Math.max(0.001, dir[1]));
  const nightScale = 1 - smooth01(-0.18, 0.06, sunDir[1]);
  const nbT = 1 - Math.exp(-mu * 2.8);
  const ngT = 1 - Math.exp(-mu * 3.4);
  const nf = (k: 0 | 1 | 2): number =>
    (lerpNum(NIGHT_SKY_BASE_HORIZON[k], NIGHT_SKY_BASE_ZENITH[k], nbT) +
      lerpNum(horTint[k], zenTint[k], ngT) * NIGHT_GRAD_SCALE) *
    nightScale;
  const nightFloor: Vec3 = [nf(0), nf(1), nf(2)];
  if (!hasSun)
    return [Math.max(nightFloor[0], 0), Math.max(nightFloor[1], 0), Math.max(nightFloor[2], 0)];
  const cosTheta = Math.min(
    1,
    Math.max(-1, dir[0] * sunDir[0] + dir[1] * sunDir[1] + dir[2] * sunDir[2]),
  );
  const phaseR = rayleighPhase(cosTheta);
  const [rTerm, , msTerm] = evalSkySlice(mu, sunDir[1], rayleighSun, mieHalo);
  const [, mTerm] = evalSkySlice(mu, sunDir[1], sunCol, mieHalo);
  const rLen = Math.hypot(rTerm[0], rTerm[1], rTerm[2]);
  const mLen = Math.hypot(mTerm[0], mTerm[1], mTerm[2]);
  const mieG = Math.min(
    0.86,
    Math.max(0.72, 0.76 + 0.06 * smooth01(0.18, 0.45, mLen / Math.max(rLen + mLen, 0.0001))),
  );
  const phaseM = miePhase(cosTheta, mieG);
  const lowHorizon =
    Math.exp(-mu * 5.5) *
    smooth01(-0.08, 0.04, sunDir[1]) *
    smooth01(0.38, 0.1, sunDir[1]) *
    Math.min(1.5, Math.max(0, alpenglow));
  const cPos = Math.max(cosTheta, 0);
  const glow = lowHorizon * cPos * cPos;
  const ch = (k: 0 | 1 | 2, gl: number): number =>
    Math.max(
      rTerm[k] * phaseR + mTerm[k] * phaseM + msTerm[k] + sunCol[k] * gl * glow + nightFloor[k],
      0,
    );
  return [ch(0, 0.24), ch(1, 0.11), ch(2, 0.03)];
};

/** Precomputes the 3-direction diffuse sky scatter term matching `worldSky.frag.glsl`. */
export function evalPhysicalSkyDiffuse(
  sunDir: Vec3,
  sunCol: Vec3,
  zenTint: Vec3,
  horTint: Vec3,
  mieHalo: number,
  alpenglow: number,
): Vec3 {
  const hasSun = solarHorizonVisibility(60000, sunDir[1]) > 0.0001;
  // Top-of-atmosphere solar irradiance (odSun already computes atmospheric reddening once).
  const sunLuma = Math.max(rgbLuma(sunCol[0], sunCol[1], sunCol[2]), 0.0001);
  const rayleighSun: Vec3 = [sunLuma, sunLuma, sunLuma];
  const hLen = Math.hypot(sunDir[0], sunDir[2]);
  const shx = hLen > 0.001 ? sunDir[0] / hLen : 1;
  const shz = hLen > 0.001 ? sunDir[2] / hLen : 0;
  const n = Math.hypot(shx, 0.08, shz);
  const d1 = evalPhysicalSkyDir(
    [0, 1, 0],
    sunDir,
    sunCol,
    zenTint,
    horTint,
    mieHalo,
    alpenglow,
    hasSun,
    rayleighSun,
  );
  const d2 = evalPhysicalSkyDir(
    [shx / n, 0.08 / n, shz / n],
    sunDir,
    sunCol,
    zenTint,
    horTint,
    mieHalo,
    alpenglow,
    hasSun,
    rayleighSun,
  );
  const d3 = evalPhysicalSkyDir(
    [-shx / n, 0.08 / n, -shz / n],
    sunDir,
    sunCol,
    zenTint,
    horTint,
    mieHalo,
    alpenglow,
    hasSun,
    rayleighSun,
  );
  return [
    d1[0] * 0.45 + d2[0] * 0.3 + d3[0] * 0.25,
    d1[1] * 0.45 + d2[1] * 0.3 + d3[1] * 0.25,
    d1[2] * 0.45 + d2[2] * 0.3 + d3[2] * 0.25,
  ];
}

/** Precomputes `[horizonBase, horizonRayleigh, horizonMie, upperRayleigh]` matching `ashfoxEvalPhysicalSky`. */
export function evalPhysicalSkyHorizonBasis(
  sunY: number,
  sunCol: Vec3,
  zenTint: Vec3,
  horTint: Vec3,
  mieHalo: number,
  alpenglow: number,
): PhysicalSkyHorizonBasis {
  const lowH =
    0.25 *
    Math.exp(-0.001 * 5.5) *
    smooth01(-0.08, 0.04, sunY) *
    smooth01(0.38, 0.1, sunY) *
    Math.min(1.5, Math.max(0, alpenglow));
  const nb: Vec3 = NIGHT_SKY_BASE_HORIZON;
  const ng: Vec3 = NIGHT_SKY_BASE_ZENITH;
  const gl: Vec3 = [0.24, 0.11, 0.03];
  const nightScale = 1 - smooth01(-0.18, 0.06, sunY);
  const baseChannel = (k: 0 | 1 | 2): number =>
    lerpNum(nb[k], ng[k], 0.00349388) * nightScale +
    lerpNum(horTint[k], zenTint[k], 0.003992) * (NIGHT_GRAD_SCALE * nightScale) +
    sunCol[k] * gl[k] * lowH;
  const base: Vec3 = [baseChannel(0), baseChannel(1), baseChannel(2)];
  if (solarHorizonVisibility(60000, sunY) <= 0.0001) return [base, [0, 0, 0], [0, 0, 0], [0, 0, 0]];
  // Top-of-atmosphere solar irradiance (odSun already computes atmospheric reddening once).
  const sunLuma = Math.max(rgbLuma(sunCol[0], sunCol[1], sunCol[2]), 0.0001);
  const rayleighSun: Vec3 = [sunLuma, sunLuma, sunLuma];
  const [hR, , hMs] = evalSkySlice(0.001, sunY, rayleighSun, mieHalo);
  const [, hM] = evalSkySlice(0.001, sunY, sunCol, mieHalo);
  return [
    [base[0] + hMs[0], base[1] + hMs[1], base[2] + hMs[2]],
    hR,
    hM,
    evalSkySlice(0.14, sunY, rayleighSun, mieHalo)[0],
  ];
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
