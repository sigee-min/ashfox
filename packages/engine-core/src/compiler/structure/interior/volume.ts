import { alcoveForms } from '../../../../../library/sdk/language/interior';
import type { Vec3 } from '../../../model/identity';
import type { AssetProfile } from '../../assets/contract';
import { CLOCKWISE_FACING } from '../../../project/structure/facings';
import {
  MAX_STRUCTURE_DIM,
  type BlockRotation,
  type CardinalFacing,
  type IntVec2,
  type IntVec3,
} from '../../../project/structure/contract';
import type { InteriorVolumeAst } from '../../../project/structure/interiorDef';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveKind,
  type AlcoveVolumeSpec,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorVolumeSpec,
  type MezzanineVolumeSpec,
  type OpenTrussVolumeSpec,
  type PartitionStyle,
  type PartitionVolumeSpec,
  type PlatformVolumeSpec,
  type RailingStyle,
  type SubVoxelBoxIR,
} from '../contract';
import { InteriorContractError } from '../contract';
import {
  axialBox,
  emitFloorZonePattern,
  projectInwardSpan,
  rectToFootprint,
  resolveMezzanineRect,
  resolvePlatformRect,
  resolveShellTiles,
  resolveWallFrame,
  type BoxBounds6,
  type WallFrame,
  type ZoneFootprint,
} from './shell';
export {
  hashSeed01,
  rectToFootprint,
  resolveMezzanineRect,
  resolvePlatformRect,
  type ZoneFootprint,
} from './shell';
import { defaultBlock, packCellKey, type StructureCatalog } from '../tiles';

import {
  boxCellRange16,
  effectivePropYaw,
  northForwardInstanceYaw,
  propBoxRotation16,
  rotatedBoxBounds16,
} from '../spatial';
import { add3, scale3 } from '../../../math/vec3';
import { rotatePt as rotateCardinalPt } from '../opsCore';
export {
  boxCellRange16,
  boxYawCosSin,
  effectivePropYaw,
  isInteriorRoomAirCell,
  propBoxRotation16,
  ROOM_INSIDE,
  ROOM_NEAR,
  roomFlagsAt,
  rotateBoxCorner,
  rotatedBoxBounds16,
} from '../spatial';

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

export const DIRS_4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export const openingInwardCell = (op: InteriorOpeningSpan): IntVec3 => {
  const cx = Math.floor((op.from[0] + op.to[0]) / 2);
  const cz = Math.floor((op.from[2] + op.to[2]) / 2);
  if (op.wall === 'north') return [cx, op.from[1], cz + 1];
  if (op.wall === 'south') return [cx, op.from[1], cz - 1];
  if (op.wall === 'west') return [cx + 1, op.from[1], cz];
  return [cx - 1, op.from[1], cz];
};

import type { CellSpan, OccupiedMap, ReadonlyOccupiedMap } from './shell';
export type { CellSpan, OccupiedMap, ReadonlyOccupiedMap } from './shell';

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
export const WALL_INWARD: Readonly<Record<CardinalFacing, IntVec2>> = {
  north: [0, 1],
  south: [0, -1],
  west: [1, 0],
  east: [-1, 0],
};

