import { MinHeap } from '../../../math/minHeap';
import { type IntVec2, type IntVec3 } from '../../../project/structure/contract';
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  openingId,
  SUBVOXEL_UNITS_PER_BLOCK,
  type ClearanceBox,
  type CustomPropMount,
  type InteriorRoomInput,
  type StructureOpeningMeta,
} from '../contract';
import { DIRS4, OPPOSITE, OUTWARD } from '../spatial';
import { packCellKey } from '../tiles';
import {
  elevatedLevelKey,
  evaluateInteriorAccess,
  FacingIndex,
  propAccessY,
  storyAccessSurface,
  type InteriorAccessReport,
} from './facingSolver';
import {
  addOccupied,
  hasSpanSupport,
  isCellBlockedAt,
  isClearanceObstacle,
  isInsideBounds,
  isRaisedFloor,
  MAX_STEP_OVER_16,
  openingInwardCell,
  resolveZoneRect,
  STEP_TOLERANCE_B,
} from './occupancy';
import { boxCellRange16, walkingSurfaceY } from './propFootprint';
import {
  rectToFootprint,
  resolveMezzanineRect,
  resolvePlatformRect,
  type InteriorBounds,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
  type StructuralOccupancy,
  type ZoneFootprint,
} from './shellTypes';
import { mountBoxes } from './support';

const isWindow = (op: StructureOpeningMeta) => op.kind === 'window' || op.kind === 'bay_window';
const widthOf = (b: InteriorBounds) => Math.max(0, b.x1 - b.x0 + 1);
const cellIdx = (b: InteriorBounds, x: number, z: number) => (z - b.z0) * widthOf(b) + (x - b.x0);
const inZone = (z: ZoneFootprint, x: number, zz: number) =>
  x >= z.x0 && x <= z.x1 && zz >= z.z0 && zz <= z.z1;

/** Connected region id of a cell; 0 when the cell is impassable or outside the room. */
export const regionAt = (
  grid: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  x: number,
  z: number,
): number => (isInsideBounds(grid.bounds, x, z) ? grid.regions[cellIdx(grid.bounds, x, z)]! : 0);

/** Corridor cells reserved for walking before furniture is placed. */
export interface CirculationSpine {
  readonly spineCells: ReadonlySet<number>;
  readonly lockedMap: ReadonlyOccupiedMap;
}

const isSpinePassable = (s: StructuralOccupancy, x: number, z: number): boolean => {
  const b = s.bounds;
  if (!isInsideBounds(b, x, z)) return false;
  const k = packCellKey(x, z);
  return (
    !s.stairs.shaftCells.has(k) &&
    !s.unsupportedFloor.has(k) &&
    !isCellBlockedAt(s.solids, k, { y0: b.floorY, y1: b.floorY + MIN_VANILLA_HEADROOM_BLOCKS })
  );
};

const nearestPassable = (s: StructuralOccupancy, tx: number, tz: number): IntVec2 | null => {
  const b = s.bounds;
  let best: IntVec2 | null = null;
  let bestDist = Infinity;
  for (let z = b.z0; z <= b.z1; z += 1) {
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (!isSpinePassable(s, x, z)) continue;
      const d = Math.abs(x - tx) + Math.abs(z - tz);
      if (d < bestDist) [bestDist, best] = [d, [x, z]];
    }
  }
  return best;
};

const collectSpineAnchors = (room: InteriorRoomInput, s: StructuralOccupancy) => {
  const b = s.bounds;
  const center = nearestPassable(s, Math.floor((b.x0 + b.x1) / 2), Math.floor((b.z0 + b.z1) / 2));
  const terminals: IntVec2[] = [];
  const seen = new Set<number>();
  const push = (pt: IntVec2 | null) => {
    if (!pt) return;
    const k = packCellKey(pt[0], pt[1]);
    if (!seen.has(k)) {
      seen.add(k);
      terminals.push(pt);
    }
  };
  for (const op of room.openings) {
    if (isWindow(op) || op.from[1] > b.floorY + 1) continue;
    const [ix, , iz] = openingInwardCell(op);
    push(isSpinePassable(s, ix, iz) ? [ix, iz] : nearestPassable(s, ix, iz));
  }
  for (const st of room.stairs ?? []) {
    for (const cells of [st.entryCells, st.exitCells]) {
      const hit = cells.find((c) => c[1] === b.floorY && isInsideBounds(b, c[0], c[2]));
      if (hit) push([hit[0], hit[2]]);
    }
  }
  if (!terminals.length) {
    for (let z = b.z0; z <= b.z1 && !terminals.length; z += 1) {
      for (let x = b.x0; x <= b.x1; x += 1) {
        if (isSpinePassable(s, x, z)) {
          push([x, z]);
          break;
        }
      }
    }
  }
  return { center, terminals };
};

