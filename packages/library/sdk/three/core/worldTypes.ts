import type {
  WorldAmbientEmitter,
  WorldAmbientPresetMap,
  WorldWeatherEffect,
} from '../../spec/ambient';
import type { ResolvedCamera } from '../../spec/camera';
import type { WorldLightFixture, WorldLightEnclosure } from '../../spec/lightFixtures';
import type { WorldStagePolicy } from '../../spec/timeStages';
import type * as THREE from 'three';
import type { AshfoxWorldLifeLoop, LifeVector } from './worldLifeWalk';
import type { AshfoxWaterElevationGrid } from './worldWaterMath';
import type { WorldHeightField, WorldManifestWire } from '../../spec/worldManifest';
import type { LookQualityTier } from '../../spec/look';
import type { AshfoxWetnessState, WorldPrecipKind } from '../../spec/wetness';
import type { WorldDeliveryManifest } from '../../spec/worldDelivery';
import type { Phase2ProducerBundle } from './temporalCamera/frame/contracts';

export interface WorldDeliveryStats {
  readonly fetchCalls: number;
  readonly activeHolders: number;
  readonly activeWaiters: number;
  readonly activeLeases: number;
  readonly activeBlobs: number;
  readonly stagingBytes: number;
  readonly peakStagingBytes: number;
  readonly peakRetainedBytes: number;
  readonly revokedUrls: number;
}

export interface WorldDeliveryLease {
  readonly url: string;
  readonly release: () => void;
}

export interface WorldDeliveryHandle {
  readonly deliveryUrl: string;
  readonly baseDirUrl: string;
  readonly inventory: WorldDeliveryManifest;
  readonly acquireBlobUrl: (
    relPath: string,
    opts?: { readonly signal?: AbortSignal },
  ) => Promise<WorldDeliveryLease>;
  readonly readEntryBytes: (
    relPath: string,
    opts?: { readonly signal?: AbortSignal },
  ) => Promise<Uint8Array>;
  readonly resolveBlobUrl: (url: string) => string;
  readonly canLoadGlb: boolean;
  readonly prepareBuffer: (
    buffer: ArrayBufferLike | Uint8Array,
    resourcePath: string,
    signal?: AbortSignal,
    isTextureLive?: (uri: string, samplerKey: string) => boolean,
    skipTextureUrls?: readonly string[],
  ) => Promise<() => void>;
  readonly loadGlb: (url: string, opts?: Record<string, unknown>) => unknown;
  readonly fetchFn: typeof fetch;
  readonly stats: () => WorldDeliveryStats;
  readonly dispose: () => void;
}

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
    readonly trade: string;
    readonly carry: 'none' | 'night' | 'dusk';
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
    readonly scale: number;
    readonly feed: string;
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
  readonly bodyIndex?: number;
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
  readonly radius: number;
  readonly intensity: number;
  readonly flicker?: number;
  readonly shadow?: boolean;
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

export interface AshfoxWorldBoxCollider {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: 'structure' | 'overhang' | 'boulder' | 'bridge' | 'trunk';
}

export interface AshfoxWorldChunkMeta {
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly heightMin: number;
  readonly heightMax: number;
  readonly lodErrors?: readonly [number, number, number];
  readonly navRes?: number;
  readonly zoneIds?: readonly string[];
  readonly landmarkCount?: number;
  readonly subBinPath?: string;
  readonly subSpanCount?: number;
  readonly boxColliders?: readonly AshfoxWorldBoxCollider[];
}

export interface AshfoxWorldVerticalSpan {
  readonly floorY: number;
  readonly ceilingY: number;
  readonly subterranean: boolean;
  readonly skyAccess: number;
}

export interface AshfoxWorldCaveOpening {
  readonly kind: 'portal' | 'skylight' | 'branch';
  readonly position: readonly [number, number, number];
  readonly radius: number;
}

interface AshfoxWorldCaveMeta {
  readonly name: string;
  readonly profile: string;
  readonly lighting: string;
  readonly connectRoads: boolean;
  readonly entrance: readonly [number, number, number];
  readonly exit?: readonly [number, number, number];
  readonly radius: number;
  readonly openings: readonly AshfoxWorldCaveOpening[];
}

export interface AshfoxWorldNavNode {
  readonly id: string;
  readonly kind: string;
  readonly position: readonly [number, number, number];
}

export interface AshfoxWorldNavEdge {
  readonly from: string;
  readonly to: string;
  readonly cost: number;
  readonly kind: string;
}

export interface AshfoxWorldNavGraph {
  readonly nodes: readonly AshfoxWorldNavNode[];
  readonly edges: readonly AshfoxWorldNavEdge[];
}

interface AshfoxWorldZoneEntry {
  readonly model: string;
  readonly weight: number;
  readonly countMin: number;
  readonly countMax: number;
  readonly time: string;
  readonly crowd?: number;
}

export interface AshfoxWorldZone {
  readonly name: string;
  readonly kind: string;
  readonly bounds: {
    readonly minX: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxZ: number;
  };
  readonly danger: number;
  readonly spawnPoints?: readonly (readonly [number, number, number])[];
  readonly encounter?: {
    readonly cooldown: number;
    readonly maxActive: number;
    readonly entries: readonly AshfoxWorldZoneEntry[];
  };
}

export interface AshfoxWorldPlayableBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export type AshfoxWorldCameraSpawn = NonNullable<WorldManifestWire['cameraSpawn']>;