const addOpeningClearSpan = (zones: OccupiedMap, op: InteriorOpeningSpan): void => {
  const [dx, dz] = WALL_INWARD[op.wall];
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

interface ProjectedAlcoveSpan {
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

const resolveProjectedAlcoveSpan = (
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
    form === 'niche' && (spec.y_offset_16 ?? 0) === 0 && y1 - y0 >= 2 * U ? y0 + 12 : y0;
  const [minU, minY] = PROJECTED_ALCOVE_MIN_SPAN[form];
  if (u1 - u0 < minU || y1 - effY0 < minY) return null;
  const projDepth =
    form === 'firebox'
      ? Math.min(10, Math.max(6, spec.depth_16 ?? 8))
      : form === 'altar'
        ? Math.min(10, Math.max(7, spec.depth_16 ?? 8))
        : Math.min(8, Math.max(6, spec.depth_16 ?? 6));
  const uMin = ((ax ? room.bounds_from[0] : room.bounds_from[2]) + 1) * U;
  const uMax = (ax ? room.bounds_to[0] : room.bounds_to[2]) * U;
  return { form, u0, u1, y0: effY0, y1, uMin, uMax, projDepth };
};

const alcoveFixture = (kind: AlcoveKind) =>
  projectedAlcoveForm(kind) === 'altar' || kind === 'display' || kind === 'tokonoma'
    ? 'recess'
    : 'inset';

export interface AlcoveCarveSpec {
  readonly pos: IntVec3;
  readonly wall: CardinalFacing;
  readonly depth_16: number;
}

interface VolCtx {
  readonly room: InteriorRoomInput;
  readonly tile: string;
  readonly metalTile?: string;
  readonly stoneTile?: string;
  readonly screenTile?: string;
  readonly glazingTile?: string;
  readonly emissiveTile?: string;
  readonly boxes: SubVoxelBoxIR[];
  readonly carveSpecs: AlcoveCarveSpec[];
  readonly doorways: IntVec3[];
  readonly sunken: IntVec3[];
}

type B6 = BoxBounds6;

const U = SUBVOXEL_UNITS_PER_BLOCK;

const alcoveBackSurface = (
  c: VolCtx,
  kind: AlcoveKind,
): readonly [string, SubVoxelBoxIR['layer']] => {
  if (kind === alcoveForms.firebox) return [c.stoneTile ?? c.tile, 'opaque'];
  if (kind === 'cryo_pod') return [c.emissiveTile ?? c.tile, 'emissive'];
  return [c.tile, 'opaque'];
};

const pushBox = (
  c: VolCtx,
  fixture: NonNullable<SubVoxelBoxIR['fixture']>,
  id: string,
  b: B6,
  tag: string,
  tile = c.tile,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  zone?: string,
): void => {
  c.boxes.push({
    id,
    from_16: [b[0], b[1], b[2]],
    to_16: [b[3], b[4], b[5]],
    fixture,
    collides: fixture !== 'door' && fixture !== 'recess',
    contactShade: ['truss', 'pillar', 'divider', 'inset', 'recess'].includes(fixture),
    lightSource: layer === 'emissive',
    tile_id: tile,
    layer,
    semantic_tag: tag,
    ...(zone ? { zone_id: zone } : {}),
  });
};

const emitRailing = (
  c: VolCtx,
  id: string,
  r: readonly [number, number, number, number],
  yBase: number,
  style: RailingStyle,
): void => {
  if (style === 'none') return;
  const railTile =
    style === 'iron' || style === 'cable'
      ? (c.metalTile ?? c.tile)
      : style === 'glass'
        ? (c.glazingTile ?? c.tile)
        : c.tile;
  const layer: SubVoxelBoxIR['layer'] = style === 'glass' ? 'translucent' : 'opaque';
  const top = yBase + 14;
  pushBox(c, 'rail', `${id}_t`, [r[0], top - 2, r[1], r[2], top, r[3]], `railing_${style}`);
  pushBox(
    c,
    'rail',
    `${id}_f`,
    [r[0], yBase + 2, r[1], r[2], top - 2, r[3]],
    `railing_${style}`,
    railTile,
    layer,
  );
};

const emitOpenTrussBay = (
  c: VolCtx,
  spec: OpenTrussVolumeSpec,
  bayIdx: number,
  u16: number,
  s0: number,
  s1: number,
  baseY: number,
  ridgeH: number,
  thick: number,
): void => {
  const ax = spec.axis === 'x';
  const half = (s1 - s0) / 2;
  const steps = Math.max(4, Math.round(half / 8));
  const span = (id: string, a: number, b: number, y0: number, y1: number) =>
    pushBox(c, 'truss', id, axialBox(!ax, a, y0, u16, b, y1, u16 + thick), `truss_${spec.style}`);
  span(`tr_${spec.id}_${bayIdx}_t`, s0, s1, baseY, baseY + thick);
  for (let i = 0; i < steps; i += 1) {
    const [t0, t1] = [i / steps, (i + 1) / steps];
    const [y0, y1] = [baseY + t0 * ridgeH, baseY + t0 * ridgeH + thick];
    span(`tr_${spec.id}_${bayIdx}_l${i}`, s0 + t0 * half, s0 + t1 * half, y0, y1);
    span(`tr_${spec.id}_${bayIdx}_r${i}`, s1 - t1 * half, s1 - t0 * half, y0, y1);
  }
  if (spec.style === 'king_post' || spec.style === 'steel_web') {
    span(
      `tr_${spec.id}_${bayIdx}_kp`,
      s0 + half - thick / 2,
      s0 + half + thick / 2,
      baseY + thick,
      baseY + ridgeH,
    );
  }
};

const emitOpenTruss = (c: VolCtx, spec: OpenTrussVolumeSpec): void => {
  const [ix0, iz0] = [(c.room.bounds_from[0] + 1) * U, (c.room.bounds_from[2] + 1) * U];
  const [ix1, iz1] = [c.room.bounds_to[0] * U, c.room.bounds_to[2] * U];
  const drop = c.room.architecture?.ceiling_finish === 'exposed' ? 0 : 4;
  const [baseY, ridgeH, thick] = [
    c.room.bounds_to[1] * U - drop,
    spec.ridge_height_16 ?? 28,
    spec.chord_thickness_16 ?? 3,
  ];
  const spacing = Math.max(1, spec.bay_spacing_b ?? 2) * U;
  const [uStart, uEnd, s0, s1] =
    spec.axis === 'x' ? [ix0 + 8, ix1 - 8, iz0, iz1] : [iz0 + 8, iz1 - 8, ix0, ix1];
  let bay = 0;
  for (let u = uStart; u <= uEnd; u += spacing)
    emitOpenTrussBay(c, spec, bay++, u, s0, s1, baseY, ridgeH, thick);
  const mid = (s0 + s1) / 2;
  const rg: B6 =
    spec.axis === 'x'
      ? [ix0, baseY + ridgeH - thick, mid - 2, ix1, baseY + ridgeH, mid + 2]
      : [mid - 2, baseY + ridgeH - thick, iz0, mid + 2, baseY + ridgeH, iz1];
  pushBox(c, 'truss', `tr_${spec.id}_rg`, rg, 'truss_ridge');
};

interface AlcoveGeometry {
  readonly wall: CardinalFacing;
  readonly frame: WallFrame;
  readonly wallB: number;
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
  readonly depth: number;
}

/** The exact half-open recess, clipped to the interior face of the wall. */
export const resolveAlcoveGeometry = (
  room: InteriorRoomInput,
  spec: AlcoveVolumeSpec,
): AlcoveGeometry | null => {
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const wallB = { north: bf[2], south: bt[2], west: bf[0], east: bt[0] }[spec.wall];
  const frame = resolveWallFrame(spec.wall, wallB);
  const ax = frame.alongX;
  const uMin = ((ax ? bf[0] : bf[2]) + 1) * U;
  const uMax = (ax ? bt[0] : bt[2]) * U;
  const yMin = (bf[1] + 1) * U;
  const authoredU = uMin + spec.at_u * U;
  const authoredY = yMin + (spec.y_offset_16 ?? 0);
  const u0 = Math.max(uMin, authoredU);
  const u1 = Math.min(uMax, authoredU + spec.width_b * U);
  const y0 = Math.max(yMin, authoredY);
  const y1 = Math.min(bt[1] * U, authoredY + spec.height_b * U);
  if (!(u0 < u1 && y0 < y1)) return null;
  const depth = spec.depth_16 === 0 ? 0 : Math.min(12, Math.max(4, spec.depth_16 ?? 8));
  return { wall: spec.wall, frame, wallB, u0, u1, y0, y1, depth };
};

/** Every wall cell with positive intersection with the exact recess. */
export function* alcoveCarveCells(geometry: AlcoveGeometry): Iterable<AlcoveCarveSpec> {
  const { wall, frame, wallB, u0, u1, y0, y1, depth } = geometry;
  if (depth <= 0) return;
  const uEnd = Math.ceil(u1 / U);
  const yEnd = Math.ceil(y1 / U);
  for (let u = Math.floor(u0 / U); u < uEnd; u += 1) {
    for (let y = Math.floor(y0 / U); y < yEnd; y += 1) {
      const pos: IntVec3 = frame.alongX ? [u, y, wallB] : [wallB, y, u];
      yield { pos, wall, depth_16: depth };
    }
  }
}

const emitProjectedNiche = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  frame: WallFrame,
  projected: ProjectedAlcoveSpan,
): void => {
  const ax = frame.alongX;
  const { u0, u1, y0, y1, uMin, uMax, projDepth } = projected;
  const fixture = alcoveFixture(spec.alcove_kind);
  const tag = `alcove_${spec.alcove_kind}`;
  const [bTile, bLayer] = alcoveBackSurface(c, spec.alcove_kind);
  const span = (p0: number, p1: number) => projectInwardSpan(frame, p0, p1);
  const [s0, s1] = span(0, projDepth + 1);
  const [j0, j1] = span(0, projDepth);
  const [p0, p1] = span(0, 2);
  const [trimU0, trimU1] =
    fixture === 'inset' ? [u0, u1] : [Math.max(uMin, u0 - 1), Math.min(uMax, u1 + 1)];
  const bodyTop = Math.max(y0 + 3, y1 - 3);
  pushBox(c, fixture, `alc_${spec.id}_sl`, axialBox(ax, trimU0, y0, s0, trimU1, y0 + 2, s1), tag);
  pushBox(c, fixture, `alc_${spec.id}_jl`, axialBox(ax, u0, y0 + 2, j0, u0 + 2, bodyTop, j1), tag);
  pushBox(c, fixture, `alc_${spec.id}_jr`, axialBox(ax, u1 - 2, y0 + 2, j0, u1, bodyTop, j1), tag);
  if (u1 - u0 > 4 && bodyTop > y0 + 2) {
    pushBox(
      c,
      fixture,
      `alc_${spec.id}_bk`,
      axialBox(ax, u0 + 2, y0 + 2, p0, u1 - 2, bodyTop, p1),
      tag,
      bTile,
      bLayer,
    );
  }
  if (y1 > bodyTop) {
    pushBox(
      c,
      fixture,
      `alc_${spec.id}_lt`,
      axialBox(ax, trimU0, bodyTop, s0, trimU1, y1, s1),
      tag,
    );
  }
};

const emitProjectedAlcove = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  frame: WallFrame,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
): void => {
  const projected = resolveProjectedAlcoveSpan(c.room, spec, frame.alongX, u0, u1, y0, y1);
  if (!projected) return;
  emitProjectedNiche(c, spec, frame, projected);
};

