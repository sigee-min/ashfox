/**
 * What a host of a regional world sees of it.
 *
 * Owner: three/core. Types only, so that the runtime's own types can name them.
 */
import type * as THREE from 'three';

import type { LookQualityTier } from '../../spec/look';
import type { RegionalScene, RegionalTileRecord } from '../../spec/regionalIndex';
import type { RegionalStreamStats } from './regionalStream';
import type {
  AshfoxWorldHandle,
  AshfoxWorldLoadOptions,
  AshfoxWorldPathResult,
} from './worldTypes';

/** A host's own choices for a world. */
export interface AshfoxRegionalWorldLoadOptions {
  readonly parent?: THREE.Object3D;
  /** Picks the compressed format of the textures and takes their upload. */
  readonly renderer?: THREE.WebGLRenderer;
  /** Where the Basis transcoder stands when it is not beside the SDK module. */
  readonly transcoder?: AshfoxWorldLoadOptions['transcoder'];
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

export interface AshfoxRegionalWorldHandle extends Omit<
  AshfoxWorldHandle,
  | 'manifest'
  | 'horizon'
  | 'canopy'
  | 'loadChunk'
  | 'unloadChunk'
  | 'streamAround'
  | 'getLoadedChunks'
  | 'findPath'
  | 'zonesAt'
  | 'rollEncounter'
> {
  /** What holds for the whole world, from the scene file. */
  readonly world: RegionalScene;
  /** Loads until the view from the target stands. */
  streamAround(
    target: THREE.Camera | readonly [number, number, number],
  ): Promise<RegionalStreamStats>;
  stats(): RegionalStreamStats;
  shownTiles(): readonly RegionalTileRecord[];
  /** Told after each swap, of what happens from now on; answers how to stop. */
  onTile(listener: (event: AshfoxTileEvent) => void): () => void;
  /** Over the loaded finest ground; `unavailable` where it does not tell. */
  findPath(
    from: Parameters<AshfoxWorldHandle['findPath']>[0],
    to: Parameters<AshfoxWorldHandle['findPath']>[1],
  ): RegionalPathResult;
}