const collectDoorwayClear = (room: InteriorRoomInput, b: InteriorBounds, out: Set<number>) => {
  const add = (x: number, z: number) => {
    if (isInsideBounds(b, x, z)) out.add(packCellKey(x, z));
  };
  for (const op of room.openings) {
    if (isWindow(op) || op.from[1] > b.floorY + 1) continue;
    const [dx, dz] = OUTWARD[OPPOSITE[op.wall]];
    for (let z = op.from[2]; z <= op.to[2]; z += 1) {
      for (let x = op.from[0]; x <= op.to[0]; x += 1) {
        add(x + dx, z + dz);
        add(x + dx * 2, z + dz * 2);
      }
    }
  }
  for (const vol of room.volumes) {
    if (vol.kind !== 'partition') continue;
    for (let u = vol.doorway_at; u < vol.doorway_at + vol.doorway_width; u += 1) {
      for (const off of [-1, 0, 1]) {
        add(vol.axis === 'x' ? u : vol.at_pos + off, vol.axis === 'z' ? u : vol.at_pos + off);
      }
    }
  }
};

const buildSpineGrid = (room: InteriorRoomInput, s: StructuralOccupancy) => {
  const b = s.bounds;
  const platforms = new Set<number>();
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform') continue;
    const r = resolvePlatformRect(room, vol);
    for (let z = r.oz; z < r.oz + r.d; z += 1) {
      for (let x = r.ox; x < r.ox + r.w; x += 1) platforms.add(packCellKey(x, z));
    }
  }
  const w = widthOf(b);
  const h = Math.max(0, b.z1 - b.z0 + 1);
  const n = w * h;
  const flags = new Uint8Array(n);
  for (let z = b.z0; z <= b.z1; z += 1) {
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (!isSpinePassable(s, x, z)) continue;
      const wallBias = x === b.x0 || x === b.x1 || z === b.z0 || z === b.z1 ? 2 : 0;
      flags[(z - b.z0) * w + (x - b.x0)] =
        1 | wallBias | (platforms.has(packCellKey(x, z)) ? 4 : 0);
    }
  }
  return {
    b,
    w,
    h,
    flags,
    dist: new Float64Array(n),
    prev: new Int32Array(n),
    heap: new MinHeap(n),
  };
};

const traceSpine = (
  g: ReturnType<typeof buildSpineGrid>,
  from: IntVec2,
  to: IntVec2,
  out: Set<number>,
  skipFirst = false,
): void => {
  if (g.w <= 0 || g.h <= 0) return;
  const startIdx = cellIdx(g.b, from[0], from[1]);
  const goalIdx = cellIdx(g.b, to[0], to[1]);
  g.dist.fill(Infinity);
  g.prev.fill(-1);
  g.heap.clear();
  g.dist[startIdx] = 0;
  g.heap.push(startIdx, 0);
  while (g.heap.size > 0) {
    const curIdx = g.heap.popIndex();
    const curD = g.heap.lastPriority;
    if (curIdx === goalIdx) break;
    if (curD > g.dist[curIdx]!) continue;
    const [cx, cz] = [curIdx % g.w, (curIdx / g.w) | 0];
    for (const [dx, dz] of DIRS4) {
      const [nx, nz] = [cx + dx, cz + dz];
      if (nx < 0 || nx >= g.w || nz < 0 || nz >= g.h) continue;
      const nIdx = nz * g.w + nx;
      const f = g.flags[nIdx]!;
      if ((f & 1) === 0) continue;
      const nextD = curD + 10 + ((f >> 1) & 1) + (f & 4 ? 3 : 0);
      if (nextD < g.dist[nIdx]!) {
        g.dist[nIdx] = nextD;
        g.prev[nIdx] = curIdx;
        g.heap.push(nIdx, nextD);
      } else if (nextD === g.dist[nIdx]! && curIdx < g.prev[nIdx]!) {
        g.prev[nIdx] = curIdx;
      }
    }
  }
  if (g.prev[goalIdx] === -1 && startIdx !== goalIdx) return;
  for (let cur = goalIdx; cur !== -1 && !(skipFirst && cur === startIdx); cur = g.prev[cur]!) {
    out.add(packCellKey(g.b.x0 + (cur % g.w), g.b.z0 + ((cur / g.w) | 0)));
  }
};

