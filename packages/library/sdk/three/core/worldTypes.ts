import type {
  WorldAmbientEmitter,
  WorldAmbientPresetMap,
  WorldWeatherEffect,
} from '../../spec/ambient';
import type { WorldLightFixture, WorldLightEnclosure } from '../../spec/lightFixtures';
import type { WorldStagePolicy } from '../../spec/timeStages';
import type * as THREE from 'three';
import type { AshfoxWorldLifeLoop, LifeVector } from './worldLifeWalk';
import type { AshfoxWaterElevationGrid } from './worldWaterMath';
import type { LookQualityTier } from '../../spec/look';
import type { AshfoxWetnessState, WorldPrecipKind } from '../../spec/wetness';

export type AshfoxCameraTarget = THREE.Object3D | THREE.Vector3 | readonly [number, number, number];

export interface AshfoxSubSpanRecord {
  readonly cellIdx: number;
  readonly walkable: boolean;
  readonly portal: boolean;
  readonly road: boolean;
  readonly skyAccess: number;
  readonly floorY: number;
  readonly ceilingY: number;
}

export interface AshfoxSubChunkData {
  readonly subRes: number;
  readonly byCell: ReadonlyMap<number, readonly AshfoxSubSpanRecord[]>;
}

export interface AshfoxWorldBirdFlock {
  readonly model: string;
  readonly id: string;
  readonly center: LifeVector;
  readonly radius: number;
  readonly count: number;
  readonly stages: readonly string[];
}

/** The moving part of `manifest.worldState.life`. */
export interface AshfoxWorldLifeMeta {
  readonly ambientPresets?: WorldAmbientPresetMap;
  readonly ambientEmitters: readonly WorldAmbientEmitter[];
  readonly residents: readonly {
    readonly id: string;
    readonly speedMps: number;
    /** Resolved humanoid model, listed in `residentModels`. */
    readonly model: string;
    readonly loops: readonly AshfoxWorldLifeLoop[];
  }[];
  /** Sorted unique archetypes the residents use; each ships `npcs/<archetype>.*` sidecars. */
  readonly residentModels: readonly string[];
  readonly animals: readonly {
    readonly id: string;
    readonly species: string;
    readonly speedMps: number;
    readonly loops: readonly AshfoxWorldLifeLoop[];
  }[];
  readonly flocks: readonly AshfoxWorldBirdFlock[];
  // Structural match to AshfoxWorldVehicleLoop until worldVehicles.ts moves it to a leaf.
  readonly vehicles?: readonly {
    readonly id: string;
    readonly kind: string;
    readonly model: string;
    readonly color: number;
    readonly speedMps: number;
    readonly phase?: number;
    readonly holds?: readonly { readonly at: number; readonly dwellS: number }[];
    readonly points: readonly LifeVector[];
    readonly closed?: boolean;
    readonly stages: readonly string[];
  }[];
}

export interface AshfoxWetnessUniforms {
  readonly uAshfoxRainIntensity: { value: number };
  readonly uAshfoxSnowIntensity: { value: number };
  readonly uAshfoxSurfaceWetness: { value: number };
  readonly uAshfoxPuddleCoverage: { value: number };
  readonly uAshfoxRippleTime: { value: number };
  readonly uAshfoxShoreMap: { value: THREE.DataTexture };
  readonly uAshfoxShoreBounds: { value: THREE.Vector4 };
  readonly uAshfoxShoreRange: { value: THREE.Vector4 };
  readonly uAshfoxWetTuning: { value: THREE.Vector4 };
  readonly uAshfoxWetRipple: { value: THREE.Vector4 };
}

export interface AshfoxExportedWaterConfig {
  readonly flowSpeed?: number;
  readonly godRayStrength?: number;
  readonly underwaterClarity?: number;
}

export interface AshfoxWorldWaterEnv {
  readonly sunDir: THREE.Vector3;
  readonly sunColor: THREE.Color;
  readonly skyColor: THREE.Color;
  readonly horizonColor: THREE.Color;
  // Structural match to AshfoxAerialUniforms until worldAtmo.ts moves it to a leaf.
  readonly aerial: {
    readonly uAerialHorizonBase: { value: THREE.Vector3 };
    readonly uAerialHorizonRayleigh: { value: THREE.Vector3 };
    readonly uAerialHorizonMie: { value: THREE.Vector3 };
    readonly uAerialUpperRayleigh: { value: THREE.Vector3 };
    readonly uAerialSunDir: { value: THREE.Vector3 };
    readonly uAerialFogDensity: { value: number };
    readonly uAerialHeightFalloff: { value: number };
    readonly uAerialRefY: { value: number };
    readonly uAerialMistAltitude: { value: number };
    readonly uAerialMistDensity: { value: number };
    readonly uCameraSubterraneanFactor: { value: number };
    readonly uAshfoxUnderwater: { value: number };
    readonly uAshfoxUnderwaterDensity: { value: number };
    readonly uAshfoxUnderwaterTint: { value: THREE.Vector3 };
  } | null;
  readonly skyIrradiance: THREE.Color;
  readonly daylight: number;
  readonly cloudCoverage?: number;
  readonly cloudDensity?: number;
  readonly cloudContrast?: number;
  readonly cloudAltitude?: number;
  readonly cloudWindDir?: THREE.Vector2;
  readonly cloudWindSpeed?: number;
  readonly cloudTime?: number;
  readonly cloudStorm?: number;
  readonly cloudFieldTex?: THREE.Texture | null;
  readonly cloudFieldWindow?: THREE.Vector4;
  readonly cloudFieldReady?: number;
  readonly readCloudEnv?: (() => Partial<AshfoxWorldWaterEnv>) | null;
  readonly rainIntensity: number;
  readonly wetness: number;
  readonly rippleTime: number;
  readonly rippleRate?: number;
}

