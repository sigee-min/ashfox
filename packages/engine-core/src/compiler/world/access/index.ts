/**
 * Exterior port access and clearance owner (#3718).
 * Guarantees that every connected port starts at its rotated threshold with a level,
 * unobstructed stoop and swing volume, joins a legal public walk cell along the minimum
 * (cut, distance, risers, bends, stable target ID, packed cell/direction) voxel path with clear
 * headroom, where the cut is the half blocks cut or filled from the ground (at most
 * maxSupportTicks in one cell, nothing on an earlier walk), reserves the union of shared walks,
 * or returns a typed infeasibility record. A column with public cells (a street or plaza) is
 * entered, by walk, stoop or doorway, only at the height of one of them.
 * The walk is walkWidth cells wide: a row of that many cells at one height in front of the door,
 * level with it, then one such row for every step; it arrives when a whole row is on a street.
 *
 * Step shape rule (#3720 and both SDKs must match), computed once on the union of all
 * walks, stoops and public cells (never per walk, never during search):
 * - threshold, stoop and public cells are level: 'block' on an even tick, 'slab' on an
 *   odd tick, facing null;
 * - every other cell on an odd tick is 'slab', facing null;
 * - every other cell on an even tick is 'stair' when exactly one of its four cardinal
 *   neighbours in the union is one tick lower (y - 1), level or not, with facing pointing
 *   away from that lower neighbour (direction of ascent); otherwise 'block', facing null.
 * Two doors may share a cell whenever their tick y is equal.
 */

export { resolveAccessBatch } from './solver';
export { shapeWalks, walkKey } from './obstacles';
export {
  CARDINAL_DIRS,
  transformExteriorPort,
  type AccessBatchResult,
  type AccessBlocker,
  type AccessCost,
  type AccessFailure,
  type AccessFailureReason,
  type AccessOptions,
  type AccessRequest,
  type AccessReservation,
  type AccessResult,
  type AccessSuccess,
  type AccessTerrain,
  type AccessTerrainCell,
  type AccessVolume,
  type CardinalDir,
  type CellBounds,
  type ExteriorPortSpec,
  type HeldWalks,
  type PlacementTransform,
  type PublicWalkCell,
  type QuarterTurn,
  type ReservationEntry,
  type TransformedPort,
  type VoxelBox,
  type WalkCell,
  type WalkStep,
  type WalkStepRole,
  type WalkSurface,
  type WalkSurfaceKind,
} from './types';