/** Reserves weighted corridors between doorways, stair landings, and the room center. */
export const buildCirculationSpine = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
): CirculationSpine => {
  const b = s.bounds;
  const { center, terminals } = collectSpineAnchors(room, s);
  const singleDeadEnd = terminals.length === 1 && !(room.stairs ?? []).length;
  const spineCells = new Set<number>(s.stairs.landingCells);
  collectDoorwayClear(room, b, spineCells);
  const g = buildSpineGrid(room, s);
  if (center) for (const t of terminals) traceSpine(g, center, t, spineCells, singleDeadEnd);
  for (let i = 0; i + 1 < terminals.length; i += 1) {
    traceSpine(g, terminals[i]!, terminals[i + 1]!, spineCells);
  }
  const lockedMap: OccupiedMap = new Map();
  for (const k of spineCells) addOccupied(lockedMap, k, b.floorY, b.floorY + 2);
  for (const k of s.stairs.shaftCells) addOccupied(lockedMap, k, b.floorY, b.ceilY);
  return { spineCells, lockedMap };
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

const rasterizeLevelHeadroom = (
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
  clip: ZoneFootprint,
  surfaceAt: (idx: number) => number,
  groundLevel: boolean,
): Float64Array => {
  const b = s.bounds;
  const headroom = new Float64Array(widthOf(b) * Math.max(0, b.z1 - b.z0 + 1));
  for (let z = clip.z0; z <= clip.z1; z += 1) {
    for (let x = clip.x0; x <= clip.x1; x += 1) {
      const [idx, k] = [cellIdx(b, x, z), packCellKey(x, z)];
      const surfY = surfaceAt(idx);
      const blocked =
        !isInsideBounds(b, x, z) ||
        !hasSurfaceSupport(s, extra, x, surfY, z) ||
        (groundLevel && (s.partitionCells.has(k) || s.stairs.stepCells.has(k)));
      const spans = blocked ? undefined : s.gridSolids.get(k);
      const baseFree = blocked ? 0 : Math.max(0, b.ceilY - surfY);
      headroom[idx] = spans
        ? spans.reduce(
            (free, { y0, y1 }) => (y1 > surfY ? Math.min(free, Math.max(0, y0 - surfY)) : free),
            baseFree,
          )
        : baseFree;
    }
  }
  for (const box of boxes) {
    if (!isClearanceObstacle(box)) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    for (let z = Math.max(clip.z0, bz0); z <= Math.min(clip.z1, bz1); z += 1) {
      for (let x = Math.max(clip.x0, bx0); x <= Math.min(clip.x1, bx1); x += 1) {
        const i = cellIdx(b, x, z);
        const surface16 = surfaceAt(i) * SUBVOXEL_UNITS_PER_BLOCK;
        if (box.to_16[1] - surface16 <= MAX_STEP_OVER_16) continue;
        headroom[i] = Math.min(
          headroom[i]!,
          Math.max(0, (box.from_16[1] - surface16) / SUBVOXEL_UNITS_PER_BLOCK),
        );
      }
    }
  }
  return headroom;
};

const labelRegions = (
  b: InteriorBounds,
  headroom: Float64Array,
  surfaces?: Float64Array,
): Int32Array => {
  const regions = new Int32Array(headroom.length);
  const w = widthOf(b);
  let nextId = 1;
  for (let start = 0; start < headroom.length; start += 1) {
    if (regions[start] !== 0 || headroom[start]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
    const id = nextId++;
    const queue = [start];
    regions[start] = id;
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]!;
      const [x, z] = [b.x0 + (cur % w), b.z0 + Math.floor(cur / w)];
      for (const [dx, dz] of DIRS4) {
        if (!isInsideBounds(b, x + dx, z + dz)) continue;
        const next = cellIdx(b, x + dx, z + dz);
        if (regions[next] !== 0 || headroom[next]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
        if (surfaces && Math.abs(surfaces[next]! - surfaces[cur]!) > STEP_TOLERANCE_B) continue;
        regions[next] = id;
        queue.push(next);
      }
    }
  }
  return regions;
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

const resolveElevatedEntry = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  regions: Int32Array,
  y: number,
  zr: ZoneFootprint,
  zoneId?: string,
): number => {
  const g = { bounds: b, regions };
  let doorRegion: 0 | undefined;
  for (const door of room.openings) {
    if (isWindow(door) || Math.abs(door.from[1] - y) > 0.5) continue;
    const [x, , z] = openingInwardCell(door);
    if (!inZone(zr, x, z)) continue;
    const r = regionAt(g, x, z);
    if (r !== 0) return r;
    doorRegion = 0;
  }
  const landings = (room.stairs ?? [])
    .flatMap((st) => [...st.exitCells, ...st.entryCells])
    .filter(([cx, cy, cz]) => Math.abs(cy - y) <= 0.5 && inZone(zr, cx, cz));
  const stairRegion = landings.length
    ? (landings.map(([cx, , cz]) => regionAt(g, cx, cz)).find((id) => id !== 0) ?? 0)
    : undefined;
  if (stairRegion) return stairRegion;
  const mez = room.volumes.find(
    (v) =>
      v.kind === 'mezzanine' &&
      (zoneId ? v.id === zoneId : Math.abs(walkingSurfaceY(room, v) - y) <= 0.5),
  );
  if (mez?.kind === 'mezzanine' && mez.stair_at) {
    const deck = rectToFootprint(resolveMezzanineRect(room, mez));
    const [sx, sz] = mez.stair_at;
    if (inZone(deck, sx, sz)) return regionAt(g, sx, sz);
    for (const [dx, dz] of DIRS4) {
      if (inZone(deck, sx + dx, sz + dz)) {
        const r = regionAt(g, sx + dx, sz + dz);
        if (r !== 0) return r;
      }
    }
    return 0;
  }
  return doorRegion ?? stairRegion ?? largestRegionId(regions);
};

const buildElevatedReachable = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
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
    const regions = labelRegions(
      b,
      rasterizeLevelHeadroom(s, extra, boxes, zr, () => y, false),
    );
    const entry = resolveElevatedEntry(room, b, regions, y, zr, zoneId);
    const keys = new Set<number>();
    if (entry !== 0) {
      for (let z = zr.z0; z <= zr.z1; z += 1) {
        for (let x = zr.x0; x <= zr.x1; x += 1) {
          if (regions[cellIdx(b, x, z)] === entry) keys.add(packCellKey(x, z));
        }
      }
    }
    out.set(key, keys);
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

const openingBlocked = (op: StructureOpeningMeta, boxes: readonly ClearanceBox[]): boolean => {
  const window = isWindow(op);
  const [ix, , iz] = openingInwardCell(op);
  const bottomY16 = op.from[1] * SUBVOXEL_UNITS_PER_BLOCK + (window ? 6 : MAX_STEP_OVER_16);
  const topY16 = (op.to[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  return boxes.some((box) => {
    const permitted =
      box.fixture === 'trim' ||
      box.fixture === 'grate' ||
      box.fixture === 'curtain' ||
      (window ? box.layer === 'translucent' || box.fixture === 'pane' : box.fixture === 'door');
    if (permitted || box.to_16[1] <= bottomY16 || box.from_16[1] >= topY16) return false;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    if (bx0 <= op.to[0] && bx1 >= op.from[0] && bz0 <= op.to[2] && bz1 >= op.from[2]) return true;
    return (
      window &&
      box.fixture !== 'overhead' &&
      box.fixture !== 'truss' &&
      ix >= bx0 &&
      ix <= bx1 &&
      iz >= bz0 &&
      iz <= bz1
    );
  });
};

const computeHeadroomMetrics = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  headroom_b: Float64Array,
  clear_path_cells: readonly IntVec3[],
) => {
  const heightAt = ([x, , z]: IntVec3) =>
    isInsideBounds(b, x, z) ? headroom_b[cellIdx(b, x, z)]! : 0;
  let min = Number.POSITIVE_INFINITY;
  let comfortable = 0;
  for (const cell of clear_path_cells) {
    const h = heightAt(cell);
    min = Math.min(min, h);
    if (h >= 3) comfortable += 1;
  }
  for (const op of room.openings) {
    if (!isWindow(op)) min = Math.min(min, heightAt(openingInwardCell(op)));
  }
  for (const st of room.stairs ?? []) {
    for (const p of [...st.entryCells, ...st.exitCells]) {
      if (p[1] === b.floorY) min = Math.min(min, heightAt(p));
    }
  }
  for (const v of room.volumes) {
    if (v.kind === 'mezzanine' && v.stair_at) {
      min = Math.min(min, heightAt([v.stair_at[0], b.floorY, v.stair_at[1]]));
    }
  }
  return {
    min_headroom_b: Number.isFinite(min) ? min : 0,
    comfortable_headroom_ratio: comfortable / Math.max(1, clear_path_cells.length),
  };
};

const resolveGroundSupports = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  boxes: readonly ClearanceBox[],
) => {
  const b = s.bounds;
  const extra: OccupiedMap = new Map();
  for (const box of boxes) {
    if (!isRaisedFloor(box)) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    const top = box.to_16[1] / SUBVOXEL_UNITS_PER_BLOCK;
    for (let z = Math.max(b.z0, bz0); z <= Math.min(b.z1, bz1); z += 1) {
      for (let x = Math.max(b.x0, bx0); x <= Math.min(b.x1, bx1); x += 1) {
        addOccupied(
          extra,
          packCellKey(x, z),
          top - 1 / SUBVOXEL_UNITS_PER_BLOCK,
          top + 1 / SUBVOXEL_UNITS_PER_BLOCK,
        );
      }
    }
  }
  const surface_y_b = new Float64Array(widthOf(b) * Math.max(0, b.z1 - b.z0 + 1)).fill(b.floorY);
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform' && vol.kind !== 'sunken') continue;
    const rect = rectToFootprint(resolvePlatformRect(room, vol));
    const volY = walkingSurfaceY(room, vol);
    for (let z = Math.max(b.z0, rect.z0); z <= Math.min(b.z1, rect.z1); z += 1) {
      for (let x = Math.max(b.x0, rect.x0); x <= Math.min(b.x1, rect.x1); x += 1) {
        if (hasSurfaceSupport(s, extra, x, volY, z)) surface_y_b[cellIdx(b, x, z)] = volY;
      }
    }
  }
  return { extra, surface_y_b };
};