const emitAlcove = (c: VolCtx, spec: AlcoveVolumeSpec, isCarvedIntoThickWall = true): void => {
  const geometry = resolveAlcoveGeometry(c.room, spec);
  if (!geometry) return;
  const { frame, u0, u1, y0, y1, depth } = geometry;
  const ax = frame.alongX;
  if (!isCarvedIntoThickWall || depth <= 0) {
    emitProjectedAlcove(c, spec, frame, u0, u1, y0, y1);
    return;
  }
  for (const carve of alcoveCarveCells(geometry)) c.carveSpecs.push(carve);
  const [d0, d1] = projectInwardSpan(frame, -depth, 0);
  const [bk0, bk1] = projectInwardSpan(frame, -depth, -depth + 2);
  const [bTile, bLayer] = alcoveBackSurface(c, spec.alcove_kind);
  const fixture = alcoveFixture(spec.alcove_kind);
  const tag = `alcove_${spec.alcove_kind}`;
  pushBox(
    c,
    fixture,
    `alc_${spec.id}_bk`,
    axialBox(ax, u0, y0, bk0, u1, y1, bk1),
    tag,
    bTile,
    bLayer,
  );
  pushBox(
    c,
    fixture,
    `alc_${spec.id}_lt`,
    axialBox(ax, u0 - 2, Math.max(y0, y1 - 3), d0, u1 + 2, y1, d1),
    tag,
  );
};

