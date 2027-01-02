/**
 * What a host of a regional world sees of it.
 *
 * Owner: three/core. Types only, so that the runtime's own types can name them.
 */
import type {
  RevisionListener,
  BlockEdit,
  VoxelOccupant,
  VoxelResult,
} from '../../spec/gameplay/edits';
import type { ModelStates } from '../../spec/gameNested';
import type { AshfoxImpactLights } from './impactLights';
import type * as THREE from 'three';
import type { PinSet } from './spatial/regional';
import type { SpatialBudget, SpatialWorld } from './spatial/world';

import type { LookQualityTier } from '../../spec/look';
import type { RegionalRevision, RegionalScene, RegionalTileRecord } from '../../spec/regionalIndex';
import type {
  AutoExposureConfig,
  ExposureMode,
  PostDebugView,
  PostPassFlags,
} from '../../spec/post';
import type { PostFrameStats } from './postTargets';
import type { RegionalStreamStats } from './regionalStream';
import type { ResolvedCamera } from '../../spec/camera';
import type { AshfoxWetnessState } from '../../spec/wetness';
import type { ThreeKtx2Transcoder } from './adapter';
import type { Phase2ProducerBundle } from './temporalCamera/frame/contracts';
import type {
  AshfoxWorldAtmosphere,
  AshfoxWorldNightLight,
  AshfoxWorldPathResult,
  AshfoxWorldTimeStage,
  AshfoxWorldVerticalSpan,
  AshfoxWorldWeatherController,
  AshfoxWorldWeatherPreset,
} from './worldTypes';

/** A host's own choices for a world. */
export interface AshfoxRegionalWorldLoadOptions {
  /** Key in the runtime presentation. Defaults to the requested asset id or URL. */
  readonly placement?: {
    readonly key: string;
    readonly blocks: readonly [number, number, number];
    readonly turns: 0 | 1 | 2 | 3;
  };
  readonly spatialBudget?: SpatialBudget;
  /** The host's own collision, asked at each footstep of an actor in this world. The host
   * steps and disposes it. Without it the ground under a foot is unknown. */
  readonly ground?: Pick<SpatialWorld, 'query'>;
  readonly parent?: THREE.Object3D;
  /** Picks the compressed format of the textures and takes their upload. */
  readonly renderer?: THREE.WebGLRenderer;
  /** Where the Basis transcoder stands when it is not beside the SDK module. */
  readonly transcoder?: ThreeKtx2Transcoder;
  readonly camera?: THREE.Camera;
  readonly quality?: LookQualityTier;
  readonly signal?: AbortSignal;
  readonly enableAtmosphere?: boolean;
  readonly lighting?: {
    readonly maxLights?: number;
    readonly shadowLights?: 0 | 1 | 2;
  };
}

/** A tile came into view, went out of it, or could not be loaded. */
export type AshfoxTileEvent = RegionalTileChange & {
  readonly placementKey: string;
  readonly generation: number;
};
export type RegionalTileChange =
  | { readonly type: 'shown' | 'left'; readonly tile: RegionalTileRecord }
  | {
      readonly type: 'failed';
      readonly tile: RegionalTileRecord;
      readonly reason: string;
    };

export type RegionalPathResult = AshfoxWorldPathResult & {
  readonly status: 'found' | 'no-path' | 'unavailable';
};

export interface AshfoxWorldRenderOptions {
  readonly transparent?: boolean;
  readonly passes?: Partial<PostPassFlags>;
  readonly debugView?: PostDebugView;
  readonly cameraCut?: boolean;
  readonly historyValid?: boolean;
  readonly exposureMode?: ExposureMode;
  readonly autoExposure?: boolean | Partial<AutoExposureConfig>;
  readonly taa?: boolean;
  readonly dtSeconds?: number;
  readonly invalidHistory?: boolean;
  readonly windTime?: number;
  readonly waveTime?: number;
}

/** Load simulation cells independently of render residency. World update samples
 * moving poses and resets the shared budget. The world owns disposal. */
export interface AshfoxRegionalSpatial extends Pick<
  SpatialWorld,
  | 'revision'
  | 'epoch'
  | 'query'
  | 'mediumAt'
  | 'batch'
  | 'bind'
  | 'evict'
  | 'stats'
  | 'resident'
  | 'active'
  | 'side'
  | 'blockMeters'
> {
  /** Keep absolute [x,z] regions resident independently of this view. Release when finished. */
  pinSet(): PinSet;
  load(x: number, z: number, signal?: AbortSignal): Promise<void>;
}

