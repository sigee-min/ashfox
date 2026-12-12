import { MAX_STEP_HEIGHT } from '../meta/blockPhysics';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from './contract';
import {
  MAX_STEP_OVER_16,
  isInsideBounds,
  isNonWalkObstacle,
  type InteriorBounds,
  type StructuralOccupancy,
} from './occupancy';
import { elevatedLevelKey, propAccessY, storyAccessSurface, walkingSurfaceY } from './facingAccess';
import { packCellKey } from '../tiles/voxelKey';
import {
  DIRS_4,
  addOccupied,
  boxCellRange16,
  openingInwardCell,
  rectToFootprint,
  resolveMezzanineRect,
  resolvePlatformRect,
  resolveZoneRect,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
  type ZoneFootprint,
} from './zoneRect';

interface RegionGrid {
  readonly bounds: InteriorBounds;
  readonly regions: Int32Array;
}

export const boundsWidth = (b: InteriorBounds): number => Math.max(0, b.x1 - b.x0 + 1);
export const boundsDepth = (b: InteriorBounds): number => Math.max(0, b.z1 - b.z0 + 1);
export const cellIndex = (b: InteriorBounds, x: number, z: number): number =>
  (z - b.z0) * boundsWidth(b) + (x - b.x0);

const U = SUBVOXEL_UNITS_PER_BLOCK;
const FLOOR_SURFACE_TAGS: ReadonlySet<string> = new Set([
  'volume_platform',
  'volume_sunken',
  'volume_mezzanine',
]);
const STEP_TOLERANCE_B = MAX_STEP_HEIGHT + 1 / U;

const isWindow = (op: InteriorOpeningSpan): boolean =>
  op.kind === 'window' || op.kind === 'bay_window';

/** Decorative trim is not a clearance obstacle; a raised deck's actual soffit is. */
const isClearanceObstacle = (box: SubVoxelBoxIR): boolean => {
  const tag = box.semantic_tag ?? '';
  return tag === 'volume_mezzanine' || !isNonWalkObstacle(tag);
};

const hasSpanSupport = (s: ReadonlyOccupiedMap, key: number, y: number): boolean =>
  s.get(key)?.some(({ y0, y1 }) => y >= y0 && y <= y1) ?? false;

export const collectBoxFloorSupports = (
  boxes: readonly SubVoxelBoxIR[],
  b: InteriorBounds,
): OccupiedMap => {
  const out: OccupiedMap = new Map();
  for (const box of boxes) {
    if (!FLOOR_SURFACE_TAGS.has(box.semantic_tag ?? '')) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    const top = box.to_16[1] / U;
    for (let z = Math.max(b.z0, bz0); z <= Math.min(b.z1, bz1); z += 1)
      for (let x = Math.max(b.x0, bx0); x <= Math.min(b.x1, bx1); x += 1)
        addOccupied(out, packCellKey(x, z), top - 1 / U, top + 1 / U);
  }
  return out;
};

const hasSurfaceSupport = (
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  x: number,
  y: number,
  z: number,
): boolean => {
  const k = packCellKey(x, z);
  return Math.abs(y - s.bounds.floorY) <= 1e-3
    ? !s.unsupportedFloor.has(k)
    : hasSpanSupport(s.floorSupports, k, y) || hasSpanSupport(extra, k, y);
};

export const resolveGroundSurfaces = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
): Float64Array => {
  const b = s.bounds;
  const surfaces = new Float64Array(boundsWidth(b) * boundsDepth(b)).fill(b.floorY);
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform' && vol.kind !== 'sunken') continue;
    const rect = rectToFootprint(resolvePlatformRect(room, vol));
    const volY = walkingSurfaceY(room, vol);
    for (let z = Math.max(b.z0, rect.z0); z <= Math.min(b.z1, rect.z1); z += 1)
      for (let x = Math.max(b.x0, rect.x0); x <= Math.min(b.x1, rect.x1); x += 1)
        if (hasSurfaceSupport(s, extra, x, volY, z)) surfaces[cellIndex(b, x, z)] = volY;
  }
  return surfaces;
};

/** Retains actual free height, including sub-threshold clearance of impassable cells. */
const rasterizeBox = (
  box: SubVoxelBoxIR,
  b: InteriorBounds,
  headroom: Float64Array,
  surfaceAt: (idx: number) => number,
  clip: ZoneFootprint,
): void => {
  if (!isClearanceObstacle(box)) return;
  const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
  for (let z = Math.max(clip.z0, bz0); z <= Math.min(clip.z1, bz1); z += 1)
    for (let x = Math.max(clip.x0, bx0); x <= Math.min(clip.x1, bx1); x += 1) {
      const i = cellIndex(b, x, z);
      const surface16 = surfaceAt(i) * U;
      if (box.to_16[1] - surface16 <= MAX_STEP_OVER_16) continue;
      headroom[i] = Math.min(headroom[i]!, Math.max(0, (box.from_16[1] - surface16) / U));
    }
};