/** Per column the height of the nearest water and how near it is, as the wet ground shader reads it. */
export interface AshfoxShoreMap {
  texture: THREE.DataTexture;
  readonly bounds: THREE.Vector4;
  readonly range: THREE.Vector4;
}

export interface AshfoxWorldAtmosphere {
  attach(root: THREE.Object3D, camera?: THREE.Camera): void;
  prepareRoot(root: THREE.Object3D, meshes?: readonly THREE.Mesh[]): void;
  releaseRoot(root: THREE.Object3D): void;
  detach(): void;
  setEnabled(next: boolean): boolean;
  /** True when a stage set earlier took effect in this update. */
  update(camera?: THREE.Camera, delta?: number): boolean;
  /** Position lighting for an independent still rather than a temporally smoothed frame. */
  updateStill(camera: THREE.Camera): void;
  setStage(
    stage: AshfoxWorldTimeStage,
    opts?: { readonly weatherMultiplier?: number; readonly bake?: boolean },
  ): void;
  resetStage(): boolean;
  rebake(): void;
  isAttached(): boolean;
  isActive(): boolean;
  setSubterraneanFactor(factor: number): void;
  setWetness(partial: Partial<AshfoxWetnessState>): AshfoxWetnessState;
  getWetness(): AshfoxWetnessState;
  setShoreGrid(grid: AshfoxWaterElevationGrid | null): void;
  /** The shore map a regional world keeps itself. */
  setShoreMap(map: AshfoxShoreMap): void;
  syncWetness(): void;
  getWetnessUniforms(): AshfoxWetnessUniforms;
  getWaterEnv(): AshfoxWorldWaterEnv;
  /** Returns the stable sky zenith colour reference without allocating. */
  getSkyColor(): THREE.Color;
  getSunDirection(): THREE.Vector3;
  getSunColor(): THREE.Color;
  dispose(): void;
}

export interface AshfoxWorldTimeStage {
  /** Progress from the named anchor to the next, set by the live clock. */
  readonly fraction?: number;
  readonly stage: string;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly skyColor: string;
  readonly horizonColor: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly ambientRgb: readonly [number, number, number];
}

export interface AshfoxWorldWeatherOcclusionStats {
  readonly allocated: boolean;
  readonly resolution: number;
  readonly spanM: number;
  readonly cellSizeM: number;
  readonly originX: number;
  readonly originZ: number;
  readonly updates: number;
}

export interface AshfoxWorldWeatherStats {
  readonly quality: LookQualityTier;
  readonly kind: WorldPrecipKind;
  readonly intensity: number;
  readonly maxParticles: number;
  readonly splashesEnabled: boolean;
  readonly visibleParticles: number;
  readonly visibleSplashes: number;
  readonly drawCalls: number;
  readonly occlusionAllocated: boolean;
  readonly occlusionUpdates: number;
  readonly occlusion: AshfoxWorldWeatherOcclusionStats;
}

export interface AshfoxWorldWeatherController {
  readonly group: THREE.Group;
  update(
    dt: number,
    timeStage: string,
    wind?: { readonly x: number; readonly z: number },
    camera?: THREE.Camera,
    skyColor?: THREE.Color,
    precipKindHint?: WorldPrecipKind,
  ): void;
  setQuality(tier: LookQualityTier): void;
  markOcclusionDirty(): void;
  isOccludedAt(wx: number, wy: number, wz: number): boolean;
  reset(): void;
  getStats(): AshfoxWorldWeatherStats;
  dispose(): void;
}

export interface AshfoxWorldWeatherPreset extends WorldWeatherEffect {
  readonly preset: string;
  readonly climates: readonly string[];
  readonly fogMultiplier: number;
  readonly windSpeed: number;
  readonly precipIntensity: number;
  readonly precipKind: WorldPrecipKind;
}

export type AshfoxWorldLightFixture = WorldLightFixture;
export type AshfoxWorldLightEnclosure = WorldLightEnclosure;

export interface AshfoxWorldNightLight {
  readonly id: string;
  readonly sourceKind: string;
  readonly fixture: AshfoxWorldLightFixture;
  readonly position: readonly [number, number, number];
  readonly color: string;
  /** Reach in metres. */
  readonly radius: number;
  /** Luminous intensity in candela, independent of color. */
  readonly intensity: number;
  readonly flicker?: number;
  readonly shadow?: boolean;
  /** Indexed regional room that receives this fixture even outside the native point pool. */
  readonly room?: string;
  /** Interior and cave lights only: the pool reserves them for a viewer inside this box. */
  readonly enclosure?: AshfoxWorldLightEnclosure;
}

export interface AshfoxWorldStateMeta extends Partial<WorldStagePolicy> {
  readonly life?: AshfoxWorldLifeMeta;
  readonly defaultStage: string;
  readonly timeStages: readonly AshfoxWorldTimeStage[];
  readonly weatherPresets: readonly AshfoxWorldWeatherPreset[];
  readonly interiorLights?: readonly AshfoxWorldNightLight[];
  readonly nightLights: readonly AshfoxWorldNightLight[];
  readonly subterraneanLights?: readonly AshfoxWorldNightLight[];
  readonly maxPointLights?: number;
}

export interface AshfoxWorldVerticalSpan {
  readonly floorY: number;
  readonly ceilingY: number;
  readonly subterranean: boolean;
  readonly skyAccess: number;
}

export interface AshfoxWorldPathResult {
  readonly found: boolean;
  readonly totalCost: number;
  readonly nodeIds: readonly string[];
  readonly waypoints: readonly (readonly [number, number, number])[];
}