export interface AshfoxRegionalWorldHandle {
  /** Independent of the published asset id. */
  readonly placementKey: string;
  /** Convert presentation metres to the local coordinates of all probes. */
  local(point: readonly [number, number, number]): [number, number, number];
  /** What holds for the whole world, from the scene file. */
  readonly world: RegionalScene;
  readonly impacts?: AshfoxImpactLights;
  readonly ground?: AshfoxRegionalWorldLoadOptions['ground'];
  /** Load logical cells before querying. Only miss certifies free space. */
  readonly spatial: AshfoxRegionalSpatial;
  setCamera(camera: ResolvedCamera): void;
  setQuality(tier: LookQualityTier): void;
  readonly id: string;
  readonly root: THREE.Group;
  readonly activeTimeStage: string;
  readonly activeWeather: string;
  readonly atmosphere?: AshfoxWorldAtmosphere;
  readonly weather?: AshfoxWorldWeatherController;
  readonly producers?: Phase2ProducerBundle;
  /** Set one authored fixture by placement and local light id, including across tile reloads. */
  setLightEnabled(placement: string, light: string, enabled: boolean): void;
  /** Seconds from the named key or the scene anchor. Negative time wraps. A jump samples only
   * the destination. Backward steps and gaps over 250 ms cancel pending and playing ambience. */
  setWorldTime(seconds: number, origin?: string): AshfoxWorldTimeStage;
  setTimeStage(stage: string, fraction?: number): AshfoxWorldTimeStage | undefined;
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
  /** Omit the renderer or pass the one used to open this world. Passing a different
   * renderer throws before the camera changes. Open a new world to use it there. */
  attachAtmosphere(renderer?: THREE.WebGLRenderer, camera?: THREE.Camera): AshfoxWorldAtmosphere;
  /** Draw one graded frame. Returns false if the output is unavailable.
   * With post enabled, opening prepares world.render, while streamAround also
   * prepares direct renderer.render, which is ready on open without post. */
  render(camera: THREE.Camera, options?: AshfoxWorldRenderOptions): boolean;
  /** Prepare this generation for a future camera and physical output size. Poll
   * stats().prepared and apply that view through update. Omit the camera to cancel. */
  prepareView(camera?: THREE.Camera, size?: readonly [number, number]): void;
  update(dt: number, camera?: THREE.Camera): void;
  /** After streamAround loads the view, await this before capture. Publish accepted
   * voxel edits and restores, then reset clocks and step to the deterministic instant.
   * Reject if the projection is unavailable. Live update and render never wait. */
  updateStill(camera: THREE.Camera, time?: number): Promise<void>;
  heightAt(wx: number, wz: number, refY?: number): number | undefined;
  sampleVerticalSpanAt(wx: number, wz: number, refY: number): AshfoxWorldVerticalSpan | undefined;
  isWalkableAt(wx: number, wz: number, refY?: number): boolean | undefined;
  dispose(): void;
  /** Loads until the view from the target stands. */
  streamAround(
    target: THREE.Camera | readonly [number, number, number],
  ): Promise<RegionalStreamStats>;
  /** Effective tier and measured layout of the last completed frame. */
  readonly effectiveQuality: RegionalScene['quality'];
  readonly postStats?: PostFrameStats;
  readonly revision: RegionalRevision;
  /** Cast a displacement in metres. A miss returns null, unavailable cells return undefined. */
  pickBlock(
    origin: BlockEdit['cell'],
    displacement: BlockEdit['cell'],
  ): BlockEdit | null | undefined;
  /** Resolve a joint at an absolute block cell to its resident placement and local cell. */
  blockPart(
    cell: BlockEdit['cell'],
    joint: string,
  ):
    | Readonly<{
        placement: bigint;
        cell: BlockEdit['cell'];
        state: number;
        part: ModelStates['parts'][number];
      }>
    | undefined;
  blockId(name: string): number | undefined;
  applyEdits(
    expected: RegionalRevision,
    changes: readonly BlockEdit[],
    occupants?: readonly VoxelOccupant[],
  ): VoxelResult;
  onRevision(listener: RevisionListener): () => void;
  save(): Uint8Array;
  restore(
    expected: RegionalRevision,
    bytes: Uint8Array,
    occupants?: readonly VoxelOccupant[],
  ): VoxelResult;
  stats(): RegionalStreamStats;
  shownTiles(): readonly RegionalTileRecord[];
  /** Told after each swap, of what happens from now on; answers how to stop. */
  onTile(listener: (event: AshfoxTileEvent) => void): () => void;
  /** Over the loaded finest ground; `unavailable` where it does not tell. */
  findPath(
    fromPt: readonly [number, number] | readonly [number, number, number],
    toPt: readonly [number, number] | readonly [number, number, number],
  ): RegionalPathResult;
}