const resolveEntryRegion = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  regions: Int32Array,
): number => {
  const g = { bounds: b, regions };
  const entry = room.openings.find((o) => !isWindow(o));
  if (entry) {
    const [x, , z] = openingInwardCell(entry);
    return regionAt(g, x, z);
  }
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of [...st.exitCells, ...st.entryCells]) {
      const r = y === b.floorY ? regionAt(g, x, z) : 0;
      if (r !== 0) return r;
    }
  }
  return regions.find((id) => id !== 0) ?? 0;
};

export interface CirculationSnapshot
  extends
    Pick<
      StructuralOccupancy,
      'bounds' | 'partitionCells' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
    >,
    InteriorAccessReport {
  readonly regions: Int32Array;
  readonly headroom_b: Float64Array;
  readonly surface_y_b: Float64Array;
  readonly clear_path_cells: readonly IntVec3[];
  readonly reachable: ReadonlySet<number>;
  readonly elevated_reachable: ReadonlyMap<string, ReadonlySet<number>>;
  readonly propIndex: FacingIndex;
  readonly walkable_ratio: number;
  readonly min_headroom_b: number;
  readonly comfortable_headroom_ratio: number;
  readonly blocked_opening_count: number;
  readonly blocked_door_count: number;
  readonly blocked_door_ids: readonly string[];
  readonly blocked_seat_count: number;
  readonly blocked_stair_count: number;
  readonly passed: boolean;
}

