/**
 * Shared integer-grid types and geometry helpers for exterior port access (#3718).
 * Positions use signed integer blocks (X, Z) and half-block ticks (Y), with no floats.
 */

export type QuarterTurn = 0 | 1 | 2 | 3;

export interface CardinalDir {
  readonly dx: -1 | 0 | 1;
  readonly dz: -1 | 0 | 1;
}

export interface WalkCell {
  readonly x: number;
  readonly z: number;
  readonly y: number;
}

export interface CellBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

/** Half-open Y ticks [minY, maxY) over inclusive block bounds. */
export interface VoxelBox extends CellBounds {
  readonly minY: number;
  readonly maxY: number;
}

/** Terrain/water column sample (source: #3716). */
export interface AccessTerrainCell {
  readonly groundY: number;
  readonly waterY: number | null;
}

/** Terrain reader and inclusive bounds (source: #3716). */
export interface AccessTerrain {
  readonly bounds: CellBounds;
  sample(x: number, z: number): AccessTerrainCell | null;
}

/** Public walk target cell across tile lines (source: #3717). */
export interface PublicWalkCell extends WalkCell {
  readonly targetId: string;
}

/** Solid or overhead blocking volume (source: #3715 / #3719). */
export interface AccessVolume {
  readonly id: string;
  readonly bounds: VoxelBox;
}

/** Placement transform for an asset instance (source: #3715 / #3719). */
export interface PlacementTransform {
  readonly origin: WalkCell;
  readonly rotation: QuarterTurn;
}

/** Exterior door port definition in asset-local coordinates (source: #3715). */
export interface ExteriorPortSpec {
  readonly portId: string;
  readonly sourceId: string;
  readonly localThreshold: WalkCell;
  readonly localOutward: CardinalDir;
  readonly width: number;
  readonly headroomTicks: number;
  readonly swingDepth: number;
  readonly stoopDepth: number;
}

/** Transformed exterior port ready for access solving. */
export interface TransformedPort {
  readonly portId: string;
  readonly sourceId: string;
  readonly threshold: WalkCell;
  readonly outward: CardinalDir;
  readonly right: CardinalDir;
  readonly width: number;
  readonly headroomTicks: number;
  readonly swingDepth: number;
  readonly stoopDepth: number;
}

export interface AccessRequest {
  readonly placement: PlacementTransform;
  readonly port: ExteriorPortSpec;
}

/** Search limits: supply maxSearchRadius (blocks) or maxSearchMeters + blockMeters. */
export interface AccessOptions {
  readonly seed: number;
  /** Cells across every walk of the batch beyond its doorway. */
  readonly walkWidth: number;
  readonly maxSearchRadius?: number;
  readonly maxSearchMeters?: number;
  readonly blockMeters?: number;
  /** Half blocks a walk may stand above or below its ground. */
  readonly maxSupportTicks: number;
  readonly maxExpansions?: number;
}

export type WalkSurfaceKind = 'block' | 'slab' | 'stair';
export type WalkStepRole = 'threshold' | 'stoop' | 'path' | 'target';

export interface WalkSurface extends WalkCell {
  readonly kind: WalkSurfaceKind;
  readonly facing: CardinalDir | null;
  readonly supportFromY: number;
  readonly supportToY: number;
  readonly headroomTicks: number;
}

export interface WalkStep extends WalkSurface {
  readonly role: WalkStepRole;
}

export interface AccessReservation extends WalkSurface {
  readonly portIds: readonly string[];
}

export interface AccessCost {
  readonly distance: number;
  readonly risers: number;
  readonly bends: number;
}

export type AccessFailureReason =
  | 'street-blocked'
  | 'swing-blocked'
  | 'headroom-blocked'
  | 'water-blocked'
  | 'cliff-blocked'
  | 'bounds-blocked'
  | 'reservation-conflict'
  | 'no-public-target'
  | 'unreachable'
  | 'budget-exhausted';

export interface AccessBlocker extends WalkCell {
  readonly reason: AccessFailureReason;
  readonly sourceId?: string;
}

export interface AccessSuccess {
  readonly ok: true;
  readonly portId: string;
  readonly sourceId: string;
  readonly entryId: string;
  readonly targetId: string;
  readonly threshold: WalkCell;
  readonly outward: CardinalDir;
  readonly stoop: readonly WalkCell[];
  readonly swingVolume: VoxelBox | null;
  readonly walk: readonly WalkStep[];
  readonly clearance: readonly VoxelBox[];
  readonly cost: AccessCost;
}

export interface AccessFailure {
  readonly ok: false;
  readonly portId: string;
  readonly sourceId: string;
  readonly threshold: WalkCell;
  readonly outward: CardinalDir;
  readonly reason: AccessFailureReason;
  readonly blockers: readonly AccessBlocker[];
}

export type AccessResult = AccessSuccess | AccessFailure;

export interface ReservationEntry {
  readonly x: number;
  readonly z: number;
  readonly y: number;
  readonly supportFromY: number;
  readonly headroomTicks: number;
  readonly level: boolean;
  readonly portIds: readonly string[];
}

