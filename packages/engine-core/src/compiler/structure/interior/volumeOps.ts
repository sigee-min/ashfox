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
import { emitSculptedAltarAlcove, emitSculptedFireplaceAlcove } from './hearthOps';
import { resolvePartitionDoorway, resolvePartitionSpan } from './zoneRect';

export interface VolumeZoneSurface {
  readonly id: string;
  readonly kind: 'platform' | 'sunken' | 'mezzanine';
  readonly x0_b: number;
  readonly x1_b: number;
  readonly z0_b: number;
  readonly z1_b: number;
  readonly surface_y_16: number;
}

export interface AlcoveCarveSpec {
  readonly pos: IntVec3;
  readonly wall: CardinalFacing;
  readonly depth_16: number;
}

export interface VolCtx {
  readonly room: InteriorRoomInput;
  readonly tile: string;
  readonly boxes: SubVoxelBoxIR[];
  readonly zones: VolumeZoneSurface[];
  readonly carves: IntVec3[];
  readonly carveSpecs: AlcoveCarveSpec[];
  readonly doorways: IntVec3[];
  readonly sunken: IntVec3[];
}

export type B6 = readonly [number, number, number, number, number, number];
export const U = SUBVOXEL_UNITS_PER_BLOCK;

const ALCOVE_TILE: Partial<Record<AlcoveKind, readonly [string, SubVoxelBoxIR['layer']]>> = {
  fireplace: ['deepslate_bricks', 'opaque'],
  cryo_pod: ['soul_lantern', 'emissive'],
};

export const pushBox = (
  c: VolCtx,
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
    tile_id: tile,
    layer,
    semantic_tag: tag,
    ...(zone ? { zone_id: zone } : {}),
  });
};

const axBox = (
  ax: boolean,
  u0: number,
  y0: number,
  z0: number,
  u1: number,
  y1: number,
  z1: number,
): B6 => (ax ? [u0, y0, z0, u1, y1, z1] : [z0, y0, u0, z1, y1, u1]);

