import type { SpatialPoint } from '../spatial';
import type { RegionalLeaf } from '../regionalIndex';
/** Signed world axis and pivot from the placement rest frame. For a slide,
 * axis includes the length of one grid sixteenth in metres. */
export interface InteractionLeaf extends InteractionTravel {
  readonly placement: string;
  readonly id: string;
  readonly pivot: SpatialPoint;
  readonly axis: SpatialPoint;
  readonly motion: RegionalLeaf['motion'];
}

/** Endpoints and fixed-step response chosen by the game. */
export interface InteractionTravel {
  readonly initial: number;
  readonly closed: number;
  readonly open: number;
  readonly step: number;
  readonly obstruction: 'stop' | 'reverse';
}

/** Capsule centre chord and vector from centre to one cap. */
export interface InteractionBody {
  readonly from: SpatialPoint;
  readonly to: SpatialPoint;
  readonly axis: SpatialPoint;
  readonly radius: number;
}