/** The cells that walks have taken, by `walkKey`. Entries never change, so a copy is cheap. */
export type HeldWalks = ReadonlyMap<number, ReservationEntry>;

export interface AccessBatchResult {
  readonly results: readonly AccessResult[];
  /** The walks held before this batch and the ones it laid, to hand to the next. */
  readonly held: HeldWalks;
  readonly reservedWalk: readonly AccessReservation[];
  readonly reservedClearance: readonly VoxelBox[];
}

/** Cardinal order: X before Z, matching deterministic major-axis tie order. */
export const CARDINAL_DIRS: readonly CardinalDir[] = Object.freeze([
  Object.freeze({ dx: 1, dz: 0 }),
  Object.freeze({ dx: -1, dz: 0 }),
  Object.freeze({ dx: 0, dz: 1 }),
  Object.freeze({ dx: 0, dz: -1 }),
]);

export const assertInt = (value: number, label: string): number => {
  if (!Number.isSafeInteger(value)) throw new Error(`Expected integer ${label}: ${String(value)}`);
  return value;
};

const assertMin = (value: number, min: number, label: string): number => {
  assertInt(value, label);
  if (value < min) throw new Error(`Expected ${label} >= ${min}, got ${value}`);
  return value;
};

const assertPosFinite = (value: number | undefined, label: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Expected positive finite ${label}: ${String(value)}`);
  }
  return value;
};

export const resolveSearchRadius = (options: AccessOptions): number => {
  const hasBlocks = options.maxSearchRadius !== undefined;
  const hasMeters = options.maxSearchMeters !== undefined;
  if (hasBlocks && hasMeters)
    throw new Error('Specify maxSearchRadius or maxSearchMeters, not both');
  if (hasBlocks) return assertMin(options.maxSearchRadius as number, 1, 'maxSearchRadius');
  if (!hasMeters) throw new Error('Provide maxSearchRadius or maxSearchMeters + blockMeters');
  const meters = assertPosFinite(options.maxSearchMeters, 'maxSearchMeters');
  const blockMeters = assertPosFinite(options.blockMeters, 'blockMeters');
  return assertMin(Math.floor(meters / blockMeters), 1, 'maxSearchMeters/blockMeters');
};

export const toCardinal = (dx: number, dz: number): CardinalDir => ({
  dx: dx === 1 ? 1 : dx === -1 ? -1 : 0,
  dz: dz === 1 ? 1 : dz === -1 ? -1 : 0,
});

export const dirIndexOf = (d: CardinalDir): number =>
  d.dx === 1 ? 0 : d.dx === -1 ? 1 : d.dz === 1 ? 2 : 3;

export const isOddTick = (y: number): boolean => (y & 1) !== 0;

const rotateOffset = (x: number, z: number, r: QuarterTurn): { x: number; z: number } =>
  r === 0 ? { x, z } : r === 1 ? { x: z, z: -x } : r === 2 ? { x: -x, z: -z } : { x: -z, z: x };

export const transformExteriorPort = (
  p: PlacementTransform,
  port: ExteriorPortSpec,
): TransformedPort => {
  assertInt(p.origin.x, 'origin.x');
  assertInt(p.origin.z, 'origin.z');
  assertInt(p.origin.y, 'origin.y');
  assertInt(port.localThreshold.x, 'localThreshold.x');
  assertInt(port.localThreshold.z, 'localThreshold.z');
  assertInt(port.localThreshold.y, 'localThreshold.y');
  assertMin(port.width, 1, 'width');
  assertMin(port.headroomTicks, 1, 'headroomTicks');
  assertMin(port.swingDepth, 0, 'swingDepth');
  assertMin(port.stoopDepth, 1, 'stoopDepth');
  const d = port.localOutward;
  if (Math.abs(assertInt(d.dx, 'outward.dx')) + Math.abs(assertInt(d.dz, 'outward.dz')) !== 1) {
    throw new Error(`Expected cardinal outward, got (${d.dx}, ${d.dz})`);
  }
  const off = rotateOffset(port.localThreshold.x, port.localThreshold.z, p.rotation);
  const rotOut = rotateOffset(d.dx, d.dz, p.rotation);
  const outward = toCardinal(rotOut.x, rotOut.z);
  return {
    portId: port.portId,
    sourceId: port.sourceId,
    threshold: {
      x: p.origin.x + off.x,
      z: p.origin.z + off.z,
      y: p.origin.y + port.localThreshold.y,
    },
    outward,
    right: toCardinal(-outward.dz, outward.dx),
    width: port.width,
    headroomTicks: port.headroomTicks,
    swingDepth: port.swingDepth,
    stoopDepth: Math.max(1, port.stoopDepth, port.swingDepth),
  };
};

export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const compareBlocker = (a: AccessBlocker, b: AccessBlocker): number =>
  a.x - b.x ||
  a.z - b.z ||
  a.y - b.y ||
  compareText(a.reason, b.reason) ||
  compareText(a.sourceId ?? '', b.sourceId ?? '');

export const makeAccessId = (seed: number, sourceId: string, portId: string, c: WalkCell): string =>
  `access:${seed}:${sourceId}:${portId}:${c.x},${c.z},${c.y}`;
