import worldFloraRaw from './shaders/worldFlora.glsl';
import worldAerialRaw from './shaders/worldAerial.glsl';
import { parseGlslSections } from './glslSections';
import { SDK_DEFAULT_ATMO_TUNING, type AshfoxAtmoTuningSpec } from './tuning';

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
  readonly cloudCoverage: number;
}

export interface ComputedWorldSunParams {
  readonly daylight: number;
  readonly warmth: number;
  readonly sunDir: readonly [number, number, number];
  readonly lightDir: readonly [number, number, number];
  readonly sunHex: string;
  readonly sunIntensity: number;
  readonly hemiIntensity: number;
}

const FLORA_SECTIONS = parseGlslSections(worldFloraRaw);
const AERIAL_SECTIONS = parseGlslSections(worldAerialRaw);

export const WORLD_AERIAL_VERT_PARS = AERIAL_SECTIONS.vert_pars!;
export const WORLD_AERIAL_VERT_BODY = AERIAL_SECTIONS.vert_body!;
export const WORLD_AERIAL_FRAG_PARS = AERIAL_SECTIONS.frag_pars!;
export const WORLD_AERIAL_LIGHTS_BODY = AERIAL_SECTIONS.lights_body!;
export const WORLD_AERIAL_FRAG_BODY = AERIAL_SECTIONS.frag_body!;

export const WORLD_FLORA_VERT_PARS = FLORA_SECTIONS.flora_vert_pars!;
export const WORLD_FLORA_VERT_BODY = FLORA_SECTIONS.flora_vert_body!;
export const WORLD_FLORA_FADE_VERT_PARS = FLORA_SECTIONS.flora_fade_vert_pars!;
export const WORLD_FLORA_FADE_VERT_BODY = FLORA_SECTIONS.flora_fade_vert_body!;
export const WORLD_FLORA_FADE_FRAG_PARS = FLORA_SECTIONS.flora_fade_frag_pars!;
export const WORLD_FLORA_FADE_FRAG_BODY = FLORA_SECTIONS.flora_fade_frag_body!;
export const WORLD_FOLIAGE_NORM_FRAG = FLORA_SECTIONS.foliage_norm_frag!;
export const WORLD_FOLIAGE_SSS_FRAG_PARS = FLORA_SECTIONS.foliage_sss_frag_pars!;
export const WORLD_FOLIAGE_SSS_FRAG_BODY = FLORA_SECTIONS.foliage_sss_frag_body!;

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
  return toHexColor(
    lerpNum(pa[0], pb[0], k),
    lerpNum(pa[1], pb[1], k),
    lerpNum(pa[2], pb[2], k),
  );
}

/** Resolves the canonical world stage from authored `worldState`. */
export function resolveWorldAtmoStage(
  worldState?: WorldAtmoStateInput | null,
  stageName?: string,
  tuning: AshfoxAtmoTuningSpec = SDK_DEFAULT_ATMO_TUNING,
): ResolvedWorldAtmoStage {
  const stages = Array.isArray(worldState?.timeStages) ? worldState.timeStages : [];
  const named = (name?: string) => (name ? stages.find((s) => s.stage === name) : undefined);
  const s = named(stageName) ?? named(worldState?.defaultStage) ?? named('noon') ?? stages[0];
  const skyColor = s?.skyColor || tuning.fallbackSkyColor;
  const horizonColor = s?.horizonColor || tuning.fallbackHorizonColor;
  const rawFog = s?.fogColor || tuning.fallbackFogColor;
  const fogColor = mixSrgbHex(rawFog, horizonColor, 0.32);
  const amb = s?.ambientRgb ?? tuning.fallbackAmbientRgb;
  return {
    stage: s?.stage || worldState?.defaultStage || 'noon',
    skyColor,
    horizonColor,
    fogColor,
    fogDensity: typeof s?.fogDensity === 'number' ? s.fogDensity : tuning.fallbackFogDensity,
    ambientRgb: [amb[0] ?? 0.88, amb[1] ?? 0.91, amb[2] ?? 0.96],
    sunAzimuthDeg:
      typeof s?.sunAzimuthDeg === 'number' ? s.sunAzimuthDeg : tuning.fallbackSunAzimuthDeg,
    sunElevationDeg:
      typeof s?.sunElevationDeg === 'number' ? s.sunElevationDeg : tuning.fallbackSunElevationDeg,
    cloudCoverage: tuning.cloudCoverage,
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

/** Computes solar vectors, golden-hour warmth, and GI fill intensities from a stage. */
export function computeWorldSunParams(
  stage: ResolvedWorldAtmoStage,
  tuning: AshfoxAtmoTuningSpec = SDK_DEFAULT_ATMO_TUNING,
): ComputedWorldSunParams {
  const daylight = clamp01((stage.sunElevationDeg + 6) / 24);
  const lightEl =
    stage.sunElevationDeg >= 0 ? stage.sunElevationDeg : Math.max(18, -stage.sunElevationDeg + 10);
  const warmth = 1 - clamp01((lightEl - 12) / 42);
  let sunHex = mixSrgbHex('#fff5e4', '#ffba73', warmth * 0.72);
  if (daylight < 1) sunHex = mixSrgbHex('#9ab0e6', sunHex, daylight);
  const [ax, ay, az] = stage.ambientRgb;
  const ambLuma = clamp01(0.2126 * ax + 0.7152 * ay + 0.0722 * az);
  return {
    daylight,
    warmth,
    sunDir: dirFromAngles(stage.sunAzimuthDeg, stage.sunElevationDeg),
    lightDir: dirFromAngles(stage.sunAzimuthDeg, lightEl),
    sunHex,
    sunIntensity: lerpNum(
      tuning.sunNightIntensity,
      tuning.sunDayIntensity + (1 - warmth) * 0.45,
      daylight,
    ),
    hemiIntensity:
      lerpNum(tuning.hemiNightIntensity, tuning.hemiDayIntensity, daylight) *
      (0.72 + 0.32 * ambLuma),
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

/** Computes 2-cascade (0-32m hero + 32-145m far) or multi-cascade split fractions. */
export function computeCsmSplits(amount: number, _near: number, far: number, target: number[]): void {
  if (amount <= 1) {
    target.push(1);
    return;
  }
  const hero = Math.min(0.9, 32 / Math.max(far, 1));
  target.push(hero);
  for (let i = 2; i < amount; i += 1) {
    target.push(hero + ((1 - hero) * (i - 1)) / (amount - 1));
  }
  target.push(1);
}