const rasterizeCellSolids = (
  spans: readonly { readonly y0: number; readonly y1: number }[] | undefined,
  surfaceY: number,
  current: number,
): number =>
  spans
    ? spans.reduce(
        (free, { y0, y1 }) => (y1 > surfaceY ? Math.min(free, Math.max(0, y0 - surfaceY)) : free),
        current,
      )
    : current;

export const rasterizeHeadroom = (
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly SubVoxelBoxIR[],
  surfaces: Float64Array,
): Float64Array => {
  const b = s.bounds;
  const headroom = surfaces.map((y) => Math.max(0, b.ceilY - y));
  for (const box of boxes) rasterizeBox(box, b, headroom, (i) => surfaces[i]!, b);
  for (let z = b.z0; z <= b.z1; z += 1)
    for (let x = b.x0; x <= b.x1; x += 1) {
      const [idx, k] = [cellIndex(b, x, z), packCellKey(x, z)];
      const surfY = surfaces[idx]!;
      const blocked =
        !isInsideBounds(b, x, z) ||
        !hasSurfaceSupport(s, extra, x, surfY, z) ||
        s.partitionCells.has(k) ||
        s.stairs.stepCells.has(k);
      headroom[idx] = blocked ? 0 : rasterizeCellSolids(s.gridSolids.get(k), surfY, headroom[idx]!);
    }
  return headroom;
};

const floodRegion = (
  b: InteriorBounds,
  headroom: Float64Array,
  regions: Int32Array,
  start: number,
  id: number,
  surfaces?: Float64Array,
): void => {
  const w = boundsWidth(b);
  const queue = [start];
  regions[start] = id;
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    const [x, z] = [b.x0 + (cur % w), b.z0 + Math.floor(cur / w)];
    for (const [dx, dz] of DIRS_4) {
      if (!isInsideBounds(b, x + dx, z + dz)) continue;
      const next = cellIndex(b, x + dx, z + dz);
      if (regions[next] !== 0 || headroom[next]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
      if (surfaces && Math.abs(surfaces[next]! - surfaces[cur]!) > STEP_TOLERANCE_B) continue;
      regions[next] = id;
      queue.push(next);
    }
  }
};

