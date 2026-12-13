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

/** Shipped `std/core/vfx/ambient` effect preset ids. */
export const AMBIENT_PRESET_IDS = [
  'hearth_flame',
  'ember',
  'chimney_smoke',
  'firefly',
  'sun_dust',
  'leaf_fall',
  'petal_fall',
  'fountain_mist',
  'shore_mist',
  'splash',
  'rain',
  'snow',
] as const;
export type AmbientPresetId = (typeof AMBIENT_PRESET_IDS)[number];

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
}

export const WORLD_AMBIENT_TUNING: AmbientTuningSpec = Object.freeze({
  windCouplingScale: 1,
  curlFrequency: 0.35,
  softFadeStartM: 0.25,
  softFadeEndM: 1.5,
  distanceFadeStartM: 48,
  distanceFadeEndM: 96,
  maxEmittersPerChunk: 32,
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