const partitionAppearance = (
  c: VolCtx,
  style: PartitionStyle,
): readonly [string, SubVoxelBoxIR['layer']] => {
  if (style === 'sliding_shoji') return [c.screenTile ?? c.tile, 'translucent'];
  if (style === 'glass_wall') return [c.glazingTile ?? c.tile, 'translucent'];
  return [c.tile, 'opaque'];
};

interface PartitionDoorway {
  readonly from: number;
  /** Exclusive end of the resolved doorway. */
  readonly to: number;
  readonly slide: {
    readonly leafAt: (u: number) => B6;
    readonly travel: number;
  } | null;
}

interface PartitionGeometry {
  readonly span: readonly [number, number];
  readonly fy: number;
  readonly cy: number;
  readonly fx: number;
  readonly doorway: PartitionDoorway | null;
}

/** Builds sliding leaf geometry from the resolved doorway for emission and interaction. */
export const resolvePartitionGeometry = (
  room: InteriorRoomInput,
  spec: PartitionVolumeSpec,
): PartitionGeometry | null => {
  const span = resolvePartitionSpan(room, spec);
  if (!span) return null;
  const doorFrom = spec.doorway_at;
  const doorTo = doorFrom + spec.doorway_width;
  const [fy, cy] = [(room.bounds_from[1] + 1) * U, room.bounds_to[1] * U];
  const fx = spec.at_pos * U + 7;
  if (!(doorFrom < doorTo)) return { span, fy, cy, fx, doorway: null };
  const sliding = spec.style === 'sliding_shoji' || spec.style === 'fusuma';
  const slideOff = Math.round(Math.max(0, Math.min(1, spec.open_ratio ?? 0.4)) * 10);
  const leafAt = (u: number): B6 => {
    const s0 = u * U + slideOff;
    return axialBox(spec.axis === 'x', s0, fy, fx, s0 + 12, cy - 2, fx + 1.5);
  };
  // Travel spans the cells that actually received sliding panels, in blocks.
  const slide = sliding ? { leafAt, travel: doorTo - doorFrom } : null;
  return { span, fy, cy, fx, doorway: { from: doorFrom, to: doorTo, slide } };
};

const emitPartitionDoor = (
  c: VolCtx,
  spec: PartitionVolumeSpec,
  u: number,
  fy: number,
  doorway: PartitionDoorway,
): void => {
  const ax = spec.axis === 'x';
  const yFloorB = fy / U;
  c.doorways.push(ax ? [u, yFloorB, spec.at_pos] : [spec.at_pos, yFloorB, u]);
  if (!doorway.slide) return;
  pushBox(
    c,
    'door',
    `pt_${spec.id}_s${u}`,
    doorway.slide.leafAt(u),
    `partition_door_${spec.style}`,
    c.screenTile ?? c.tile,
    'translucent',
  );
};

const emitPartitionSolid = (
  c: VolCtx,
  spec: PartitionVolumeSpec,
  u: number,
  fy: number,
  cy: number,
  fx: number,
): void => {
  const ax = spec.axis === 'x';
  const [u0, u1] = [u * U, (u + 1) * U];
  if (spec.style === 'colonnade') {
    if ((u - spec.span_from) % 2 === 0)
      pushBox(
        c,
        'divider',
        `pt_${spec.id}_c${u}`,
        axialBox(ax, u0 + 5, fy, fx - 2, u0 + 11, cy, fx + 4),
        'partition_colonnade',
      );
    return;
  }
  const top = spec.style === 'booth' ? fy + 18 : spec.style === 'screen' ? fy + 24 : cy;
  const [pTile, pLayer] = partitionAppearance(c, spec.style);
  pushBox(
    c,
    'divider',
    `pt_${spec.id}_${u}`,
    axialBox(ax, u0, fy, fx, u1, top, fx + 2),
    `partition_${spec.style}`,
    pTile,
    pLayer,
  );
};

const emitPartition = (c: VolCtx, spec: PartitionVolumeSpec): void => {
  const geometry = resolvePartitionGeometry(c.room, spec);
  if (!geometry) return;
  const {
    span: [lo, hi],
    doorway,
    fy,
    cy,
    fx,
  } = geometry;
  for (let u = lo; u <= hi; u += 1) {
    if (doorway && u >= doorway.from && u < doorway.to) emitPartitionDoor(c, spec, u, fy, doorway);
    else emitPartitionSolid(c, spec, u, fy, cy, fx);
  }
};

