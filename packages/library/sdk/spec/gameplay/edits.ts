import type { RegionalRevision } from '../regionalIndex';
import type { SpatialPoint } from '../spatial';

import type { DeltaCell } from './delta';
export type BlockEdit = DeltaCell;
export interface BlockCue {
  readonly cell: readonly [number, number, number];
  readonly kind: 'sound' | 'vfx';
  readonly name: string;
}
export type RevisionListener = (revision: RegionalRevision, cues: readonly BlockCue[]) => void;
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
