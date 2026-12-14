import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import type { StructuralOccupancy } from './occupancy';
import { isLowMount, isMounted, propClearanceSpan } from './occupancyQuery';
import type { BodySpan } from './propBody';
import type { CirculationSpine } from './circulation';
import {
  FRONT_ACCESS_KINDS,
  effectivePropFacing,
  frontCellsOfRect,
  profileAccessCells,
  propCellRect,
} from './facingEnv';
import { packCellKey } from '../tiles/voxelKey';
import { propFootprintCoords } from './propFootprint';
import { resolveZoneRect, type OccupiedMap, type ZoneFootprint } from './zoneRect';

interface FrontSpan {
  readonly y0: number;
  readonly y1: number;
  readonly owner?: string;
  readonly inferred: boolean;
}
type FrontMap = Map<number, FrontSpan[]>;

/** Walking/placement clearance policy is separate from actual furniture body occupancy. */
interface PlacementReservations {
  readonly clearance: OccupiedMap;
  readonly bodies: OccupiedMap;
}

export interface PlacementSearch {
  readonly room: InteriorRoomInput;
  readonly structure: StructuralOccupancy;
  readonly occupied: PlacementReservations;
  readonly reservedFront: FrontMap;
  readonly spine: CirculationSpine;
}

export type ReservationUndo = (() => void)[];

export const isFrontBlockedAt = (
  map: FrontMap,
  k: number,
  span: { readonly y0: number; readonly y1: number },
  owner: string | undefined,
  includeInferred: boolean,
): boolean =>
  (map.get(k) ?? []).some(
    (s) =>
      !(s.y1 <= span.y0 || s.y0 >= span.y1) &&
      (!owner || s.owner !== owner) &&
      (includeInferred || !s.inferred),
  );

// A pose can be withdrawn while later reservations still share its cell.
const reserveSpan = <T extends BodySpan>(
  map: Map<number, T[]>,
  cell: number,
  span: T,
  undo: ReservationUndo | undefined,
): void => {
  const spans = map.get(cell) ?? [];
  const entry = { ...span };
  spans.push(entry);
  map.set(cell, spans);
  undo?.push(() => {
    spans.splice(spans.indexOf(entry), 1);
    if (!spans.length) map.delete(cell);
  });
};

interface PropReservations {
  readonly cells: readonly number[];
  readonly body: BodySpan;
  readonly clearance?: BodySpan;
  readonly front?: {
    readonly cells: readonly number[];
    readonly span: FrontSpan;
  };
}

const cellKeys = (coords: readonly (readonly [number, number])[]): number[] =>
  coords.map(([x, z]) => packCellKey(x, z));

export const propReservations = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
  bounds: ZoneFootprint = resolveZoneRect(search.room, spec.zone_id),
): PropReservations | undefined => {
  if (
    spec.kind === 'rug' ||
    spec.profile?.collision === 'none' ||
    spec.profile?.collision === 'flat'
  )
    return undefined;
  const { structure } = search;
  const cells = cellKeys(propFootprintCoords(spec, spec.at[0], spec.at[2], bounds));
  const body = structure.propBodySpan(spec);
  if (isMounted(spec) && !isLowMount(structure, spec)) return { cells, body };

  const clearance = propClearanceSpan(structure, spec);
  if (!spec.profile?.access.length && !FRONT_ACCESS_KINDS.has(spec.kind))
    return { cells, body, clearance };
  const rect = propCellRect(spec);
  const front = {
    cells: cellKeys(
      spec.profile
        ? profileAccessCells(spec, rect, spec.facing)
        : frontCellsOfRect(rect, effectivePropFacing(spec)),
    ),
    span: { ...clearance, owner: spec.group_id, inferred: spec.facing_explicit === false },
  };
  return { cells, body, clearance, front };
};

export const reserveProp = (
  reservations: PropReservations | undefined,
  { occupied, reservedFront }: PlacementSearch,
  undo?: ReservationUndo,
): void => {
  if (!reservations) return;
  const { cells, body, clearance, front } = reservations;
  for (const cell of cells) {
    reserveSpan(occupied.bodies, cell, body, undo);
    if (clearance) reserveSpan(occupied.clearance, cell, clearance, undo);
  }
  if (!front) return;
  for (const cell of front.cells) reserveSpan(reservedFront, cell, front.span, undo);
};
