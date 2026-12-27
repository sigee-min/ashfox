import type { RegionalRevision } from '../regionalIndex';
import type { SpatialPoint } from '../spatial';

export interface BlockEdit {
  readonly cell: readonly [number, number, number];
  readonly action: 'break' | 'place';
  readonly material: string;
}
export interface VoxelOccupant {
  readonly min: SpatialPoint;
  readonly max: SpatialPoint;
}
export type VoxelResult =
  | { readonly revision: RegionalRevision }
  | {
      readonly failure:
        'invalid' | 'stale' | 'unavailable' | 'capacity' | 'obstructed' | 'application' | 'busy';
    };
