import type { SpatialPoint } from '../spatial';
/** Closed world-space bounds of both old and new solids or changed tile residency. */
export interface NavigationChange {
  readonly min: SpatialPoint;
  readonly max: SpatialPoint;
}
