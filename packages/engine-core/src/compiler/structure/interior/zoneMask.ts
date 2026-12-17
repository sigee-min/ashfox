import { OPPOSITE, OUTWARD } from '../spatial';
import { SUBVOXEL_UNITS_PER_BLOCK } from '../contract';
import {
  type CellSpan,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
  rectToFootprint,
  resolveMezzanineRect,
  resolvePlatformRect,
  type ZoneFootprint,
} from './shellTypes';
import { alcoveForms } from '../../../../../library/sdk/language/interior';
import { MAX_STRUCTURE_DIM, type IntVec3 } from '../../../project/structure/contract';
import type { InteriorVolumeAst } from '../../../project/structure/interiorDef';
import {
  type AlcoveKind,
  type AlcoveVolumeSpec,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
  type PartitionVolumeSpec,
} from '../contract';
import { packCellKey } from '../tiles';

export const resolveZoneRect = (room: InteriorRoomInput, zoneId?: string): ZoneFootprint => {
  if (zoneId) {
    const vol: InteriorVolumeSpec | undefined = room.volumes.find((v) => v.id === zoneId);
    if (vol?.kind === 'platform' || vol?.kind === 'sunken') {
      return rectToFootprint(resolvePlatformRect(room, vol));
    }
    if (vol?.kind === 'mezzanine') {
      return rectToFootprint(resolveMezzanineRect(room, vol));
    }
  }
  return {
    x0: room.bounds_from[0] + 1,
    x1: room.bounds_to[0] - 1,
    z0: room.bounds_from[2] + 1,
    z1: room.bounds_to[2] - 1,
  };
};

/** Clamps a partition span to the room interior XZ footprint, returning null if empty or out-of-room. */
export const resolvePartitionSpan = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  spec: Pick<PartitionVolumeSpec, 'axis' | 'at_pos' | 'span_from' | 'span_to'>,
): readonly [number, number] | null => {
  const ax = spec.axis === 'x';
  const minU = (ax ? room.bounds_from[0] : room.bounds_from[2]) + 1;
  const maxU = (ax ? room.bounds_to[0] : room.bounds_to[2]) - 1;
  const minF = (ax ? room.bounds_from[2] : room.bounds_from[0]) + 1;
  const maxF = (ax ? room.bounds_to[2] : room.bounds_to[0]) - 1;
  if (spec.at_pos < minF || spec.at_pos > maxF) return null;
  const lo = Math.max(minU, spec.span_from);
  const hi = Math.min(maxU, spec.span_to);
  if (lo > hi || hi - lo + 1 > MAX_STRUCTURE_DIM) return null;
  return [lo, hi];
};

/** Resolves authored partition coordinates and the actual doorway interval in local room space. */
export const resolveLocalPartition = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  ast: Extract<InteriorVolumeAst, { kind: 'partition' }>,
): PartitionVolumeSpec => {
  const [u, f] = ast.axis === 'x' ? ([0, 2] as const) : ([2, 0] as const);
  const resolved = {
    ...ast,
    style: ast.style,
    at_pos: ast.at_pos > 0 ? ast.at_pos : Math.floor((room.bounds_from[f] + room.bounds_to[f]) / 2),
    span_from: ast.span_from ?? room.bounds_from[u] + 1,
    span_to: ast.span_to ?? room.bounds_to[u] - 1,
  };
  const span = resolvePartitionSpan(room, resolved);
  const doorAt = ast.doorway_at ?? Math.floor((resolved.span_from + resolved.span_to) / 2);
  // The minimum authored opening is two cells, but clipping may leave just one.
  const authoredWidth = ast.doorway_width === 0 ? 0 : Math.max(2, ast.doorway_width ?? 2);
  const start = Math.max(span?.[0] ?? resolved.span_from, doorAt);
  const width = span ? Math.max(0, Math.min(span[1] + 1, doorAt + authoredWidth) - start) : 0;
  return {
    ...resolved,
    doorway_at: width > 0 ? start : resolved.span_from,
    doorway_width: width,
  };
};

/** Resolves clamped mezzanine deck vertical offset in blocks above the interior floor. */
export const resolveMezzanineYOffset = (
  room: Pick<InteriorRoomInput, 'bounds_from' | 'bounds_to'>,
  requestedYOffsetB?: number,
): number => {
  const [iy0, iy1] = [room.bounds_from[1] + 1, room.bounds_to[1] - 1];
  const fallback = Math.max(3, Math.floor((iy1 - iy0 + 1) * 0.5));
  return Math.max(2, Math.min(iy1 - iy0 - 1, requestedYOffsetB ?? fallback));
};

