import { alcoveForms } from '../../../../../library/sdk/language/interior';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveKind,
  type AlcoveVolumeSpec,
  type InteriorRoomInput,
  type OpenTrussVolumeSpec,
  type PartitionStyle,
  type PartitionVolumeSpec,
  type RailingStyle,
  type SubVoxelBoxIR,
} from './contract';
import {
  axialBox,
  projectInwardSpan,
  resolveWallFrame,
  type BoxBounds6,
  type WallFrame,
} from './shellTrim';
import { resolvePartitionSpan } from './zoneRect';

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

export interface VolCtx {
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

export type B6 = BoxBounds6;
export const U = SUBVOXEL_UNITS_PER_BLOCK;

const alcoveBackSurface = (
  c: VolCtx,
  kind: AlcoveKind,
): readonly [string, SubVoxelBoxIR['layer']] => {
  if (kind === alcoveForms.firebox) return [c.stoneTile ?? c.tile, 'opaque'];
  if (kind === 'cryo_pod') return [c.emissiveTile ?? c.tile, 'emissive'];
  return [c.tile, 'opaque'];
};

export const pushBox = (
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

export const emitRailing = (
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

export const emitOpenTruss = (c: VolCtx, spec: OpenTrussVolumeSpec): void => {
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

export const emitAlcove = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  isCarvedIntoThickWall = true,
): void => {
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

export const emitPartition = (c: VolCtx, spec: PartitionVolumeSpec): void => {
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