interface InteriorVolumeResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly alcove_carve_specs: readonly AlcoveCarveSpec[];
  readonly doorway_clearances: readonly IntVec3[];
  readonly sunken_cells: readonly IntVec3[];
}

/** Project a strip along an edge, using signed offsets outward from it. */
const edgeBoundsFor = (
  facing: CardinalFacing,
  [x0, z0, x1, z1]: readonly [number, number, number, number],
  inset: number,
  near: number,
  far: number,
): readonly [number, number, number, number] => {
  if (facing === 'south') return [x0 + inset, z1 + near, x1 - inset, z1 + far];
  if (facing === 'north') return [x0 + inset, z0 - far, x1 - inset, z0 - near];
  return facing === 'east'
    ? [x1 + near, z0 + inset, x1 + far, z1 - inset]
    : [x0 - far, z0 + inset, x0 - near, z1 - inset];
};

const emitPlatformBoxes = (
  c: VolCtx,
  spec: PlatformVolumeSpec,
  r: readonly [number, number, number, number],
  fy: number,
  surfY: number,
  dk: string,
): void => {
  const [px0, pz0, px1, pz1] = r;
  const isGrate = spec.floor_pattern === 'grate';
  const emit = (suffix: string, b: B6, tag: string, fixture: 'platform' | 'edge', tl = dk) =>
    pushBox(c, fixture, `vol_${spec.id}_${suffix}`, b, tag, tl, 'opaque', spec.id);
  if (spec.kind === 'platform') {
    const [sx0, sz0, sx1, sz1] = edgeBoundsFor(spec.edge_plan.step, r, 4, 0, 6);
    emit(
      'dk',
      [px0, fy, pz0, px1, isGrate ? surfY - 1 : surfY, pz1],
      'volume_platform',
      'platform',
    );
    emit(
      'st',
      [sx0, fy, sz0, sx1, fy + Math.floor(spec.height_16 / 2), sz1],
      'volume_step',
      'edge',
    );
    return;
  }
  const [pitBot, pitTop] = isGrate ? [surfY - 1.5, surfY - 1] : [surfY - 1, surfY];
  const rimBot = isGrate ? surfY - 1 : surfY;
  emit('pt', [px0 + 2, pitBot, pz0 + 2, px1 - 2, pitTop, pz1 - 2], 'volume_sunken', 'platform');
  emit('rn', [px0, rimBot, pz0, px1, fy, pz0 + 2], 'volume_sunken_rim', 'edge', c.tile);
  emit('rs', [px0, rimBot, pz1 - 2, px1, fy, pz1], 'volume_sunken_rim', 'edge', c.tile);
  emit('rw', [px0, rimBot, pz0 + 2, px0 + 2, fy, pz1 - 2], 'volume_sunken_rim', 'edge', c.tile);
  emit('re', [px1 - 2, rimBot, pz0 + 2, px1, fy, pz1 - 2], 'volume_sunken_rim', 'edge', c.tile);
};

const emitVolumeFloorPattern = (
  catalog: StructureCatalog,
  c: VolCtx,
  spec: PlatformVolumeSpec,
  rectInfo: ReturnType<typeof resolvePlatformRect>,
  rect: readonly [number, number, number, number],
  surfY: number,
): void => {
  if (!spec.floor_pattern) return;
  const tiles = resolveShellTiles(
    catalog,
    c.room.style_dna.arch,
    c.room.room_palette,
    spec.trim_tile ?? c.room.architecture.trim_tile,
  );
  const clipXZ =
    spec.kind === 'sunken'
      ? ([rect[0] + 2, rect[1] + 2, rect[2] - 2, rect[3] - 2] as const)
      : undefined;
  c.boxes.push(
    ...emitFloorZonePattern(rectToFootprint(rectInfo), surfY, spec.floor_pattern, tiles, {
      idPrefix: `vol_${spec.id}_fl`,
      zoneId: spec.id,
      ...(clipXZ ? { clipXZ } : {}),
    }),
  );
};

const recordSunkenCells = (c: VolCtx, ox: number, oz: number, w: number, d: number): void => {
  for (let z = oz; z < oz + d; z += 1)
    for (let x = ox; x < ox + w; x += 1) c.sunken.push([x, c.room.bounds_from[1], z]);
};

const emitPlatformOrSunken = (
  catalog: StructureCatalog,
  c: VolCtx,
  spec: PlatformVolumeSpec,
): void => {
  const absH = Math.abs(spec.height_16);
  const badSign =
    (spec.kind === 'platform' && spec.height_16 < 0) ||
    (spec.kind === 'sunken' && spec.height_16 > 0);
  if (absH < 4 || absH > 8 || badSign) {
    throw new InteriorContractError({
      pointer: `volume.${spec.id}.height_16`,
      expected: spec.kind === 'platform' ? '4..8' : '-8..-4',
      actual: String(spec.height_16),
    });
  }
  const iy0 = c.room.bounds_from[1] + 1;
  const rectInfo = resolvePlatformRect(c.room, spec);
  const { ox, oz, w, d } = rectInfo;
  const [fy, surfY] = [iy0 * U, iy0 * U + spec.height_16];
  const rect: readonly [number, number, number, number] = [
    ox * U,
    oz * U,
    (ox + w) * U,
    (oz + d) * U,
  ];
  emitPlatformBoxes(c, spec, rect, fy, surfY, spec.trim_tile ?? c.tile);
  emitVolumeFloorPattern(catalog, c, spec, rectInfo, rect, surfY);
  if (spec.kind === 'sunken') recordSunkenCells(c, ox, oz, w, d);
  if (spec.railing && spec.railing !== 'none')
    emitRailing(
      c,
      `vol_${spec.id}_rl`,
      edgeBoundsFor(spec.edge_plan.rail, rect, 0, -2, 0),
      surfY,
      spec.railing,
    );
};

