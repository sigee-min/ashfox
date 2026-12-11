import type { InteriorPropSpec, InteriorRoomInput } from './contract';
import type { StructuralOccupancy } from './occupancy';
import { isLowMount } from './occupancyQuery';
import type { CirculationSpine } from './circulation';
import {
  FRONT_ACCESS_KINDS,
  effectivePropFacing,
  frontCellsOfRect,
  propCellRect,
} from './facingEnv';
import { packCellKey } from '../tiles/voxelKey';
import { propFootprintCoords } from './propFootprint';
import { addOccupied, propSpanY, resolveZoneRect, type OccupiedMap } from './zoneRect';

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

export const markPlacedProp = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
  undo?: ReservationUndo,
): void => {
  if (spec.kind === 'rug') return;
  const { room, structure, occupied, reservedFront } = search;
  const body = structure.propBodySpan(spec);
  const mounted = spec.mount_on === 'wall' || spec.mount_on === 'ceiling';
  const clearance = mounted ? body : propSpanY(spec);
  const highMount = mounted && !isLowMount(structure, spec);
  const bounds = resolveZoneRect(room, spec.zone_id);
  for (const [cx, cz] of propFootprintCoords(spec, spec.at[0], spec.at[2], bounds)) {
    const cell = packCellKey(cx, cz);
    rememberReservation(occupied.bodies, cell, undo);
    addOccupied(occupied.bodies, cell, body.y0, body.y1);
    if (highMount) continue;
    rememberReservation(occupied.clearance, cell, undo);
    addOccupied(occupied.clearance, cell, clearance.y0, clearance.y1);
  }
  if (highMount || !FRONT_ACCESS_KINDS.has(spec.kind)) return;
  for (const [fx, fz] of frontCellsOfRect(propCellRect(spec), effectivePropFacing(spec))) {
    const cell = packCellKey(fx, fz);
    rememberReservation(reservedFront, cell, undo);
    const list = reservedFront.get(cell) ?? [];
    list.push({ ...clearance, ...(spec.group_id ? { owner: spec.group_id } : {}) });
    reservedFront.set(cell, list);
  }
};
