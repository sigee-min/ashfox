/**
 * Canonical engine-agnostic ambient emitter contract (Layer 1 spec SSOT).
 *
 * Two authorities, never duplicated:
 * - Declarative ambient effect presets and auto-attach rules are authored once
 *   in `packages/library/std/core/vfx/ambient.ashfox` and projected below by
 *   `npm run check:sdk-parity -- --write`.
 * - Tier-invariant simulation and culling constants live only in
 *   `WORLD_AMBIENT_TUNING`.
 */
import { WORLD_TIME_STAGES, type WorldTimeStage } from './timeStages.ts';

// @ashfox:generated-start environment
// prettier-ignore
export const environment = {"effects":{"hearth_flame":{"motion":{"initSpeedY":0.35,"spreadSpeed":0.14},"weather":"","requiresRadius":false},"ember":{"motion":{"initSpeedY":0.55,"spreadSpeed":0.32},"weather":"","requiresRadius":false},"chimney_smoke":{"motion":{"initSpeedY":0.35,"spreadSpeed":0.12},"weather":"","requiresRadius":true},"firefly":{"motion":{"initSpeedY":0.05,"spreadSpeed":0.18},"weather":"","requiresRadius":false},"sun_dust":{"motion":{"initSpeedY":0,"spreadSpeed":0.06},"weather":"","requiresRadius":false},"leaf_fall":{"motion":{"initSpeedY":-0.1,"spreadSpeed":0.22},"weather":"","requiresRadius":false},"petal_fall":{"motion":{"initSpeedY":-0.08,"spreadSpeed":0.24},"weather":"","requiresRadius":false},"fountain_mist":{"motion":{"initSpeedY":0.25,"spreadSpeed":0.36},"weather":"","requiresRadius":false},"shore_mist":{"motion":{"initSpeedY":0.08,"spreadSpeed":0.22},"weather":"","requiresRadius":false},"splash":{"motion":{"initSpeedY":1.85,"spreadSpeed":0.85},"weather":"","requiresRadius":false},"rain":{"motion":{"initSpeedY":-2.5,"spreadSpeed":0.15},"weather":"rain","requiresRadius":false},"snow":{"motion":{"initSpeedY":-0.2,"spreadSpeed":0.25},"weather":"snowstorm","requiresRadius":false},"ash":{"motion":{"initSpeedY":-0.2,"spreadSpeed":0.25},"weather":"ashfall","requiresRadius":false}},"profiles":{"clear":{"preset":"clear","climates":["temperate","arid","tropical","tundra","volcanic"],"fogMultiplier":1,"windSpeed":2.5,"precipIntensity":0,"precipKind":"none","precipPreset":null,"impact":null,"wetness":0,"cloud":0,"puddleLevel":0,"rippleRate":0},"rain":{"preset":"rain","climates":["temperate","tropical"],"fogMultiplier":1.6,"windSpeed":7.5,"precipIntensity":0.72,"precipKind":"rain","precipPreset":"rain","impact":"splash","wetness":0.72,"cloud":1,"puddleLevel":0.321111111111111,"rippleRate":1.6},"snowstorm":{"preset":"snowstorm","climates":["tundra"],"fogMultiplier":2.1,"windSpeed":12,"precipIntensity":0.85,"precipKind":"snow","precipPreset":"snow","impact":null,"wetness":0,"cloud":1,"puddleLevel":0,"rippleRate":0},"ashfall":{"preset":"ashfall","climates":["volcanic"],"fogMultiplier":1.9,"windSpeed":5.5,"precipIntensity":0.6,"precipKind":"ash","precipPreset":"ash","impact":null,"wetness":0,"cloud":1,"puddleLevel":0,"rippleRate":0}}} as const;
// @ashfox:generated-end environment

/** Initial velocity in m/s and emitter constraints shared by engine runtimes. */
export interface AmbientPresetRule {
  readonly motion: { readonly initSpeedY: number; readonly spreadSpeed: number };
  readonly weather: string;
  readonly requiresRadius: boolean;
}

export const effectRules: Readonly<Record<string, AmbientPresetRule>> = environment.effects;
export const AMBIENT_RAIN_CONDITION =
  Object.values(environment.profiles).find((p) => p.wetness > 0)?.preset ?? '';
export type AmbientPresetId = string;

/** Local camera volume and default top-down precipitation grid, in metres. */
export const WEATHER_VOLUME = Object.freeze({ width: 30, height: 20, belowCamera: 6 });
export const WEATHER_GRID = Object.freeze({ resolution: 64, span: 32, maxSplashSlope: 0.75 });

