import type { RegionalRevision } from '../regionalIndex';
import type { SpatialHit, SpatialPoint, SpatialQuery } from '../spatial';
import type { CombatSphere } from './combat';
import type { BlockResult } from './edits';
import type { EntityFrame } from './entities';

/** Borrow one fixed step. Coordinates are absolute metres. Use the query feature,
 * socket, route, region or command ID unchanged. One sample per feature or edge. */
export type GameplaySample = { readonly id: string } & (
  | { layer: 'solids'; frame: EntityFrame; min: SpatialPoint; max: SpatialPoint }
  | { layer: 'contacts'; hit: Pick<SpatialHit, 'point' | 'normal'> }
  | { layer: 'sweeps'; query: SpatialQuery }
  | { layer: 'sockets'; frame: EntityFrame }
  | { layer: 'seats' | 'entries'; frame: EntityFrame; capacity: SpatialPoint }
  | { layer: 'attacks' | 'hurt'; sphere: CombatSphere }
  | { layer: 'links' | 'solids'; from: SpatialPoint; to: SpatialPoint }
  | { layer: 'steering'; from: SpatialPoint; velocity: SpatialPoint }
  | {
      layer: 'dirty';
      receipt: Extract<BlockResult, { command: unknown }>;
      index: number;
      blockMeters: number;
    }
);
export interface GameplayInspection {
  readonly layers: ReadonlySet<GameplaySample['layer']>;
  readonly selection?: ReadonlySet<string>;
  readonly revision: RegionalRevision;
  readonly observer: SpatialPoint;
  readonly origin: SpatialPoint;
  readonly distance: number;
  readonly visits: number;
  readonly segments: number;
}
