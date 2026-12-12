import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import type { createFacingScorer } from './facingSolver';
import type { StructuralOccupancy } from './occupancy';
import { isLowMount, isMounted, propClearanceSpan } from './occupancyQuery';
import type { BodySpan } from './propBody';
import type { CirculationSpine } from './circulation';
import {
  FRONT_ACCESS_KINDS,
  effectivePropFacing,
  frontCellsOfRect,
  propCellRect,
} from './facingEnv';
import { packCellKey } from '../tiles/voxelKey';
import { propFootprintCoords } from './propFootprint';
import { addOccupied, resolveZoneRect, type OccupiedMap, type ZoneFootprint } from './zoneRect';

interface FrontSpan {
  readonly y0: number;
  readonly y1: number;
  readonly owner?: string;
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
  readonly facing: ReturnType<typeof createFacingScorer>;
  readonly spine: CirculationSpine;
}

export type ReservationUndo = (() => void)[];

export const isFrontBlockedAt = (
  map: FrontMap,
  k: number,
  span: { readonly y0: number; readonly y1: number },
  owner?: string,
): boolean =>
  (map.get(k) ?? []).some(
    (s) => !(s.y1 <= span.y0 || s.y0 >= span.y1) && (!owner || s.owner !== owner),
  );

// Remember only the writes made by this pose so a rejected group branch can be unwound.
const rememberReservation = <T>(
  map: Map<number, T[]>,
  cell: number,
  undo: ReservationUndo | undefined,
): void => {
  if (!undo) return;
  const spans = map.get(cell);
  undo.push(spans ? () => void spans.pop() : () => void map.delete(cell));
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
  if (spec.kind === 'rug') return undefined;
  const { structure } = search;
  const cells = cellKeys(propFootprintCoords(spec, spec.at[0], spec.at[2], bounds));
  const body = structure.propBodySpan(spec);
  if (isMounted(spec) && !isLowMount(structure, spec)) return { cells, body };

  const clearance = propClearanceSpan(structure, spec);
  if (!FRONT_ACCESS_KINDS.has(spec.kind)) return { cells, body, clearance };
  const front = {
    cells: cellKeys(frontCellsOfRect(propCellRect(spec), effectivePropFacing(spec))),
    span: { ...clearance, owner: spec.group_id },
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
    rememberReservation(occupied.bodies, cell, undo);
    addOccupied(occupied.bodies, cell, body.y0, body.y1);
    if (!clearance) continue;
    rememberReservation(occupied.clearance, cell, undo);
    addOccupied(occupied.clearance, cell, clearance.y0, clearance.y1);
  }
  if (!front) return;
  for (const cell of front.cells) {
    rememberReservation(reservedFront, cell, undo);
    const list = reservedFront.get(cell) ?? [];
    list.push(front.span);
    reservedFront.set(cell, list);
  }
};