/** Geometric emitter volume shapes supported by `WorldAmbientEmitter`. */
export const AMBIENT_EMITTER_SHAPES = ['point', 'box', 'surface'] as const;
export type AmbientEmitterShape = (typeof AMBIENT_EMITTER_SHAPES)[number];

/** Ambient particle blend modes declared by `std/core/vfx/ambient` presets. */
export const AMBIENT_BLEND_MODES = ['additive', 'alpha'] as const;
export type AmbientBlendMode = (typeof AMBIENT_BLEND_MODES)[number];

/** Ambient particle sprite shapes declared by `std/core/vfx/ambient` presets. */
export const AMBIENT_SPRITE_SHAPES = ['puff', 'voxel_cube', 'cross_card', 'shard'] as const;
export type AmbientSpriteShape = (typeof AMBIENT_SPRITE_SHAPES)[number];

/**
 * Resolved authored preset fields carried from `std/core/vfx/ambient.ashfox`
 * through the compiled world manifest (`worldState.life.ambientPresets`).
 * Engine-only simulation parameters (such as initial velocity kinematics) are
 * kept distinct from this shared authored contract.
 */
export interface WorldAmbientPreset {
  /** Present together for effects outside the shipped simulation defaults. */
  readonly initSpeedY?: number;
  readonly spreadSpeed?: number;
  readonly requiresRadius?: boolean;
  readonly condition?: string;
  readonly spawnRate: number;
  readonly lifetime: number;
  readonly sizeStart: number;
  readonly sizeEnd: number;
  readonly colorStart: string;
  readonly colorEnd: string;
  readonly alphaStart: number;
  readonly alphaEnd: number;
  readonly blend: AmbientBlendMode;
  readonly buoyancy: number;
  readonly drag: number;
  readonly windCoupling: number;
  readonly curlStrength: number;
  readonly lit: boolean;
  readonly emissiveGain: number;
  readonly softFade: number;
  readonly sprite: AmbientSpriteShape;
}

export type AmbientVolumePreset = AmbientPresetId;

/** The weather row owns the binding. Non-precipitating rows have no effect. */
export interface WeatherResponse {
  readonly wetness: number;
  readonly impact: AmbientVolumePreset | null;
  readonly cloud: number;
  readonly rain?: number;
  readonly puddleLevel?: number;
  readonly rippleRate?: number;
}

export const weatherResponse = (row: {
  readonly preset: string;
  readonly response?: WeatherResponse;
}): WeatherResponse | undefined =>
  row.response ??
  (Object.hasOwn(environment.profiles, row.preset)
    ? environment.profiles[row.preset as keyof typeof environment.profiles]
    : undefined);

export interface WorldWeatherEffect {
  readonly response?: WeatherResponse;
  readonly precipPreset: AmbientVolumePreset | null;
}

/** Map of resolved ambient presets keyed by `AmbientPresetId`. */
export type WorldAmbientPresetMap = Readonly<Partial<Record<AmbientPresetId, WorldAmbientPreset>>>;

const ambientStageBits = {
  [WORLD_TIME_STAGES[0]]: 1,
  [WORLD_TIME_STAGES[1]]: 2,
  [WORLD_TIME_STAGES[2]]: 4,
  [WORLD_TIME_STAGES[3]]: 8,
} as const satisfies Record<WorldTimeStage, number>;

/** Ambient aliases and composite masks are local to emitters. */
export const AMBIENT_STAGE_BITS = Object.freeze({
  ...ambientStageBits,
  day: (ambientStageBits.dawn | ambientStageBits.noon) as 3,
  dusk: ambientStageBits.golden_hour,
  all: Object.values(ambientStageBits).reduce<number>((mask, bit) => mask | bit, 0) as 15,
});

/** Tier-invariant constants shared by every ambient runtime and the compiler collector. */
export interface AmbientTuningSpec {
  /** Global multiplier on each preset's `windCoupling` against world wind speed. */
  readonly windCouplingScale: number;
  /** Spatial/temporal frequency of curl-noise turbulence (rad/m). */
  readonly curlFrequency: number;
  /** Near-depth soft-fade start distance in metres. */
  readonly softFadeStartM: number;
  /** Near-depth soft-fade full-opacity distance in metres. */
  readonly softFadeEndM: number;
  /** Distance from viewer (metres) where ambient emitters begin fading out. */
  readonly distanceFadeStartM: number;
  /** Distance from viewer (metres) where ambient emitters reach zero opacity. */
  readonly distanceFadeEndM: number;
  /** Hard cap on `WorldAmbientEmitter` entries assigned to any single world chunk. */
  readonly maxEmittersPerChunk: number;
  readonly pointRadiusM: number;
  readonly volumeAreaM2: number;
  readonly volumeScaleMin: number;
  readonly volumeScaleMax: number;
  readonly pointParticleCap: number;
  readonly volumeParticleCap: number;
  readonly particlePeriodS: number;
  readonly weatherPeriodS: number;
  readonly intensityEpsilon: number;
  readonly splashShare: number;
  readonly splashMaxCount: number;
}