export interface AshfoxWorldSettlementPlacement {
  readonly structure: string;
  readonly settlement?: string;
  readonly alias?: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
}

export interface AshfoxWorldSettlement {
  readonly name?: string;
  readonly placements?: readonly AshfoxWorldSettlementPlacement[];
}

/** Typed SDK view of a world manifest validated by `readWorldManifest` (`spec/worldManifest.ts`). */
export interface AshfoxWorldManifest extends WorldManifestWire {
  readonly playableBounds?: AshfoxWorldPlayableBounds;
  readonly worldState?: AshfoxWorldStateMeta;
  readonly settlements?: readonly AshfoxWorldSettlement[];
  readonly navGraph?: AshfoxWorldNavGraph;
  readonly caves?: readonly AshfoxWorldCaveMeta[];
  readonly zones?: readonly AshfoxWorldZone[];
  readonly chunks: readonly AshfoxWorldChunkMeta[];
}

export interface AshfoxWorldPathResult {
  readonly found: boolean;
  readonly totalCost: number;
  readonly nodeIds: readonly string[];
  readonly waypoints: readonly (readonly [number, number, number])[];
}

export interface AshfoxWorldEncounterRoll {
  readonly model: string;
  readonly count: number;
  readonly position: readonly [number, number, number];
}

export interface AshfoxWorldChunkHandle {
  readonly cx: number;
  readonly cz: number;
  readonly meta: AshfoxWorldChunkMeta;
  readonly root: THREE.Object3D;
  readonly lod?: THREE.LOD;
  readonly navBytes?: Uint8Array;
  readonly heightBytes?: Uint8Array;
  readonly heightField?: WorldHeightField;
  readonly subBytes?: Uint8Array;
  readonly subData?: AshfoxSubChunkData;
  readonly boxColliders: readonly AshfoxWorldBoxCollider[];
}

export interface AshfoxWorldLoadOptions {
  readonly parent?: THREE.Object3D;
  readonly manifest?: AshfoxWorldManifest;
  readonly structures?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  /** Stream navigation, height and cave query data. Static scatter loads any cave masks it needs. */
  readonly streamSidecars?: boolean;
  readonly renderer?: THREE.WebGLRenderer;
  readonly camera?: THREE.Camera;
  readonly delivery?: WorldDeliveryHandle;
  readonly transcoder?: {
    readonly jsUrl?: string;
    readonly wasmUrl?: string;
    readonly maxWorkers?: number;
  };
  readonly enableAtmosphere?: boolean;
  readonly quality?: LookQualityTier;
  readonly lighting?: {
    readonly maxLights?: number;
    readonly shadowLights?: 0 | 1 | 2;
  };
}

export interface AshfoxWorldHandle {
  setCamera(camera: ResolvedCamera): void;
  setQuality(tier: LookQualityTier): void;
  readonly id: string;
  readonly manifest: AshfoxWorldManifest;
  readonly root: THREE.Group;
  readonly horizon: THREE.Object3D;
  readonly canopy?: THREE.Object3D;
  readonly activeTimeStage: string;
  readonly activeWeather: string;
  readonly atmosphere?: AshfoxWorldAtmosphere;
  readonly weather?: AshfoxWorldWeatherController;
  readonly producers?: Phase2ProducerBundle;
  loadChunk(cx: number, cz: number): Promise<AshfoxWorldChunkHandle | undefined>;
  unloadChunk(cx: number, cz: number): boolean;
  streamAround(
    cameraOrPos: AshfoxCameraTarget,
    viewRadius?: number,
  ): Promise<readonly AshfoxWorldChunkHandle[]>;
  getLoadedChunks(): readonly AshfoxWorldChunkHandle[];
  setTimeStage(stage: string): AshfoxWorldTimeStage | undefined;
  setWeather(preset: string): AshfoxWorldWeatherPreset | undefined;
  setWetness(partial: Partial<AshfoxWetnessState>): AshfoxWetnessState;
  getWetness(): AshfoxWetnessState;
  queryWetExposureAt(wx: number, wy: number, wz: number): number;
  bindDynamicEntity(entityRoot: THREE.Object3D): () => void;
  getActiveNightLights(): readonly AshfoxWorldNightLight[];
  getActiveSubterraneanLights(): readonly AshfoxWorldNightLight[];
  setWaterMaterial(material: THREE.Material): void;
  updateWater(dt: number): void;
  updateFlora(dt: number): void;
  attachAtmosphere(renderer?: THREE.WebGLRenderer, camera?: THREE.Camera): AshfoxWorldAtmosphere;
  render(camera: THREE.Camera): boolean;
  update(dt: number, camera?: THREE.Camera): void;
  /** Reset world clocks and step to a deterministic still instant for capture. */
  updateStill(camera: THREE.Camera, time?: number): void;
  findPath(
    fromPt: readonly [number, number] | readonly [number, number, number],
    toPt: readonly [number, number] | readonly [number, number, number],
  ): AshfoxWorldPathResult;
  heightAt(wx: number, wz: number, refY?: number): number | undefined;
  sampleVerticalSpanAt(wx: number, wz: number, refY: number): AshfoxWorldVerticalSpan | undefined;
  isWalkableAt(wx: number, wz: number, refY?: number): boolean | undefined;
  zonesAt(wx: number, wz: number): readonly AshfoxWorldZone[];
  rollEncounter(
    zoneName: string,
    seed: number,
    timeOfDay?: 'day' | 'night' | 'any',
  ): AshfoxWorldEncounterRoll | null;
  dispose(): void;
}
