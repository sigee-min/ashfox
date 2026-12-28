import type { AtmoTuningSpec } from './atmo.ts';
import type { ResolvedWater } from './waterWire.ts';
import type { AshfoxWetnessState } from './wetness.ts';

export interface AshfoxAtmosphereHost {
  applyAtmoTuning(tuning: AtmoTuningSpec): void;
  setTimeOfDay(hours: number): void;
}

export interface AshfoxWetnessHost {
  applyWetness(state: AshfoxWetnessState): void;
}

export interface AshfoxWaterOpticalHost {
  applyWaterOptics(water: ResolvedWater): void;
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

/** Canonical equipment alignment anchor order: `anchor_mount` first, falling back to `anchor_grip`. */
export const EQUIP_ALIGNMENT_ANCHORS: readonly [string, string] = Object.freeze(['mount', 'grip']);