export const pushZone = (
  c: VolCtx,
  id: string,
  kind: VolumeZoneSurface['kind'],
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  surfaceY: number,
): void => {
  c.zones.push({
    id,
    kind,
    x0_b: x0,
    x1_b: x1,
    z0_b: z0,
    z1_b: z1,
    surface_y_16: surfaceY,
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
    style === 'iron' || style === 'cable' ? 'iron_flue' : style === 'glass' ? 'glass' : c.tile;
  const layer: SubVoxelBoxIR['layer'] = style === 'glass' ? 'translucent' : 'opaque';
  const top = yBase + 14;
  pushBox(c, `${id}_t`, [r[0], top - 2, r[1], r[2], top, r[3]], `railing_${style}`);
  pushBox(
    c,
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
    pushBox(c, id, axBox(!ax, a, y0, u16, b, y1, u16 + thick), `truss_${spec.style}`);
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
  const [baseY, ridgeH, thick] = [
    c.room.bounds_to[1] * U - 4,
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
  pushBox(c, `tr_${spec.id}_rg`, rg, 'truss_ridge');
};

interface AlcoveGeometry {
  readonly wall: CardinalFacing;
  readonly ax: boolean;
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
  const ax = spec.wall === 'north' || spec.wall === 'south';
  const [bf, bt] = [room.bounds_from, room.bounds_to];
  const wallB = { north: bf[2], south: bt[2], west: bf[0], east: bt[0] }[spec.wall];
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
  return { wall: spec.wall, ax, wallB, u0, u1, y0, y1, depth };
};

/** Every wall cell with positive intersection with the exact recess. */
export function* alcoveCarveCells(geometry: AlcoveGeometry): Iterable<AlcoveCarveSpec> {
  const { wall, ax, wallB, u0, u1, y0, y1, depth } = geometry;
  if (depth <= 0) return;
  const uEnd = Math.ceil(u1 / U);
  const yEnd = Math.ceil(y1 / U);
  for (let u = Math.floor(u0 / U); u < uEnd; u += 1) {
    for (let y = Math.floor(y0 / U); y < yEnd; y += 1) {
      const pos: IntVec3 = ax ? [u, y, wallB] : [wallB, y, u];
      yield { pos, wall, depth_16: depth };
    }
  }
}

const alcoveProjectedSpan = (
  wall: CardinalFacing,
  wallB: number,
  p0: number,
  p1: number,
): readonly [number, number] => {
  if (wall === 'north' || wall === 'west') {
    const inFace = (wallB + 1) * U;
    return [inFace + p0, inFace + p1];
  }
  const inFace = wallB * U;
  return [inFace - p1, inFace - p0];
};

const emitProjectedNiche = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  wallB: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
  projDepth: number,
): void => {
  const tag = `alcove_${spec.alcove_kind}`;
  const [bTile, bLayer] = ALCOVE_TILE[spec.alcove_kind] ?? [c.tile, 'opaque'];
  const span = (p0: number, p1: number) => alcoveProjectedSpan(spec.wall, wallB, p0, p1);
  const [s0, s1] = span(0, projDepth + 1);
  const [j0, j1] = span(0, projDepth);
  const [p0, p1] = span(0, 2);
  const bodyTop = Math.max(y0 + 3, y1 - 3);
  pushBox(c, `alc_${spec.id}_sl`, axBox(ax, u0 - 1, y0, s0, u1 + 1, y0 + 2, s1), tag, c.tile);
  pushBox(c, `alc_${spec.id}_jl`, axBox(ax, u0, y0 + 2, j0, u0 + 2, bodyTop, j1), tag, c.tile);
  pushBox(c, `alc_${spec.id}_jr`, axBox(ax, u1 - 2, y0 + 2, j0, u1, bodyTop, j1), tag, c.tile);
  if (u1 - u0 > 4 && bodyTop > y0 + 2) {
    pushBox(
      c,
      `alc_${spec.id}_bk`,
      axBox(ax, u0 + 2, y0 + 2, p0, u1 - 2, bodyTop, p1),
      tag,
      bTile,
      bLayer,
    );
  }
  if (y1 > bodyTop) {
    pushBox(c, `alc_${spec.id}_lt`, axBox(ax, u0 - 1, bodyTop, s0, u1 + 1, y1, s1), tag, c.tile);
  }
};

const emitProjectedAlcove = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  wallB: number,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
): void => {
  if (spec.alcove_kind === 'fireplace') {
    const projDepth = Math.min(10, Math.max(6, spec.depth_16 ?? 8));
    emitSculptedFireplaceAlcove(c, spec, ax, wallB, u0, u1, y0, y1, projDepth);
    return;
  }
  if (spec.alcove_kind === 'altar' || spec.alcove_kind === 'shrine') {
    const projDepth = Math.min(10, Math.max(7, spec.depth_16 ?? 8));
    emitSculptedAltarAlcove(c, spec, ax, wallB, u0, u1, y0, y1, projDepth);
    return;
  }
  const projDepth = Math.min(8, Math.max(6, spec.depth_16 ?? 6));
  const nicheY0 = (spec.y_offset_16 ?? 0) === 0 && y1 - y0 >= 2 * U ? y0 + 12 : y0;
  emitProjectedNiche(c, spec, ax, wallB, u0, u1, nicheY0, y1, projDepth);
};

export const emitAlcove = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  isCarvedIntoThickWall = true,
): void => {
  const geometry = resolveAlcoveGeometry(c.room, spec);
  if (!geometry) return;
  const { ax, wallB, u0, u1, y0, y1, depth } = geometry;
  if (!isCarvedIntoThickWall || depth <= 0) {
    emitProjectedAlcove(c, spec, ax, wallB, u0, u1, y0, y1);
    return;
  }
  for (const carve of alcoveCarveCells(geometry)) {
    c.carves.push(carve.pos);
    c.carveSpecs.push(carve);
  }
  const [d0, d1] =
    spec.wall === 'north' || spec.wall === 'west'
      ? [wallB * U + U - depth, (wallB + 1) * U]
      : [wallB * U, wallB * U + depth];
  const [bk0, bk1] = spec.wall === 'north' || spec.wall === 'west' ? [d0, d0 + 2] : [d1 - 2, d1];
  const [bTile, bLayer] = ALCOVE_TILE[spec.alcove_kind] ?? [c.tile, 'opaque'];
  const tag = `alcove_${spec.alcove_kind}`;
  pushBox(c, `alc_${spec.id}_bk`, axBox(ax, u0, y0, bk0, u1, y1, bk1), tag, bTile, bLayer);
  pushBox(c, `alc_${spec.id}_lt`, axBox(ax, u0 - 2, Math.max(y0, y1 - 3), d0, u1 + 2, y1, d1), tag);
};

const PARTITION_STYLE_PROPS: Record<PartitionStyle, readonly [string, SubVoxelBoxIR['layer']]> = {
  colonnade: ['', 'opaque'],
  sliding_shoji: ['plaster_white', 'translucent'],
  fusuma: ['', 'opaque'],
  glass_wall: ['glass', 'translucent'],
  booth: ['', 'opaque'],
  screen: ['', 'opaque'],
};

interface PartitionDoorway {
  readonly from: number;
  /** Exclusive end of the doorway intersected with the emitted partition span. */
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

/** Resolves the actual (clipped) doorway and sliding leaf geometry for emission and interaction. */
export const resolvePartitionGeometry = (
  room: InteriorRoomInput,
  spec: PartitionVolumeSpec,
): PartitionGeometry | null => {
  const span = resolvePartitionSpan(room, spec);
  if (!span) return null;
  const { doorAt, doorW } = resolvePartitionDoorway(spec);
  const doorFrom = Math.max(span[0], doorAt);
  const doorTo = Math.min(span[1] + 1, doorAt + doorW);
  const [fy, cy] = [(room.bounds_from[1] + 1) * U, room.bounds_to[1] * U];
  const fx = spec.at_pos * U + 7;
  if (!(doorFrom < doorTo)) return { span, fy, cy, fx, doorway: null };
  const sliding = spec.style === 'sliding_shoji' || spec.style === 'fusuma';
  const slideOff = Math.round(Math.max(0, Math.min(1, spec.open_ratio ?? 0.4)) * 10);
  const leafAt = (u: number): B6 => {
    const s0 = u * U + slideOff;
    return axBox(spec.axis === 'x', s0, fy, fx, s0 + 12, cy - 2, fx + 1.5);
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
    `pt_${spec.id}_s${u}`,
    doorway.slide.leafAt(u),
    `partition_door_${spec.style}`,
    'plaster_white',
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
        `pt_${spec.id}_c${u}`,
        axBox(ax, u0 + 5, fy, fx - 2, u0 + 11, cy, fx + 4),
        'partition_colonnade',
      );
    return;
  }
  const top = spec.style === 'booth' ? fy + 18 : spec.style === 'screen' ? fy + 24 : cy;
  const [pTile, pLayer] = PARTITION_STYLE_PROPS[spec.style];
  pushBox(
    c,
    `pt_${spec.id}_${u}`,
    axBox(ax, u0, fy, fx, u1, top, fx + 2),
    `partition_${spec.style}`,
    pTile || c.tile,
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
