import { type AtmoTuningSpec, WORLD_ATMO_TUNING } from '../../spec/atmo';
import type { WorldAtmosphereWire } from '../../spec/worldManifest';

export const DEFAULT_CLOUD_COVERAGE = 0.32;
export const DEFAULT_CLOUD_ALTITUDE = 220;
export const DEFAULT_ALPENGLOW = 0.25;
export const DEFAULT_MIE_HALO = 0.34;
export const DEFAULT_FOG_HEIGHT_FALLOFF = 0.01;
/**
 * Converts authored dimensionless `valley_mist.density` ([0, 1] strength ratio) into
 * exponential extinction per meter (`m^-1`) for `ashfoxEvalAerialFog`.
 */
export const VALLEY_MIST_EXTINCTION_SCALE = 0.004;

const DEFAULT_SUN_KEY_RGB: readonly [number, number, number] = [1.12, 1.02, 0.86];
const DEFAULT_SKY_BOUNCE_RGB: readonly [number, number, number] = [0.28, 0.4, 0.64];
const DEFAULT_GROUND_BOUNCE_RGB: readonly [number, number, number] = [122, 138, 82];
const DEFAULT_BLOCK_LIGHT_RGB: readonly [number, number, number] = [255, 194, 122];
const DEFAULT_EXPOSURE_EV = 0;
const DEFAULT_NIGHT_EMISSIVE_GAIN = 1;

const SUN_KEY_SCALE = 2.65;
const SUN_NIGHT_BASE = 0.48;
const REF_SUN_KEY_MAX = 1.12;
export const HEMI_DAY_BASE = 0.92;
const HEMI_NIGHT_BASE = 0.42;
const REF_SKY_BOUNCE_LUMA = 0.392;

export interface WorldAtmoStageInput {
  readonly stage?: string;
  readonly skyColor?: string;
  readonly horizonColor?: string;
  readonly fogColor?: string;
  readonly fogDensity?: number;
  readonly ambientRgb?: readonly [number, number, number];
  readonly sunAzimuthDeg?: number;
  readonly sunElevationDeg?: number;
}

export interface WorldAtmoStateInput {
  readonly defaultStage?: string;
  readonly timeStages?: readonly WorldAtmoStageInput[];
}