const emitMezzanineSupports = (
  c: VolCtx,
  spec: MezzanineVolumeSpec,
  r: readonly [number, number, number, number],
  rPos: number,
  fy: number,
  deckBot: number,
): void => {
  if (spec.support_pillars === false) return;
  const alongX = spec.on === 'north' || spec.on === 'south';
  const [p0x, p0z, p1x, p1z] = alongX
    ? [r[0], rPos - 2, r[2] - 4, rPos - 2]
    : [rPos - 2, r[1], rPos - 2, r[3] - 4];
  pushBox(
    c,
    'pillar',
    `mez_${spec.id}_p1`,
    [p0x, fy, p0z, p0x + 4, deckBot, p0z + 4],
    'mezzanine_pillar',
  );
  pushBox(
    c,
    'pillar',
    `mez_${spec.id}_p2`,
    [p1x, fy, p1z, p1x + 4, deckBot, p1z + 4],
    'mezzanine_pillar',
  );
};

const emitMezzanine = (c: VolCtx, spec: MezzanineVolumeSpec): void => {
  const iy0 = c.room.bounds_from[1] + 1;
  const yOff = resolveMezzanineYOffset(c.room, spec.y_offset_b);
  const [deckTop, deckBot] = [(iy0 + yOff) * U, (iy0 + yOff) * U - 4];
  const { ox, oz, w, d } = resolveMezzanineRect(c.room, spec);
  const r = [ox * U, oz * U, (ox + w) * U, (oz + d) * U] as const;
  pushBox(
    c,
    'deck',
    `mez_${spec.id}_dk`,
    [r[0], deckBot, r[1], r[2], deckTop, r[3]],
    'volume_mezzanine',
    c.tile,
    'opaque',
    spec.id,
  );
  const alongX = spec.on === 'north' || spec.on === 'south';
  const rPos = { north: r[3] - 2, south: r[1], west: r[2] - 2, east: r[0] }[spec.on];
  const railR: readonly [number, number, number, number] = alongX
    ? [r[0], rPos, r[2], rPos + 2]
    : [rPos, r[1], rPos + 2, r[3]];
  emitRailing(c, `mez_${spec.id}_rl`, railR, deckTop, spec.railing);
  emitMezzanineSupports(c, spec, r, rPos, iy0 * U, deckBot);
};

/** Generates sculpted spatial volumes (platform, sunken, mezzanine, open_truss, alcove, partition). */
export const buildSculptedVolumes = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  alcoveThickWall?: ReadonlyMap<string, boolean>,
): InteriorVolumeResult => {
  const style = catalog.style(room.style_dna.arch);
  const trim = catalog.trim.profiles[style.trim_profile];
  const glazingBlock = defaultBlock(catalog.blocks, 'glazing');
  const glazingTile = catalog.blocks.get(glazingBlock.block)?.value.surface;
  if (!trim || !glazingTile) {
    throw new InteriorContractError({
      pointer: `rooms.${room.room_id}.style_dna.arch`,
      expected: 'registered trim profile and glazing block',
      actual: style.trim_profile,
    });
  }
  const c: VolCtx = {
    room,
    tile: style.timber,
    metalTile: style.furnishings.metal,
    stoneTile: style.furnishings.stone,
    screenTile: style.wall_tile,
    glazingTile,
    emissiveTile: trim.slots.opening.paneTile,
    boxes: [],
    carveSpecs: [],
    doorways: [],
    sunken: [],
  };
  for (const vol of room.volumes) {
    if (vol.kind === 'platform' || vol.kind === 'sunken') emitPlatformOrSunken(catalog, c, vol);
    else if (vol.kind === 'mezzanine') emitMezzanine(c, vol);
    else if (vol.kind === 'open_truss') emitOpenTruss(c, vol);
    else if (vol.kind === 'alcove') emitAlcove(c, vol, alcoveThickWall?.get(vol.id) ?? true);
    else if (vol.kind === 'partition') emitPartition(c, vol);
  }
  return {
    boxes: c.boxes,
    alcove_carve_specs: c.carveSpecs,
    doorway_clearances: c.doorways,
    sunken_cells: c.sunken,
  };
};

type Placement = Pick<InteriorPropSpec, 'at' | 'facing' | 'rotation_deg' | 'mount_on' | 'against'>;
// Grid frames turn clockwise; north-forward mesh yaw is counterclockwise.
const turnAngle = (placement: Placement): BlockRotation =>
  ((360 - northForwardInstanceYaw(placement.facing, placement.rotation_deg)) %
    360) as BlockRotation;

