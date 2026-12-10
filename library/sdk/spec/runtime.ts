import type { AtmoTuningSpec } from './atmo.ts';
import type { WaterOpticalPreset } from './water.ts';
import type { AshfoxReflectionTier, AshfoxWetnessState } from './wetness.ts';

/** Shader dialects the shader-core emitter can target. */
export type AshfoxShaderDialect = 'glsl' | 'gdshader' | 'hlsl' | 'wgsl';

/** Uniform payload accepted by every engine adapter. */
export type AshfoxUniformValue = number | readonly number[];

/** Minimal engine renderer surface the Layer 2 engine adapters implement. */
export interface AshfoxRendererAdapter {
  readonly dialect: AshfoxShaderDialect;
  readonly maxReflectionTier: AshfoxReflectionTier;
  setGlobalUniform(name: string, value: AshfoxUniformValue): void;
}

/** Splices shader-core modules into engine materials without owning engine I/O. */
export interface AshfoxMaterialHookAdapter<TMaterial> {
  attach(material: TMaterial, modules: readonly string[]): TMaterial;
  detach(material: TMaterial): void;
}

export interface AshfoxAtmosphereHost {
  applyAtmoTuning(tuning: AtmoTuningSpec): void;
  setTimeOfDay(hours: number): void;
}

export interface AshfoxWetnessHost {
  applyWetness(state: AshfoxWetnessState): void;
}

export interface AshfoxWaterOpticalHost {
  applyWaterOptics(preset: WaterOpticalPreset): void;
}

export interface AshfoxActorHost<TActor> {
  spawnActor(id: string): TActor;
  despawnActor(actor: TActor): void;
  updateActors(dtSeconds: number, cameraPosition: readonly [number, number, number]): void;
}

export interface AshfoxWorldStreamHost {
  loadChunk(cx: number, cz: number): Promise<void>;
  unloadChunk(cx: number, cz: number): void;
  readonly loadedChunkCount: number;
}

/** Distance thresholds (metres) for LOD switching and animation culling. */
export interface AshfoxLodPolicy {
  readonly lodDistances: readonly [number, number, number];
  readonly animCullDistance: number;
}

export const DEFAULT_LOD_DISTANCES: readonly [number, number, number] = Object.freeze([0, 18, 45]);

export const ANIM_CULL_DISTANCE = 80;

/** Seed mix XORed into the caller's encounter seed; also the state used when the mix yields 0. */
export const ENCOUNTER_SEED_MIX = 0x9e3779b9;
/** xorshift32 shift triple `(a, b, c)`: `s ^= s << a; s ^= s >>> b; s ^= s << c`. */
export const ENCOUNTER_XORSHIFT: readonly [number, number, number] = Object.freeze([13, 17, 5]);

/**
 * One two-bone offhand IK chain: while a two-handed weapon is equipped on `weaponSocket` and
 * `freeSocket` is empty, the free arm (`upperBone` -> `lowerBone`, effector `freeSocket` or
 * `handBone`) reaches the weapon's `OFFHAND_IK_GRIP_ANCHOR`, bending toward the actor-local
 * `pole` direction.
 */
export interface AshfoxOffhandIkChain {
  readonly weaponSocket: string;
  readonly freeSocket: string;
  readonly upperBone: string;
  readonly lowerBone: string;
  readonly handBone: string;
  readonly pole: readonly [number, number, number];
}

/** Weapon anchor the free hand grips; every engine actor resolves it by this name. */
export const OFFHAND_IK_GRIP_ANCHOR = 'offhand_grip';

/** Canonical equipment alignment anchor order: `anchor_mount` first, falling back to `anchor_grip`. */
export const EQUIP_ALIGNMENT_ANCHORS: readonly [string, string] = Object.freeze(['mount', 'grip']);

/** Canonical offhand IK chains Three.js, Godot and Unity actors solve, in evaluation order. */
export const OFFHAND_IK_CHAINS: readonly AshfoxOffhandIkChain[] = Object.freeze([
  Object.freeze({
    weaponSocket: 'main_hand',
    freeSocket: 'off_hand',
    upperBone: 'left_arm',
    lowerBone: 'left_forearm',
    handBone: 'left_hand',
    pole: Object.freeze([-0.6, -0.35, 0.72] as const),
  }),
  Object.freeze({
    weaponSocket: 'off_hand',
    freeSocket: 'main_hand',
    upperBone: 'right_arm',
    lowerBone: 'right_forearm',
    handBone: 'right_hand',
    pole: Object.freeze([0.6, -0.35, 0.72] as const),
  }),
]);

/**
 * Revision bridge a Layer 3 Three.js adapter (`library/sdk/three/adapters/v<rev>/`) implements.
 * The version-agnostic Layer 2 runtime (`library/sdk/three/core/`) reaches renderer, material
 * hook, loader and shader-dialect primitives only through this surface, so a Three.js revision
 * bump replaces one adapter instead of touching the runtime.
 */
export interface ThreeVersionAdapter<TRenderer, TMaterialHooks, TLoader, TShaders> {
  readonly revision: number;
  readonly dialect: AshfoxShaderDialect;
  readonly renderer: TRenderer;
  readonly materialHooks: TMaterialHooks;
  readonly loader: TLoader;
  readonly shaders: TShaders;
}
