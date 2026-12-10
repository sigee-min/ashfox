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
