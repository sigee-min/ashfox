/**
 * What a host of a regional world sees of it.
 *
 * Owner: three/core. Types only, so that the runtime's own types can name them.
 */
import type {
  BlockCommand,
  BlockProduct,
  BlockAuthority,
  BlockResult,
} from '../../spec/gameplay/edits';
import type { NavigationChange } from '../../spec/gameplay/navigation';
import type { AshfoxImpactLights } from './impactLights';
import type * as THREE from 'three';
import type { SpatialBudget, SpatialWorld } from './spatial/world';

import type { LookQualityTier } from '../../spec/look';
import type {
  RegionalDirty,
  RegionalEdits,
  RegionalRevision,
  RegionalScene,
  RegionalTileRecord,
} from '../../spec/regionalIndex';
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
  readonly spatialBudget?: SpatialBudget;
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
export type AshfoxTileEvent =
  | { readonly type: 'shown' | 'left'; readonly tile: RegionalTileRecord }
  | { readonly type: 'failed'; readonly tile: RegionalTileRecord; readonly reason: string };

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
  | 'query'
  | 'batch'
  | 'bind'
  | 'evict'
  | 'stats'
  | 'resident'
  | 'active'
  | 'side'
  | 'blockMeters'
> {
  load(x: number, z: number, signal?: AbortSignal): Promise<void>;
}

export interface StructurePose {
  readonly placement: string;
  readonly generation: number;
  readonly expectedRevision: number;
  readonly leaf: string;
  /** Degrees for hinges, grid sixteenths for slides. */
  readonly value: number;
}

export interface AshfoxRegionalWorldHandle {
  /** Returns the next placement revision, or undefined for a stale or unavailable placement. */
  poseLeaf(pose: StructurePose): number | undefined;
  leafRevision(placement: string): number | undefined;
  /** What holds for the whole world, from the scene file. */
  readonly world: RegionalScene;
  readonly impacts?: AshfoxImpactLights;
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
  attachAtmosphere(renderer?: THREE.WebGLRenderer, camera?: THREE.Camera): AshfoxWorldAtmosphere;
  /** Draw one graded frame. Returns false if the output is unavailable.
   * With post enabled, opening prepares world.render, while streamAround also
   * prepares direct renderer.render, which is ready on open without post. */
  render(camera: THREE.Camera, options?: AshfoxWorldRenderOptions): boolean;
  /** Prepare this generation for a future camera and physical output size. Poll
   * stats().prepared and apply that view through update. Omit the camera to cancel. */
  prepareView(camera?: THREE.Camera, size?: readonly [number, number]): void;
  update(dt: number, camera?: THREE.Camera): void;
  /** Reset world clocks and step to a deterministic still instant for capture. */
  updateStill(camera: THREE.Camera, time?: number): void;
  heightAt(wx: number, wz: number, refY?: number): number | undefined;
  sampleVerticalSpanAt(wx: number, wz: number, refY: number): AshfoxWorldVerticalSpan | undefined;
  isWalkableAt(wx: number, wz: number, refY?: number): boolean | undefined;
  dispose(): void;
  /** Loads until the view from the target stands. */
  streamAround(
    target: THREE.Camera | readonly [number, number, number],
  ): Promise<RegionalStreamStats>;
  /** Effective tier and measured layout of the last completed frame. */
  readonly postStats?: PostFrameStats;
  /** The visible revision. Supply the next ticket and all dependency packs to prepareEdit. */
  readonly revision: RegionalRevision;
  /** Resolve to a one-shot frame boundary commit. A stale or evicted dependency rejects the swap. */
  prepareBlocks(
    command: BlockCommand,
    product: BlockProduct,
    authority: BlockAuthority,
    navigation: {
      advance(world: SpatialWorld, budget: number, changes: readonly NavigationChange[]): void;
    },
    signal?: AbortSignal,
  ): Promise<() => BlockResult>;
  prepareEdit(
    ...change: Parameters<RegionalEdits['prepare']>
  ): Promise<() => readonly RegionalDirty[]>;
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