export const modelPivot = (profile: AssetProfile, placement: Placement): Vec3 => {
  const { min, max } = profile.bounds;
  const width = Math.ceil(max[0] - min[0]);
  const depth = Math.ceil(max[2] - min[2]);
  const angle = turnAngle(placement);
  const sideways = angle === 90 || angle === 270;
  const [x, y, z] = placement.at;
  const center: Vec3 = [x + (sideways ? depth : width) / 2, y, z + (sideways ? width : depth) / 2];
  const back = placement.mount_on === 'wall' || placement.against === 'wall';
  const offset: Vec3 = [
    -(min[0] + max[0]) / 2,
    -min[1],
    back ? depth / 2 - max[2] : -(min[2] + max[2]) / 2,
  ];
  return scale3(add3(center, rotateCardinalPt(offset, angle)), U);
};

const modelExtents = (profile: AssetProfile, placement: Placement) => {
  const { min, max } = profile.bounds;
  const angle = turnAngle(placement);
  const origin = scale3(modelPivot(profile, placement), 1 / U);
  const l = add3(origin, rotateCardinalPt(min, angle));
  const h = add3(origin, rotateCardinalPt(max, angle));
  return [
    Math.min(l[0], h[0]),
    Math.min(l[2], h[2]),
    Math.max(l[0], h[0]),
    Math.max(l[2], h[2]),
  ] as const;
};

export const modelVolumes = (profile: AssetProfile, placement: Placement, pivot: Vec3) => {
  const { min, max } = profile.bounds;
  const origin = scale3(pivot, 1 / U);
  const angle = turnAngle(placement);
  return profile.footprint.map(([a, b, c, d]) => {
    const l = rotateCardinalPt([Math.max(min[0], a), min[1], Math.max(min[2], b)], angle);
    const h = rotateCardinalPt([Math.min(max[0], c), max[1], Math.min(max[2], d)], angle);
    return {
      from: add3(origin, [Math.min(l[0], h[0]), l[1], Math.min(l[2], h[2])]),
      to: add3(origin, [Math.max(l[0], h[0]), h[1], Math.max(l[2], h[2])]),
    };
  });
};

/** Snaps a cardinal facing to the nearest 90-deg multiple of deg, returning remainder degrees. */

export const snapRotateFacing = (
  facing: CardinalFacing,
  deg: number,
): { readonly facing: CardinalFacing; readonly remDeg: number } => {
  const yaw = effectivePropYaw(deg);
  const steps = Math.round(yaw / 90);
  const idx = CLOCKWISE_FACING.indexOf(facing);
  return {
    facing: CLOCKWISE_FACING[(((idx + steps) % 4) + 4) % 4]!,
    remDeg: yaw - steps * 90,
  };
};

export const effectiveFacingFor = (facing: CardinalFacing, rotationDeg?: number): CardinalFacing =>
  rotationDeg !== undefined ? snapRotateFacing(facing, rotationDeg).facing : facing;

export const effectivePropFacing = (spec: InteriorPropSpec): CardinalFacing =>
  effectiveFacingFor(spec.facing, spec.rotation_deg);

const rotateLocalPt = ([x, y, z]: Vec3, w16: number, d16: number, facing: CardinalFacing): Vec3 => {
  if (facing === 'east') return [d16 - z, y, x];
  if (facing === 'south') return [w16 - x, y, d16 - z];
  if (facing === 'west') return [z, y, w16 - x];
  return [x, y, z];
};

const resolveBoxPivot16 = (
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): Vec3 => {
  const sideways = facing === 'east' || facing === 'west';
  return [
    origin16[0] + (sideways ? d16 : w16) / 2,
    origin16[1],
    origin16[2] + (sideways ? w16 : d16) / 2,
  ];
};

/** Applies the same authored cardinal frame to geometry and footprint boxes. */
export const orientLocalBox16 = (
  from: Vec3,
  to: Vec3,
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): { readonly from_16: Vec3; readonly to_16: Vec3 } => {
  const a = rotateLocalPt(from, w16, d16, facing);
  const c = rotateLocalPt(to, w16, d16, facing);
  return {
    from_16: [
      origin16[0] + Math.min(a[0], c[0]),
      origin16[1] + Math.min(a[1], c[1]),
      origin16[2] + Math.min(a[2], c[2]),
    ],
    to_16: [
      origin16[0] + Math.max(a[0], c[0]),
      origin16[1] + Math.max(a[1], c[1]),
      origin16[2] + Math.max(a[2], c[2]),
    ],
  };
};

const orientedPropBox16 = (
  spec: InteriorPropSpec,
  localSizeB: readonly [number, number],
  facing: CardinalFacing,
  x: number,
  z: number,
) => {
  const [wB, dB] = spec.size ?? [1, 1];
  const [w16, d16] = [wB * U, dB * U];
  const origin: Vec3 = [x * U, spec.at[1] * U, z * U];
  const box = orientLocalBox16(
    [0, 0, 0],
    [localSizeB[0] * U, U, localSizeB[1] * U],
    origin,
    w16,
    d16,
    facing,
  );
  return {
    ...box,
    ...propBoxRotation16(
      resolveBoxPivot16(origin, w16, d16, facing),
      effectivePropYaw(spec.rotation_deg ?? 0),
    ),
  };
};

