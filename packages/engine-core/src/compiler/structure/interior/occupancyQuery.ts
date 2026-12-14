import { isPassable } from './facingEnv';
import type { CardinalFacing } from '../../../project/structure/contract';
import { packCellKey } from '../tiles/voxelKey';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
} from './contract';
import { MAX_STEP_OVER_16, isInsideBounds, type StructuralOccupancy } from './occupancy';
import type { BodySpan } from './propBody';
import { propCellRect, propFootprintCoords, snapRotateFacing } from './propFootprint';
import {
  isCellBlockedAt,
  propSpanY,
  type ReadonlyOccupiedMap,
  type ZoneFootprint,
} from './zoneRect';

const hasFloorSupport = (supports: ReadonlyOccupiedMap, x: number, y: number, z: number): boolean =>
  supports.get(packCellKey(x, z))?.some(({ y0, y1 }) => y >= y0 && y <= y1) ?? false;

/** Physical access outside the structural or furniture reservation policy. */
export const isGridAccessCell = (
  structure: Pick<
    StructuralOccupancy,
    'bounds' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
  >,
  x: number,
  z: number,
  y: number,
): boolean => {
  const { bounds, gridSolids, unsupportedFloor, floorSupports } = structure;
  if (!isInsideBounds(bounds, x, z)) return false;
  return (
    (y === bounds.floorY
      ? !unsupportedFloor.has(packCellKey(x, z))
      : hasFloorSupport(floorSupports, x, y, z)) &&
    !isCellBlockedAt(gridSolids, packCellKey(x, z), {
      y0: y,
      y1: y + MIN_VANILLA_HEADROOM_BLOCKS,
    })
  );
};

export const isMounted = ({ mount_on }: InteriorPropSpec): boolean =>
  mount_on === 'wall' || mount_on === 'ceiling';

export const propClearanceSpan = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
): BodySpan => (isMounted(spec) ? structure.propBodySpan(spec) : propSpanY(spec));

export const mountIsBelowStepHeight = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  span: BodySpan,
): boolean =>
  isMounted(spec) &&
  span.y1 <= structure.bounds.floorY + MAX_STEP_OVER_16 / SUBVOXEL_UNITS_PER_BLOCK;

/** Doorway reservations block prop footprints above the step-over allowance. */
export const overlapsDoorway = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  coords: readonly (readonly [number, number])[],
  span: BodySpan = propClearanceSpan(structure, spec),
): boolean =>
  structure.doorClear.size > 0 &&
  !mountIsBelowStepHeight(structure, spec, span) &&
  coords.some(([x, z]) => isCellBlockedAt(structure.doorClear, packCellKey(x, z), span));

/** Floor-level mounting bodies occupy the same vertical space as floor furniture. */
export const isLowMount = (structure: StructuralOccupancy, spec: InteriorPropSpec): boolean => {
  if (!isMounted(spec)) return false;
  const body = structure.propBodySpan(spec);
  const floorY = structure.bounds.floorY;
  return body.y0 < floorY + 0.8 && body.y1 > floorY + MAX_STEP_OVER_16 / SUBVOXEL_UNITS_PER_BLOCK;
};

const wallSupportCell = (
  structure: StructuralOccupancy,
  x: number,
  z: number,
  facing: CardinalFacing,
  body: BodySpan,
): boolean => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  const axis = facing === 'east' || facing === 'west' ? 0 : 2;
  const positive = facing === 'east' || facing === 'south';
  for (let y = Math.floor(Math.max(body.y0, structure.bounds.floorY)); y < body.y1; y += 1) {
    const backed = structure
      .solidAt(x, y, z)
      .some(
        (box) =>
          (positive ? box.to[axis] === u : box.from[axis] === 0) &&
          y + box.from[1] / u < body.y1 &&
          body.y0 < y + box.to[1] / u,
      );
    if (backed) return true;
  }
  return false;
};

const wallBackedAt = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  body: BodySpan,
  rect: ZoneFootprint,
): boolean => {
  const facing = snapRotateFacing(spec.facing, spec.rotation_deg ?? 0).facing;
  const alongX = facing === 'north' || facing === 'south';
  const [lo, hi] = alongX ? [rect.x0, rect.x1] : [rect.z0, rect.z1];
  const fixed =
    facing === 'north'
      ? rect.z1 + 1
      : facing === 'south'
        ? rect.z0 - 1
        : facing === 'west'
          ? rect.x1 + 1
          : rect.x0 - 1;
  for (let a = lo; a <= hi; a += 1) {
    const [bx, bz] = alongX ? [a, fixed] : [fixed, a];
    if (!wallSupportCell(structure, bx, bz, facing, body)) return false;
  }
  return true;
};

const hasPropSupport = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  cx: number,
  cz: number,
): boolean => {
  if (spec.mount_on === 'wall') return true; // Backing is checked once for the complete footprint.
  if (spec.mount_on === 'ceiling') {
    const body = structure.propBodySpan(spec);
    // A fixture's drop specifies its attachment point and
    // is independent of the measured body.
    const attachmentY = spec.drop_b !== undefined ? spec.at[1] + spec.drop_b : body.y1;
    if (Math.abs(attachmentY - structure.bounds.ceilY) > 1e-8) return false;
    return (
      structure.solidAt(cx, structure.bounds.ceilY, cz).some((box) => box.from[1] === 0) ||
      structure.ceilingSupports.has(packCellKey(cx, cz))
    );
  }
  return hasFloorSupport(structure.floorSupports, cx, spec.at[1], cz);
};

interface ResolvedFootprint {
  readonly rect: ZoneFootprint;
  readonly coords: readonly (readonly [number, number])[];
}

/** The physical footprint test shared by authored validation, candidate placement and facing. */
export const propGridConflict = (
  structure: StructuralOccupancy,
  spec: InteriorPropSpec,
  x = spec.at[0],
  z = spec.at[2],
  footprint?: ResolvedFootprint,
): readonly [number, number, number] | undefined => {
  const { bounds, gridSolids } = structure;
  const span = structure.propBodySpan(spec);
  const body =
    isMounted(spec) || isPassable(spec)
      ? {
          y0: span.y0,
          y1: spec.mount_on === 'ceiling' ? Math.min(span.y1, bounds.ceilY) : span.y1,
        }
      : {
          y0: span.y0,
          y1: Math.max(span.y1, span.y0 + MIN_VANILLA_HEADROOM_BLOCKS),
        };
  const rect = footprint?.rect ?? propCellRect(spec, spec.facing, x, z);
  if (
    (spec.against === 'wall' || spec.mount_on === 'wall') &&
    !wallBackedAt(structure, spec, body, rect)
  )
    return [x, spec.at[1], z];
  const coords = footprint?.coords ?? propFootprintCoords(spec, x, z, undefined, rect);
  for (const [cx, cz] of coords) {
    if (
      !isInsideBounds(bounds, cx, cz) ||
      !hasPropSupport(structure, spec, cx, cz) ||
      isCellBlockedAt(gridSolids, packCellKey(cx, cz), body)
    )
      return [cx, spec.at[1], cz];
  }
  return undefined;
};