export const openingInwardCell = (op: InteriorOpeningSpan): IntVec3 => {
  const cx = Math.floor((op.from[0] + op.to[0]) / 2);
  const cz = Math.floor((op.from[2] + op.to[2]) / 2);
  if (op.wall === 'north') return [cx, op.from[1], cz + 1];
  if (op.wall === 'south') return [cx, op.from[1], cz - 1];
  if (op.wall === 'west') return [cx + 1, op.from[1], cz];
  return [cx - 1, op.from[1], cz];
};

export const addOccupied = (map: OccupiedMap, k: number, y0: number, y1: number): void => {
  const list = map.get(k);
  if (list) list.push({ y0, y1 });
  else map.set(k, [{ y0, y1 }]);
};

export const isCellBlockedAt = (map: ReadonlyOccupiedMap, k: number, span: CellSpan): boolean =>
  map.get(k)?.some((s) => s.y0 < span.y1 - 1e-3 && span.y0 < s.y1 - 1e-3) ?? false;

export const propHeight = (profile: InteriorPropSpec['profile']) =>
  profile ? profile.bounds.max[1] - profile.bounds.min[1] : 1.5;

export const propSpanY = (spec: InteriorPropSpec): CellSpan => ({
  y0: spec.at[1],
  y1: spec.at[1] + propHeight(spec.profile),
});

/** XZ step from a wall toward the room interior. */

const addOpeningClearSpan = (zones: OccupiedMap, op: InteriorOpeningSpan): void => {
  const [dx, dz] = OUTWARD[OPPOSITE[op.wall]];
  const [y0, y1] = [op.from[1], op.to[1] + 1];
  for (let z = op.from[2]; z <= op.to[2]; z += 1) {
    for (let x = op.from[0]; x <= op.to[0]; x += 1) {
      addOccupied(zones, packCellKey(x + dx, z + dz), y0, y1);
      addOccupied(zones, packCellKey(x + dx * 2, z + dz * 2), y0, y1);
    }
  }
};

export const collectDoorClearZones = (openings: readonly InteriorOpeningSpan[]): OccupiedMap => {
  const zones: OccupiedMap = new Map();
  for (const op of openings) {
    if (op.kind !== 'window' && op.kind !== 'bay_window') addOpeningClearSpan(zones, op);
  }
  return zones;
};

export const collectWindowZones = (openings: readonly InteriorOpeningSpan[]): OccupiedMap => {
  const zones: OccupiedMap = new Map();
  for (const o of openings) {
    if (o.kind !== 'window' && o.kind !== 'bay_window') continue;
    const [x, , z] = openingInwardCell(o);
    addOccupied(zones, packCellKey(x, z), o.from[1], o.to[1] + 1);
  }
  return zones;
};

type ProjectedAlcoveForm = 'firebox' | 'altar' | 'niche';

export interface ProjectedAlcoveSpan {
  readonly form: ProjectedAlcoveForm;
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
  readonly uMin: number;
  readonly uMax: number;
  readonly projDepth: number;
}

const PROJECTED_ALCOVE_MIN_SPAN: Readonly<Record<ProjectedAlcoveForm, readonly [number, number]>> =
  { firebox: [14, 16], altar: [12, 27], niche: [4, 6] };

const projectedAlcoveForm = (kind: AlcoveKind): ProjectedAlcoveForm =>
  kind === alcoveForms.firebox
    ? 'firebox'
    : kind === 'altar' || kind === alcoveForms.votive
      ? 'altar'
      : 'niche';

export const resolveProjectedAlcoveSpan = (
  room: InteriorRoomInput,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
): ProjectedAlcoveSpan | null => {
  const form = projectedAlcoveForm(spec.alcove_kind);
  const effY0 =
    form === 'niche' && (spec.y_offset_16 ?? 0) === 0 && y1 - y0 >= 2 * SUBVOXEL_UNITS_PER_BLOCK
      ? y0 + 12
      : y0;
  const [minU, minY] = PROJECTED_ALCOVE_MIN_SPAN[form];
  if (u1 - u0 < minU || y1 - effY0 < minY) return null;
  const projDepth =
    form === 'firebox'
      ? Math.min(10, Math.max(6, spec.depth_16 ?? 8))
      : form === 'altar'
        ? Math.min(10, Math.max(7, spec.depth_16 ?? 8))
        : Math.min(8, Math.max(6, spec.depth_16 ?? 6));
  const uMin = ((ax ? room.bounds_from[0] : room.bounds_from[2]) + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  const uMax = (ax ? room.bounds_to[0] : room.bounds_to[2]) * SUBVOXEL_UNITS_PER_BLOCK;
  return { form, u0, u1, y0: effY0, y1, uMin, uMax, projDepth };
};

export const alcoveFixture = (kind: AlcoveKind) =>
  projectedAlcoveForm(kind) === 'altar' || kind === 'display' || kind === 'tokonoma'
    ? 'recess'
    : 'inset';