export const labelRegions = (
  b: InteriorBounds,
  headroom: Float64Array,
  surfaces?: Float64Array,
): Int32Array => {
  const regions = new Int32Array(headroom.length);
  let nextId = 1;
  for (let i = 0; i < headroom.length; i += 1) {
    if (regions[i] !== 0 || headroom[i]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
    floodRegion(b, headroom, regions, i, nextId, surfaces);
    nextId += 1;
  }
  return regions;
};

/** Connected region id of a cell; 0 when the cell is impassable or outside the room. */
export const regionAt = (grid: RegionGrid, x: number, z: number): number =>
  isInsideBounds(grid.bounds, x, z) ? grid.regions[cellIndex(grid.bounds, x, z)]! : 0;

const inZoneRect = (zr: ZoneFootprint, x: number, z: number): boolean =>
  x >= zr.x0 && x <= zr.x1 && z >= zr.z0 && z <= zr.z1;

const rasterizeElevatedHeadroom = (
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly SubVoxelBoxIR[],
  y: number,
  zr: ZoneFootprint,
): Float64Array => {
  const b = s.bounds;
  const headroom = new Float64Array(boundsWidth(b) * boundsDepth(b));
  const baseFree = Math.max(0, b.ceilY - y);
  for (let z = zr.z0; z <= zr.z1; z += 1)
    for (let x = zr.x0; x <= zr.x1; x += 1)
      if (isInsideBounds(b, x, z) && hasSurfaceSupport(s, extra, x, y, z))
        headroom[cellIndex(b, x, z)] = rasterizeCellSolids(
          s.gridSolids.get(packCellKey(x, z)),
          y,
          baseFree,
        );
  for (const box of boxes) rasterizeBox(box, b, headroom, () => y, zr);
  return headroom;
};

const largestRegionId = (regions: Int32Array): number => {
  const counts = new Map<number, number>();
  let [bestId, bestCount] = [0, 0];
  for (const id of regions) {
    if (id === 0) continue;
    const next = (counts.get(id) ?? 0) + 1;
    counts.set(id, next);
    if (next > bestCount || (next === bestCount && id < bestId)) [bestId, bestCount] = [id, next];
  }
  return bestId;
};

const resolveRoomStairLanding = (
  room: InteriorRoomInput,
  g: RegionGrid,
  y: number,
  zr: ZoneFootprint,
) => {
  const landings = (room.stairs ?? [])
    .flatMap((st) => [...st.exit_cells, ...st.entry_cells])
    .filter(([cx, cy, cz]) => Math.abs(cy - y) <= 0.5 && inZoneRect(zr, cx, cz));
  if (landings.length === 0) return undefined;
  return landings.map(([cx, , cz]) => regionAt(g, cx, cz)).find((id) => id !== 0) ?? 0;
};

const resolveMezzanineStairRegion = (
  room: InteriorRoomInput,
  g: RegionGrid,
  y: number,
  zoneId?: string,
): number | undefined => {
  const mez = room.volumes.find(
    (v) =>
      v.kind === 'mezzanine' &&
      (zoneId ? v.id === zoneId : Math.abs(walkingSurfaceY(room, v) - y) <= 0.5),
  );
  if (mez?.kind !== 'mezzanine' || !mez.stair_at) return undefined;
  const deck = rectToFootprint(resolveMezzanineRect(room, mez));
  const [sx, sz] = mez.stair_at;
  if (inZoneRect(deck, sx, sz)) return regionAt(g, sx, sz);
  for (const [dx, dz] of DIRS_4) {
    const [x, z] = [sx + dx, sz + dz];
    if (!inZoneRect(deck, x, z)) continue;
    const region = regionAt(g, x, z);
    if (region !== 0) return region;
  }
  return 0;
};

const resolveElevatedDoorRegion = (
  room: InteriorRoomInput,
  g: RegionGrid,
  y: number,
  zr: ZoneFootprint,
): number | undefined => {
  let blocked: 0 | undefined;
  for (const door of room.openings) {
    if (isWindow(door) || Math.abs(door.from[1] - y) > 0.5) continue;
    const [x, , z] = openingInwardCell(door);
    if (!inZoneRect(zr, x, z)) continue;
    const region = regionAt(g, x, z);
    if (region !== 0) return region;
    blocked = 0;
  }
  return blocked;
};

const resolveElevatedEntryRegion = (
  room: InteriorRoomInput,
  g: RegionGrid,
  y: number,
  zr: ZoneFootprint,
  zoneId?: string,
): number => {
  const doorRegion = resolveElevatedDoorRegion(room, g, y, zr);
  if (doorRegion) return doorRegion;
  const stairRegion = resolveRoomStairLanding(room, g, y, zr);
  if (stairRegion) return stairRegion;
  // A configured entrance with no usable landing yields 0 and suppresses the fallback.
  return (
    resolveMezzanineStairRegion(room, g, y, zoneId) ??
    doorRegion ??
    stairRegion ??
    largestRegionId(g.regions)
  );
};

const collectZoneRegionKeys = (
  b: InteriorBounds,
  regions: Int32Array,
  entry: number,
  zr: ZoneFootprint,
): ReadonlySet<number> => {
  const keys = new Set<number>();
  if (entry === 0) return keys;
  for (let z = zr.z0; z <= zr.z1; z += 1)
    for (let x = zr.x0; x <= zr.x1; x += 1)
      if (regions[cellIndex(b, x, z)] === entry) keys.add(packCellKey(x, z));
  return keys;
};

/** Precomputes final-geometry reachable cells for all elevated levels in the room. */
export const buildElevatedReachable = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly SubVoxelBoxIR[],
): ReadonlyMap<string, ReadonlySet<number>> => {
  const b = s.bounds;
  const out = new Map<string, ReadonlySet<number>>();
  const visit = (y: number, zoneId?: string): void => {
    if (Math.abs(y - b.floorY) <= STEP_TOLERANCE_B) return;
    const key = elevatedLevelKey(y, zoneId);
    if (out.has(key)) return;
    const raw = zoneId ? resolveZoneRect(room, zoneId) : b;
    const zr = {
      x0: Math.max(b.x0, raw.x0),
      x1: Math.min(b.x1, raw.x1),
      z0: Math.max(b.z0, raw.z0),
      z1: Math.min(b.z1, raw.z1),
    };
    const regions = labelRegions(b, rasterizeElevatedHeadroom(s, extra, boxes, y, zr));
    const entry = resolveElevatedEntryRegion(room, { bounds: b, regions }, y, zr, zoneId);
    out.set(key, collectZoneRegionKeys(b, regions, entry, zr));
  };
  for (const v of room.volumes) {
    if (v.kind !== 'mezzanine') continue;
    const y = walkingSurfaceY(room, v);
    visit(y, v.id);
    visit(y);
  }
  for (const p of room.props ?? []) {
    visit(p.at[1], p.zone_id);
    visit(propAccessY(room, p), p.zone_id);
  }
  for (const story of room.stories ?? []) {
    const { y, zoneId } = storyAccessSurface(room, story.on_target);
    visit(y, zoneId);
  }
  return out;
};