/** Resolves a local rectangle in the authored prop pose, independent of its actual depth. */
export const orientedPropFootprint = (
  spec: InteriorPropSpec,
  localSizeB: readonly [number, number],
  facing: CardinalFacing = spec.facing,
  x: number = spec.at[0],
  z: number = spec.at[2],
) => {
  const rotation = snapRotateFacing(facing, spec.rotation_deg ?? 0);
  if (spec.profile && !rotation.remDeg) {
    return {
      bounds: modelExtents(spec.profile, { ...spec, facing, at: [x, spec.at[1], z] }),
      facing: rotation.facing,
      cardinal: true,
    };
  }
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(
    orientedPropBox16(spec, localSizeB, facing, x, z),
  );
  return {
    bounds: [rx0 / U, rz0 / U, rx1 / U, rz1 / U] as const,
    facing: rotation.facing,
    cardinal: rotation.remDeg === 0,
  };
};

/** Inclusive XZ footprint at the authored pose or an explicit candidate facing and position. */
export const propCellRect = (
  spec: InteriorPropSpec,
  facing: CardinalFacing = spec.facing,
  x: number = spec.at[0],
  z: number = spec.at[2],
): ZoneFootprint => {
  const [x0, z0, x1, z1] = boxCellRange16(
    orientedPropBox16(spec, spec.size ?? [1, 1], facing, x, z),
  );
  return { x0, x1, z0, z1 };
};

/** Checks whether a prop's rotated XZ footprint fits inside bounds without enumerating cells. */
export const propFitsBounds = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds: ZoneFootprint,
  rect: ZoneFootprint = propCellRect(spec, spec.facing, x, z),
): boolean =>
  rect.x0 >= bounds.x0 && rect.x1 <= bounds.x1 && rect.z0 >= bounds.z0 && rect.z1 <= bounds.z1;

const occupiedCells = (spec: InteriorPropSpec, x: number, z: number, rect: ZoneFootprint) => {
  const { profile } = spec;
  if (!profile) return;
  const [span] = profile.footprint;
  const { min, max } = profile.bounds;
  if (
    profile.footprint.length === 1 &&
    span &&
    span[0] <= min[0] &&
    span[1] <= min[2] &&
    span[2] >= max[0] &&
    span[3] >= max[2]
  )
    return;
  const placement = { ...spec, at: [x, spec.at[1], z] as const };
  const volumes = modelVolumes(profile, placement, modelPivot(profile, placement));
  const width = rect.x1 - rect.x0 + 1;
  const mask = new Uint8Array(width * (rect.z1 - rect.z0 + 1));
  for (const { from, to } of volumes) {
    const left = Math.max(rect.x0, Math.floor(from[0] + 1e-8));
    const right = Math.min(rect.x1 + 1, Math.ceil(to[0] - 1e-8));
    if (left >= right) continue;
    const zStart = Math.max(rect.z0, Math.floor(from[2] + 1e-8));
    const zEnd = Math.min(rect.z1 + 1, Math.ceil(to[2] - 1e-8));
    for (let row = zStart; row < zEnd; row += 1) {
      const offset = (row - rect.z0) * width - rect.x0;
      mask.fill(1, offset + left, offset + right);
    }
  }
  return mask;
};

/** Returns occupied block coordinates for a prop at [x, z], clipped to bounds and compilation caps. */
export const propFootprintCoords = (
  spec: InteriorPropSpec,
  x: number,
  z: number,
  bounds?: ZoneFootprint,
  rect: ZoneFootprint = propCellRect(spec, spec.facing, x, z),
): readonly (readonly [number, number])[] => {
  const { x0: bx0, z0: bz0, x1: bx1, z1: bz1 } = rect;
  const { x0, x1, z0, z1 } = bounds ?? rect;
  const cx0 = Math.max(bx0, x0);
  const cz0 = Math.max(bz0, z0);
  const cx1 = Math.min(bx1, x1);
  const cz1 = Math.min(bz1, z1);
  const spanArea = cx1 >= cx0 && cz1 >= cz0 ? (cx1 - cx0 + 1) * (cz1 - cz0 + 1) : 0;
  if (spanArea === 0 || spanArea > MAX_STRUCTURE_DIM * MAX_STRUCTURE_DIM) return [];
  const mask = occupiedCells(spec, x, z, { x0: cx0, x1: cx1, z0: cz0, z1: cz1 });
  let index = 0;
  const out: [number, number][] = [];
  for (let cz = cz0; cz <= cz1; cz += 1) {
    for (let cx = cx0; cx <= cx1; cx += 1) if (!mask || mask[index++]) out.push([cx, cz]);
  }
  return out;
};

export const walkingSurfaceY = (room: InteriorRoomInput, zone?: InteriorVolumeSpec): number => {
  const floorY = room.bounds_from[1] + 1;
  if (zone?.kind === 'platform' || zone?.kind === 'sunken') {
    return floorY + zone.height_16 / SUBVOXEL_UNITS_PER_BLOCK;
  }
  if (zone?.kind === 'mezzanine') return floorY + resolveMezzanineYOffset(room, zone.y_offset_b);
  return floorY;
};