export interface ResolvedWorldAtmoStage {
  readonly stage: string;
  readonly skyColor: string;
  readonly horizonColor: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly ambientRgb: readonly [number, number, number];
  readonly sunAzimuthDeg: number;
  readonly sunElevationDeg: number;
  readonly sunKeyRgb: readonly [number, number, number];
  readonly skyBounceRgb: readonly [number, number, number];
  readonly groundBounceRgb: readonly [number, number, number];
  readonly exposureEv: number;
  readonly blockLightRgb: readonly [number, number, number];
  readonly nightEmissiveGain: number;
  readonly cloudCoverage: number;
  readonly cloudAltitude: number;
  readonly alpenglow: number;
  readonly mieHalo: number;
  readonly fogHeightFalloff: number;
  readonly valleyMistAltitude: number;
  readonly valleyMistDensity: number;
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

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function parseHexBytes(hex: string): readonly [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = m ? parseInt(m[1]!, 16) : 0xffffff;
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

/** Resolves the canonical world stage from authored `worldState` and manifest `atmosphere` (`ResolvedLook`). */
export function resolveWorldAtmoStage(
  worldState?: WorldAtmoStateInput | null,
  stageName?: string,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
  atmosphere?: WorldAtmosphereWire | null,
): ResolvedWorldAtmoStage {
  const stages = Array.isArray(worldState?.timeStages) ? worldState.timeStages : [];
  const named = (name?: string) => (name ? stages.find((s) => s.stage === name) : undefined);
  const s = named(stageName) ?? named(worldState?.defaultStage) ?? named('noon') ?? stages[0];
  const skyColor = s?.skyColor || tuning.fallbackSkyColor;
  const horizonColor = s?.horizonColor || tuning.fallbackHorizonColor;
  const rawFog = s?.fogColor || atmosphere?.fogColor || tuning.fallbackFogColor;
  const amb = s?.ambientRgb ?? tuning.fallbackAmbientRgb;
  const stage = s?.stage || worldState?.defaultStage || 'noon';
  const anchorLook = !worldState?.defaultStage || stage === worldState.defaultStage;
  return {
    stage,
    skyColor,
    horizonColor,
    fogColor: mixSrgbHex(rawFog, horizonColor, 0.32),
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
    sunKeyRgb: (anchorLook ? atmosphere?.sunKeyRgb : undefined) ?? DEFAULT_SUN_KEY_RGB,
    skyBounceRgb: (anchorLook ? atmosphere?.skyBounceRgb : undefined) ?? DEFAULT_SKY_BOUNCE_RGB,
    groundBounceRgb:
      (anchorLook ? atmosphere?.groundBounceRgb : undefined) ?? DEFAULT_GROUND_BOUNCE_RGB,
    exposureEv: (anchorLook ? atmosphere?.exposureEv : undefined) ?? DEFAULT_EXPOSURE_EV,
    blockLightRgb: atmosphere?.blockLightRgb ?? DEFAULT_BLOCK_LIGHT_RGB,
    nightEmissiveGain: atmosphere?.nightEmissiveGain ?? DEFAULT_NIGHT_EMISSIVE_GAIN,
    cloudCoverage: atmosphere?.clouds.coverage ?? DEFAULT_CLOUD_COVERAGE,
    cloudAltitude: atmosphere?.clouds.altitude ?? DEFAULT_CLOUD_ALTITUDE,
    alpenglow: atmosphere?.alpenglow ?? DEFAULT_ALPENGLOW,
    mieHalo: atmosphere?.mieHalo ?? DEFAULT_MIE_HALO,
    fogHeightFalloff: atmosphere?.fogHeightFalloff ?? DEFAULT_FOG_HEIGHT_FALLOFF,
    valleyMistAltitude: atmosphere?.valleyMist?.altitude ?? 0,
    valleyMistDensity:
      Math.max(0, atmosphere?.valleyMist?.density ?? 0) * VALLEY_MIST_EXTINCTION_SCALE,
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

/** Stage gain for baked `_LIGHT_BAKE.a` emissive block light: 0 at noon, full at night. */
export function computeStageEmissiveGain(stage: string, nightEmissiveGain = 1): number {
  const gain = Math.max(0, nightEmissiveGain);
  if (stage === 'night') return gain;
  if (stage === 'golden_hour') return 0.55 * gain;
  if (stage === 'dawn') return 0.25 * gain;
  return 0;
}

/** Computes tone-mapping exposure multiplier from a look's EV offset. */
export function computeExposureFromEv(
  exposureEv: number,
  baseExposure = WORLD_ATMO_TUNING.acesExposure,
): number {
  return baseExposure * Math.pow(2, Number.isFinite(exposureEv) ? exposureEv : 0);
}

/** Computes solar vectors, look-driven sun key, and sky-bounce fill intensities from a stage. */
export function computeWorldSunParams(
  stage: ResolvedWorldAtmoStage,
  tuning: AtmoTuningSpec = WORLD_ATMO_TUNING,
): ComputedWorldSunParams {
  const daylight = clamp01((stage.sunElevationDeg + 6) / 24);
  const lightEl =
    stage.sunElevationDeg >= 0 ? stage.sunElevationDeg : Math.max(18, -stage.sunElevationDeg + 10);
  const warmth = 1 - clamp01((lightEl - 12) / 42);
  const [kr, kg, kb] = stage.sunKeyRgb ?? DEFAULT_SUN_KEY_RGB;
  const keyMax = Math.max(kr, kg, kb, 1e-4);
  const lookSunHex = toHexColor(
    linearToSrgbByte(kr / keyMax),
    linearToSrgbByte(kg / keyMax),
    linearToSrgbByte(kb / keyMax),
  );
  let sunHex = mixSrgbHex(lookSunHex, '#ffba73', warmth * 0.35);
  if (daylight < 1) sunHex = mixSrgbHex('#9ab0e6', sunHex, daylight);
  const [ax, ay, az] = stage.ambientRgb;
  const ambLuma = clamp01(0.2126 * ax + 0.7152 * ay + 0.0722 * az);
  const [sr, sg, sb] = stage.skyBounceRgb ?? DEFAULT_SKY_BOUNCE_RGB;
  const bounceLuma = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
  const bounceScale = Math.min(1.6, Math.max(0.45, bounceLuma / REF_SKY_BOUNCE_LUMA));
  const nightIntensity = Math.max(0.32, SUN_NIGHT_BASE * (keyMax / REF_SUN_KEY_MAX));
  const dayIntensity = keyMax * SUN_KEY_SCALE;
  const isNight = stage.stage === 'night';
  const twilightness = isNight ? 0 : 1 - daylight;
  const sunIntensity =
    (lerpNum(nightIntensity, dayIntensity, daylight) + tuning.twilightKeyBoost * twilightness) *
    (isNight ? tuning.nightFillRatio : 1);
  return {
    daylight,
    warmth,
    sunDir: dirFromAngles(stage.sunAzimuthDeg, stage.sunElevationDeg),
    lightDir: dirFromAngles(stage.sunAzimuthDeg, lightEl),
    sunHex,
    sunIntensity,
    stageLightScale: clamp01(sunIntensity / Math.max(dayIntensity, nightIntensity)),
    hemiIntensity:
      lerpNum(HEMI_NIGHT_BASE, HEMI_DAY_BASE, daylight) *
      (0.72 + 0.32 * ambLuma) *
      (0.75 + 0.25 * bounceScale),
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
