/** Alcove and railing frames, and the carving of an alcove into its wall. */
import { type CardinalFacing, type IntVec3 } from '../../../project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveVolumeSpec,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from '../contract';
import { paintBox, partBoxes, type ProfilePaint } from './profileShell';
import type { InteriorProfile } from './contract';
import {
  axialBox,
  type BoxBounds6,
  projectInwardSpan,
  resolveWallFrame,
  type WallFrame,
} from './shellTypes';

export interface AlcoveCarveSpec {
  readonly pos: IntVec3;
  readonly wall: CardinalFacing;
  readonly depth_16: number;
}

export interface VolCtx {
  readonly room: InteriorRoomInput;
  readonly paint: ProfilePaint;
  /** Structural material of platforms, decks and pillars. */
  readonly tile: string;
  readonly boxes: SubVoxelBoxIR[];
  readonly carveSpecs: AlcoveCarveSpec[];
  readonly doorways: IntVec3[];
  readonly sunken: IntVec3[];
}

export type B6 = BoxBounds6;

const U = SUBVOXEL_UNITS_PER_BLOCK;

export const pushBox = (
  c: VolCtx,
  fixture: NonNullable<SubVoxelBoxIR['fixture']>,
  id: string,
  b: B6,
  tag: string,
  tile = c.tile,
  zone?: string,
): void => {
  c.boxes.push({
    id,
    from_16: [b[0], b[1], b[2]],
    to_16: [b[3], b[4], b[5]],
    fixture,
    collides: true,
    contactShade: fixture === 'pillar',
    lightSource: false,
    tile_id: tile,
    layer: 'opaque',
    semantic_tag: tag,
    ...(zone ? { zone_id: zone } : {}),
  });
};

/** Places a railing profile along the longer side of an edge strip [x0, z0, x1, z1]. */
export const emitRailing = (
  c: VolCtx,
  id: string,
  [x0, z0, x1, z1]: readonly [number, number, number, number],
  yBase: number,
  profile: InteriorProfile,
): void => {
  const alongX = x1 - x0 >= z1 - z0;
  const extent = alongX ? [x1 - x0, U, z1 - z0] : [z1 - z0, U, x1 - x0];
  for (const box of partBoxes(profile.parts, [extent[0]!, extent[1]!, extent[2]!])) {
    const [u0, y0, v0, u1, y1, v1] = box.at;
    const bounds: B6 = alongX
      ? [x0 + u0, yBase + y0, z0 + v0, x0 + u1, yBase + y1, z0 + v1]
      : [x0 + v0, yBase + y0, z0 + u0, x0 + v1, yBase + y1, z0 + u1];
    c.boxes.push(
      paintBox(box, bounds, c.paint, {
        id: `${id}_${box.key}`,
        tag: `railing_${profile.name}`,
        fixture: 'rail',
        solid: true,
      }),
    );
  }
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

interface AlcoveFrame {
  readonly u: number;
  readonly y: number;
  /** Inward offset of the frame's back from the wall face; negative inside the wall. */
  readonly v: number;
  readonly extent: readonly [number, number, number];
}

const placeAlcove = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  wall: WallFrame,
  parts: InteriorProfile['parts'],
  { u, y, v, extent }: AlcoveFrame,
): void => {
  const [bf, bt] = [c.room.bounds_from, c.room.bounds_to];
  const uMin = ((wall.alongX ? bf[0] : bf[2]) + 1) * U;
  const uMax = (wall.alongX ? bt[0] : bt[2]) * U;
  for (const box of partBoxes(parts, extent)) {
    const [u0, y0, v0, u1, y1, v1] = box.at;
    const [d0, d1] = projectInwardSpan(wall, v + v0, v + v1);
    const span = [Math.max(uMin - 2, u + u0), Math.min(uMax + 2, u + u1)] as const;
    const bounds = axialBox(wall.alongX, span[0], y + y0, d0, span[1], y + y1, d1);
    c.boxes.push(
      paintBox(box, bounds, c.paint, {
        id: `alc_${spec.id}_${box.key}`,
        tag: `alcove_${spec.profile.name}`,
        fixture: 'inset',
        solid: true,
      }),
    );
  }
};

/** A wall too thin to carve carries the alcove in front of it. */
const emitShallowAlcove = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  { frame, u0, u1, y0, y1 }: AlcoveGeometry,
): void => {
  const { shallow, depth, sill } = spec.profile;
  const lift = (spec.y_offset_16 ?? 0) === 0 && y1 - y0 >= 2 * U ? sill : 0;
  const [width, height] = [u1 - u0, y1 - y0 - lift];
  const [near, far] = depth ?? [4, 12];
  const reach = Math.min(far, Math.max(near, spec.depth_16 ?? 8));
  placeAlcove(c, spec, frame, shallow, {
    u: u0,
    y: y0 + lift,
    v: 0,
    extent: [width, height, reach],
  });
};

export const emitAlcove = (
  c: VolCtx,
  spec: AlcoveVolumeSpec,
  isCarvedIntoThickWall = true,
): void => {
  const geometry = resolveAlcoveGeometry(c.room, spec);
  if (!geometry) return;
  const { frame, u0, u1, y0, y1, depth } = geometry;
  if (!isCarvedIntoThickWall || depth <= 0) return emitShallowAlcove(c, spec, geometry);
  for (const carve of alcoveCarveCells(geometry)) c.carveSpecs.push(carve);
  placeAlcove(c, spec, frame, spec.profile.parts, {
    u: u0,
    y: y0,
    v: -depth,
    extent: [u1 - u0, y1 - y0, depth],
  });
};