export const WORLD_AMBIENT_TUNING: AmbientTuningSpec = Object.freeze({
  windCouplingScale: 1,
  curlFrequency: 0.35,
  softFadeStartM: 0.25,
  softFadeEndM: 1.5,
  distanceFadeStartM: 48,
  distanceFadeEndM: 96,
  maxEmittersPerChunk: 32,
  pointRadiusM: 0.22,
  volumeAreaM2: 64,
  volumeScaleMin: 1,
  volumeScaleMax: 6,
  pointParticleCap: 256,
  volumeParticleCap: 512,
  particlePeriodS: 6300,
  weatherPeriodS: 3600,
  intensityEpsilon: 0.0001,
  splashShare: 0.2,
  splashMaxCount: 2048,
});

/** Tier-invariant precipitation, sky tint, and foliage wind coefficients shared across SDKs. */
const WEATHER_TUNING_DATA = {
  calmWindX: 0.7,
  calmWindZ: 0.3,
  windDirX: 0.82,
  windDirZ: 0.57,
  floraGroundAmp: 0.09,
  floraGroundFreq: 1.45,
  floraCanopyAmp: 0.1,
  floraCanopyFreq: 1.15,
  floraMaxAmp: 0.34,
  rainFallSpeed: -14,
  rainMaxBuoyancy: -6,
  rainWindCoupling: 0.45,
  rainCurlStrength: 0.05,
  rainWidth: 0.018,
  rainMinWidth: 0.012,
  rainWidthScale: 0.45,
  rainHeight: 0.55,
  rainColorHex: '#c8dcf0',
  rainAlpha: 0.48,
  snowFallSpeed: -1.4,
  snowMaxBuoyancy: -0.6,
  snowWindCoupling: 0.85,
  snowCurlStrength: 0.65,
  snowSize: 0.085,
  snowColorHex: '#f4f8ff',
  snowAlpha: 0.82,
  splashMinWidth: 0.08,
  splashWidthScale: 1.4,
  splashAspect: 0.72,
  splashWidth: 0.14,
  splashHeight: 0.1,
  splashColorHex: '#e6f4fc',
  splashAlpha: 0.75,
  defaultSoftFade: 0.4,
  skyTintNightRgb: Object.freeze([0.22, 0.26, 0.36] as const),
  skyTintDawnRgb: Object.freeze([0.95, 0.82, 0.74] as const),
  skyTintGoldenHourRgb: Object.freeze([1, 0.8, 0.58] as const),
  skyTintMinLuma: 0.3,
  skyTintMix: 0.45,
};

export const WEATHER_TUNING: Readonly<typeof WEATHER_TUNING_DATA> =
  Object.freeze(WEATHER_TUNING_DATA);

export type WeatherTuningSpec = typeof WEATHER_TUNING;

/** Common simulation controls shared by every ambient emitter. */
interface AmbientEmitterBase {
  readonly rateScale: number;
  /** Stable emitter key, hashed together with the particle index by the runtime. */
  readonly seed: string;
  /** Bitmask over WORLD_TIME_STAGES (dawn=1, noon=2, golden_hour=4, night=8). */
  readonly stageMask: number;
  readonly lightRef?: string;
}

type AmbientPoint = {
  readonly shape: 'point';
  readonly position: readonly [number, number, number];
  readonly min?: never;
  readonly max?: never;
};

/** Declarative world ambient particle emitter emitted by the compiler collector. */
export type WorldAmbientEmitter = AmbientEmitterBase &
  (
    | (AmbientPoint & {
        readonly preset: AmbientPresetId;
        readonly radius: number;
      })
    | (AmbientPoint & {
        readonly preset: AmbientPresetId;
        readonly radius?: never;
      })
    | {
        readonly preset: AmbientPresetId;
        readonly shape: 'box' | 'surface';
        readonly min: readonly [number, number, number];
        readonly max: readonly [number, number, number];
        readonly position?: never;
        readonly radius?: never;
      }
  );
