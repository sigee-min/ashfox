/**
 * Canonical engine-agnostic ambient emitter contract (Layer 1 spec SSOT).
 *
 * Two authorities, never duplicated:
 * - Declarative ambient effect presets and auto-attach rules are authored once
 *   in `packages/library/std/core/vfx/ambient.ashfox`; `AMBIENT_PRESET_IDS` names the
 *   shipped presets.
 * - Tier-invariant simulation and culling constants live only in
 *   `WORLD_AMBIENT_TUNING`; every engine SDK binds them or stages them in
 *   `packages/library/sdk/spec/adoption.json`.
 */
import { WORLD_TIME_STAGES, type WorldTimeStage } from './timeStages.ts';

/** Initial velocity in m/s and emitter constraints shared by engine runtimes. */
export interface AmbientPresetRule {
  readonly motion: { readonly initSpeedY: number; readonly spreadSpeed: number };
  readonly weather: string;
  readonly requiresRadius: boolean;
}

const ambientMotion = (initSpeedY: number, spreadSpeed: number, weather = '') =>
  Object.freeze({
    motion: Object.freeze({ initSpeedY, spreadSpeed }),
    weather,
    requiresRadius: false,
  });

export const AMBIENT_RAIN_CONDITION = 'rain';
export const AMBIENT_PRESET_RULES = Object.freeze({
  hearth_flame: ambientMotion(0.35, 0.14),
  ember: ambientMotion(0.55, 0.32),
  chimney_smoke: Object.freeze({ ...ambientMotion(0.35, 0.12), requiresRadius: true }),
  firefly: ambientMotion(0.05, 0.18),
  sun_dust: ambientMotion(0, 0.06),
  leaf_fall: ambientMotion(-0.1, 0.22),
  petal_fall: ambientMotion(-0.08, 0.24),
  fountain_mist: ambientMotion(0.25, 0.36),
  shore_mist: ambientMotion(0.08, 0.22),
  splash: ambientMotion(1.85, 0.85),
  [AMBIENT_RAIN_CONDITION]: ambientMotion(-2.5, 0.15, AMBIENT_RAIN_CONDITION),
  snow: ambientMotion(-0.2, 0.25, 'snowstorm'),
});
export type AmbientPresetId = keyof typeof AMBIENT_PRESET_RULES;
export const AMBIENT_PRESET_IDS = Object.freeze(
  Object.keys(AMBIENT_PRESET_RULES) as AmbientPresetId[],
);
export type AmbientRadiusPreset = {
  [Id in AmbientPresetId]: (typeof AMBIENT_PRESET_RULES)[Id]['requiresRadius'] extends true
    ? Id
    : never;
}[AmbientPresetId];

/** Compiler weather boxes require a nonempty condition between prefix and preset suffix. */
export function ambientRetirement(preset: string) {
  // Use the common ECMAScript/PCRE subset. The final assertion also excludes trailing newlines.
  const literal = preset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { shape: 'box', pattern: '^weather_[\\s\\S]+_' + literal + '(?![\\s\\S])' } as const;
}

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

export type AmbientVolumePreset = Exclude<AmbientPresetId, AmbientRadiusPreset>;

/** The weather row owns the binding. Non-precipitating rows have no effect. */
export interface WorldWeatherEffect {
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

/** Tier-invariant scattering controls for the reduced-resolution volume. */
export interface VolumetricSpec {
  readonly anisotropy: number;
  readonly extinctionScale: number;
  readonly jitterSequenceLength: number;
  readonly haloRadiusMaxM: number;
}

export const VOLUMETRIC: VolumetricSpec = Object.freeze({
  anisotropy: 0.55,
  extinctionScale: 0.85,
  jitterSequenceLength: 16,
  haloRadiusMaxM: 5,
});

// Void-and-cluster ranks on a periodic 8×8 tile, seed 806.
export const VOLUME_NOISE_RANKS = Object.freeze([
  2, 38, 20, 9, 41, 5, 48, 19, 32, 11, 57, 50, 18, 55, 15, 62, 53, 43, 26, 1, 34, 27, 39, 8, 21, 13,
  37, 63, 45, 6, 51, 30, 47, 58, 7, 22, 12, 23, 60, 0, 35, 25, 42, 54, 49, 31, 40, 17, 52, 14, 4,
  33, 16, 3, 56, 10, 29, 59, 46, 28, 61, 36, 24, 44,
]);