/** Rasterizes and floods the final geometry, then seals its clearance verdict with the grid. */
export const buildCirculationSnapshot = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  boxes: readonly ClearanceBox[],
  mounts: readonly CustomPropMount[] = [],
): CirculationSnapshot => {
  const finalBoxes = mounts.length ? boxes.concat(mountBoxes(mounts)) : boxes;
  const { bounds: b, partitionCells, gridSolids, unsupportedFloor, floorSupports } = s;
  const envBase = { bounds: b, partitionCells, gridSolids, unsupportedFloor, floorSupports };
  const { extra, surface_y_b } = resolveGroundSupports(room, s, finalBoxes);
  const headroom_b = rasterizeLevelHeadroom(s, extra, finalBoxes, b, (i) => surface_y_b[i]!, true);
  const regions = labelRegions(b, headroom_b, surface_y_b);
  const entryRegion = resolveEntryRegion(room, b, regions);
  const w = widthOf(b);
  const clear_path_cells: IntVec3[] = [];
  if (entryRegion !== 0) {
    regions.forEach((id, i) => {
      if (id === entryRegion) {
        clear_path_cells.push([b.x0 + (i % w), b.floorY, b.z0 + Math.floor(i / w)]);
      }
    });
  }
  const reachable = new Set(clear_path_cells.map(([x, , z]) => packCellKey(x, z)));
  const elevated_reachable = buildElevatedReachable(room, s, extra, finalBoxes);
  const doors: string[] = [];
  let windows = 0;
  for (const [idx, op] of room.openings.entries()) {
    const blocked = openingBlocked(op, finalBoxes);
    if (isWindow(op)) {
      if (blocked) windows += 1;
    } else {
      const [x, , z] = openingInwardCell(op);
      if (blocked || !reachable.has(packCellKey(x, z))) doors.push(openingId(op, idx));
    }
  }
  const blockedOpenings = doors.length + windows;
  const blockedStairs = room.volumes.filter(
    (v) =>
      v.kind === 'mezzanine' &&
      v.stair_at !== undefined &&
      (!reachable.has(packCellKey(...v.stair_at)) ||
        !elevated_reachable.get(elevatedLevelKey(walkingSurfaceY(room, v), v.id))?.size),
  ).length;
  const propIndex = new FacingIndex(room.props);
  const access = evaluateInteriorAccess({
    env: { room, ...envBase },
    props: room.props ?? [],
    index: propIndex,
    reachable,
    surface_y_b,
    elevated_reachable,
  });
  const blockedSeats =
    access.blocked_seat_ids.length +
    access.blocked_station_ids.length +
    access.blocked_story_ids.length;
  const headroom = computeHeadroomMetrics(room, b, headroom_b, clear_path_cells);
  let interiorCells = w * Math.max(0, b.z1 - b.z0 + 1);
  if (b.shape === 'octagon') {
    interiorCells = 0;
    for (let z = b.z0; z <= b.z1; z += 1) {
      for (let x = b.x0; x <= b.x1; x += 1) if (isInsideBounds(b, x, z)) interiorCells += 1;
    }
  }
  return {
    ...envBase,
    regions,
    headroom_b,
    surface_y_b,
    clear_path_cells,
    reachable,
    elevated_reachable,
    propIndex,
    walkable_ratio: clear_path_cells.length / Math.max(1, interiorCells),
    ...headroom,
    blocked_opening_count: blockedOpenings,
    blocked_door_count: doors.length,
    blocked_door_ids: doors,
    ...access,
    blocked_seat_count: blockedSeats,
    blocked_stair_count: blockedStairs,
    passed:
      blockedOpenings === 0 &&
      blockedSeats === 0 &&
      blockedStairs === 0 &&
      headroom.min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS &&
      clear_path_cells.length > 0,
  };
};
