import { boxCellRange16, walkingSurfaceY } from './propFootprint';
import { DIRS4, OPPOSITE, OUTWARD } from '../spatial';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type ClearanceBox,
  type CustomPropMount,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  MIN_VANILLA_HEADROOM_BLOCKS,
  type PartitionVolumeSpec,
} from '../contract';
import {
  elevatedLevelKey,
  evaluateInteriorAccess,
  FacingIndex,
  type InteriorAccessReport,
  propAccessY,
  storyAccessSurface,
} from './facingSolver';
import { mountBoxes } from './support';
import {
  type OccupiedMap,
  type ReadonlyOccupiedMap,
  rectToFootprint,
  resolveMezzanineRect,
  resolvePlatformRect,
  type ZoneFootprint,
  type InteriorBounds,
  type StructuralOccupancy,
} from './shellTypes';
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
import { MinHeap } from '../../../math/minHeap';
import { type IntVec2, type IntVec3 } from '../../../project/structure/contract';
import { packCellKey } from '../tiles';

const isWindowOpening = (op: InteriorOpeningSpan): boolean =>
  op.kind === 'window' || op.kind === 'bay_window';

const boundsWidth = (b: InteriorBounds): number => Math.max(0, b.x1 - b.x0 + 1);

const boundsDepth = (b: InteriorBounds): number => Math.max(0, b.z1 - b.z0 + 1);

const cellIndex = (b: InteriorBounds, x: number, z: number): number =>
  (z - b.z0) * boundsWidth(b) + (x - b.x0);

const inZoneRect = (zr: ZoneFootprint, x: number, z: number): boolean =>
  x >= zr.x0 && x <= zr.x1 && z >= zr.z0 && z <= zr.z1;

/** Connected region id of a cell; 0 when the cell is impassable or outside the room. */
export const regionAt = (
  grid: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  x: number,
  z: number,
): number => (isInsideBounds(grid.bounds, x, z) ? grid.regions[cellIndex(grid.bounds, x, z)]! : 0);

/** Corridor cells reserved for walking before furniture is placed. */
export interface CirculationSpine {
  readonly spineCells: ReadonlySet<number>;
  readonly lockedMap: ReadonlyOccupiedMap;
}

/** Final walkability and clearance verdict for one room, rasterized and validated together. */

const addOpeningClear = (op: InteriorOpeningSpan, b: InteriorBounds, out: Set<number>): void => {
  if (isWindowOpening(op) || op.from[1] > b.floorY + 1) return;
  const [dx, dz] = OUTWARD[OPPOSITE[op.wall]];
  for (let z = op.from[2]; z <= op.to[2]; z += 1) {
    for (let x = op.from[0]; x <= op.to[0]; x += 1) {
      for (const dist of [1, 2]) {
        if (isInsideBounds(b, x + dx * dist, z + dz * dist))
          out.add(packCellKey(x + dx * dist, z + dz * dist));
      }
    }
  }
};

const addPartitionDoorClear = (
  vol: PartitionVolumeSpec,
  b: InteriorBounds,
  out: Set<number>,
): void => {
  for (let u = vol.doorway_at; u < vol.doorway_at + vol.doorway_width; u += 1) {
    for (const off of [-1, 0, 1]) {
      const x = vol.axis === 'x' ? u : vol.at_pos + off;
      const z = vol.axis === 'z' ? u : vol.at_pos + off;
      if (isInsideBounds(b, x, z)) out.add(packCellKey(x, z));
    }
  }
};

const isSpinePassable = (structure: StructuralOccupancy, x: number, z: number): boolean => {
  const { bounds: b, solids, unsupportedFloor, stairs } = structure;
  if (!isInsideBounds(b, x, z)) return false;
  const k = packCellKey(x, z);
  return (
    !stairs.shaftCells.has(k) &&
    !unsupportedFloor.has(k) &&
    !isCellBlockedAt(solids, k, { y0: b.floorY, y1: b.floorY + MIN_VANILLA_HEADROOM_BLOCKS })
  );
};

const nearestPassable = (
  structure: StructuralOccupancy,
  tx: number,
  tz: number,
): IntVec2 | null => {
  const b = structure.bounds;
  let best: IntVec2 | null = null;
  let bestDist = Infinity;
  for (let z = b.z0; z <= b.z1; z += 1) {
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (!isSpinePassable(structure, x, z)) continue;
      const d = Math.abs(x - tx) + Math.abs(z - tz);
      if (d < bestDist) {
        bestDist = d;
        best = [x, z];
      }
    }
  }
  return best;
};

interface SpineDijkstraGrid {
  readonly b: InteriorBounds;
  readonly w: number;
  readonly h: number;
  readonly flags: Uint8Array;
  readonly dist: Float64Array;
  readonly prev: Int32Array;
  readonly heap: MinHeap;
}

const collectPlatformCells = (room: InteriorRoomInput): ReadonlySet<number> => {
  const platforms = new Set<number>();
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform') continue;
    const r = resolvePlatformRect(room, vol);
    for (let z = r.oz; z < r.oz + r.d; z += 1)
      for (let x = r.ox; x < r.ox + r.w; x += 1) platforms.add(packCellKey(x, z));
  }
  return platforms;
};

const buildSpineGrid = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): SpineDijkstraGrid => {
  const b = structure.bounds;
  const platforms = collectPlatformCells(room);
  const [w, h] = [boundsWidth(b), boundsDepth(b)];
  const n = w * h;
  const flags = new Uint8Array(n);
  for (let z = b.z0; z <= b.z1; z += 1) {
    const row = (z - b.z0) * w;
    for (let x = b.x0; x <= b.x1; x += 1) {
      if (!isSpinePassable(structure, x, z)) continue;
      const wallBias = x === b.x0 || x === b.x1 || z === b.z0 || z === b.z1 ? 2 : 0;
      flags[row + (x - b.x0)] = 1 | wallBias | (platforms.has(packCellKey(x, z)) ? 4 : 0);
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

const relaxSpineNeighbors = (g: SpineDijkstraGrid, curIdx: number, curD: number): void => {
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
};

const traceShortestSpinePath = (
  g: SpineDijkstraGrid,
  from: IntVec2,
  to: IntVec2,
): readonly IntVec2[] => {
  if (g.w <= 0 || g.h <= 0) return [];
  const startIdx = cellIndex(g.b, from[0], from[1]);
  const goalIdx = cellIndex(g.b, to[0], to[1]);
  g.dist.fill(Infinity);
  g.prev.fill(-1);
  g.heap.clear();
  g.dist[startIdx] = 0;
  g.heap.push(startIdx, 0);
  while (g.heap.size > 0) {
    const curIdx = g.heap.popIndex();
    const curD = g.heap.lastPriority;
    if (curIdx === goalIdx) break;
    if (curD <= g.dist[curIdx]!) relaxSpineNeighbors(g, curIdx, curD);
  }
  if (g.prev[goalIdx] === -1 && startIdx !== goalIdx) return [];
  const path: IntVec2[] = [];
  for (let cur = goalIdx; cur !== -1; cur = g.prev[cur]!) {
    path.push([g.b.x0 + (cur % g.w), g.b.z0 + ((cur / g.w) | 0)]);
  }
  return path.reverse();
};

const firstPassable = (structure: StructuralOccupancy): IntVec2 | null => {
  const b = structure.bounds;
  for (let z = b.z0; z <= b.z1; z += 1)
    for (let x = b.x0; x <= b.x1; x += 1) if (isSpinePassable(structure, x, z)) return [x, z];
  return null;
};

const stairAnchor = (cells: readonly IntVec3[], b: InteriorBounds): IntVec2 | null => {
  const hit = cells.find((c) => c[1] === b.floorY && isInsideBounds(b, c[0], c[2]));
  return hit ? [hit[0], hit[2]] : null;
};

const collectSpineAnchors = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): { readonly center: IntVec2 | null; readonly terminals: readonly IntVec2[] } => {
  const b = structure.bounds;
  const center = nearestPassable(
    structure,
    Math.floor((b.x0 + b.x1) / 2),
    Math.floor((b.z0 + b.z1) / 2),
  );
  const terminals: IntVec2[] = [];
  const seen = new Set<number>();
  const push = (pt: IntVec2 | null): void => {
    if (!pt) return;
    const k = packCellKey(pt[0], pt[1]);
    if (seen.has(k)) return;
    seen.add(k);
    terminals.push(pt);
  };
  for (const op of room.openings) {
    if (isWindowOpening(op) || op.from[1] > b.floorY + 1) continue;
    const [ix, , iz] = openingInwardCell(op);
    push(isSpinePassable(structure, ix, iz) ? [ix, iz] : nearestPassable(structure, ix, iz));
  }
  for (const st of room.stairs ?? []) {
    push(stairAnchor(st.entry_cells, b));
    push(stairAnchor(st.exit_cells, b));
  }
  if (terminals.length === 0) push(firstPassable(structure));
  return { center, terminals };
};

const collectDoorwayClear = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  out: Set<number>,
): void => {
  for (const op of room.openings) addOpeningClear(op, b, out);
  for (const vol of room.volumes) {
    if (vol.kind === 'partition') addPartitionDoorClear(vol, b, out);
  }
};

/** Reserves weighted corridors between doorways, stair landings, and the room center. */
export const buildCirculationSpine = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): CirculationSpine => {
  const b = structure.bounds;
  const { shaftCells, landingCells } = structure.stairs;
  const { center, terminals } = collectSpineAnchors(room, structure);
  const singleDeadEnd = terminals.length === 1 && (room.stairs ?? []).length === 0;
  const spineCells = new Set<number>(landingCells);
  collectDoorwayClear(room, b, spineCells);
  const grid = buildSpineGrid(room, structure);
  const addPath = (path: readonly IntVec2[]): void => {
    for (const [px, pz] of path) spineCells.add(packCellKey(px, pz));
  };
  if (center) {
    for (const t of terminals) {
      const path = traceShortestSpinePath(grid, center, t);
      addPath(singleDeadEnd ? path.slice(1) : path);
    }
  }
  for (let i = 0; i + 1 < terminals.length; i += 1) {
    addPath(traceShortestSpinePath(grid, terminals[i]!, terminals[i + 1]!));
  }
  const lockedMap: OccupiedMap = new Map();
  for (const k of spineCells) addOccupied(lockedMap, k, b.floorY, b.floorY + 2);
  for (const k of shaftCells) addOccupied(lockedMap, k, b.floorY, b.ceilY);
  return { spineCells, lockedMap };
};

const collectBoxFloorSupports = (
  boxes: readonly ClearanceBox[],
  b: InteriorBounds,
): OccupiedMap => {
  const out: OccupiedMap = new Map();
  for (const box of boxes) {
    if (!isRaisedFloor(box)) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    const top = box.to_16[1] / SUBVOXEL_UNITS_PER_BLOCK;
    for (let z = Math.max(b.z0, bz0); z <= Math.min(b.z1, bz1); z += 1)
      for (let x = Math.max(b.x0, bx0); x <= Math.min(b.x1, bx1); x += 1)
        addOccupied(
          out,
          packCellKey(x, z),
          top - 1 / SUBVOXEL_UNITS_PER_BLOCK,
          top + 1 / SUBVOXEL_UNITS_PER_BLOCK,
        );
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

const rasterizeBoxesInto = (
  boxes: readonly ClearanceBox[],
  b: InteriorBounds,
  headroom: Float64Array,
  surfaceAt: (idx: number) => number,
  clip: ZoneFootprint,
): void => {
  for (const box of boxes) {
    if (!isClearanceObstacle(box)) continue;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    for (let z = Math.max(clip.z0, bz0); z <= Math.min(clip.z1, bz1); z += 1)
      for (let x = Math.max(clip.x0, bx0); x <= Math.min(clip.x1, bx1); x += 1) {
        const i = cellIndex(b, x, z);
        const surface16 = surfaceAt(i) * SUBVOXEL_UNITS_PER_BLOCK;
        if (box.to_16[1] - surface16 <= MAX_STEP_OVER_16) continue;
        headroom[i] = Math.min(
          headroom[i]!,
          Math.max(0, (box.from_16[1] - surface16) / SUBVOXEL_UNITS_PER_BLOCK),
        );
      }
  }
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
  const headroom = new Float64Array(boundsWidth(b) * boundsDepth(b));
  for (let z = clip.z0; z <= clip.z1; z += 1)
    for (let x = clip.x0; x <= clip.x1; x += 1) {
      const [idx, k] = [cellIndex(b, x, z), packCellKey(x, z)];
      const surfY = surfaceAt(idx);
      const blocked =
        !isInsideBounds(b, x, z) ||
        !hasSurfaceSupport(s, extra, x, surfY, z) ||
        (groundLevel && (s.partitionCells.has(k) || s.stairs.stepCells.has(k)));
      headroom[idx] = blocked
        ? 0
        : rasterizeCellSolids(s.gridSolids.get(k), surfY, Math.max(0, b.ceilY - surfY));
    }
  rasterizeBoxesInto(boxes, b, headroom, surfaceAt, clip);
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
    for (const [dx, dz] of DIRS4) {
      if (!isInsideBounds(b, x + dx, z + dz)) continue;
      const next = cellIndex(b, x + dx, z + dz);
      if (regions[next] !== 0 || headroom[next]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
      if (surfaces && Math.abs(surfaces[next]! - surfaces[cur]!) > STEP_TOLERANCE_B) continue;
      regions[next] = id;
      queue.push(next);
    }
  }
};

const labelRegions = (
  b: InteriorBounds,
  headroom: Float64Array,
  surfaces?: Float64Array,
): Int32Array => {
  const regions = new Int32Array(headroom.length);
  let nextId = 1;
  for (let start = 0; start < headroom.length; start += 1) {
    if (regions[start] !== 0 || headroom[start]! < MIN_VANILLA_HEADROOM_BLOCKS) continue;
    floodRegion(b, headroom, regions, start, nextId++, surfaces);
  }
  return regions;
};

const resolveElevatedDoorRegion = (
  room: InteriorRoomInput,
  g: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  y: number,
  zr: ZoneFootprint,
): number | undefined => {
  let blocked: 0 | undefined;
  for (const door of room.openings) {
    if (isWindowOpening(door) || Math.abs(door.from[1] - y) > 0.5) continue;
    const [x, , z] = openingInwardCell(door);
    if (!inZoneRect(zr, x, z)) continue;
    const r = regionAt(g, x, z);
    if (r !== 0) return r;
    blocked = 0;
  }
  return blocked;
};

const resolveMezzanineStairRegion = (
  room: InteriorRoomInput,
  g: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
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
  for (const [dx, dz] of DIRS4) {
    if (!inZoneRect(deck, sx + dx, sz + dz)) continue;
    const r = regionAt(g, sx + dx, sz + dz);
    if (r !== 0) return r;
  }
  return 0;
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

const resolveElevatedEntryRegion = (
  room: InteriorRoomInput,
  g: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
  y: number,
  zr: ZoneFootprint,
  zoneId?: string,
): number => {
  const doorRegion = resolveElevatedDoorRegion(room, g, y, zr);
  if (doorRegion) return doorRegion;
  const landings = (room.stairs ?? [])
    .flatMap((st) => [...st.exit_cells, ...st.entry_cells])
    .filter(([cx, cy, cz]) => Math.abs(cy - y) <= 0.5 && inZoneRect(zr, cx, cz));
  const stairRegion =
    landings.length > 0
      ? (landings.map(([cx, , cz]) => regionAt(g, cx, cz)).find((id) => id !== 0) ?? 0)
      : undefined;
  if (stairRegion) return stairRegion;
  return (
    resolveMezzanineStairRegion(room, g, y, zoneId) ??
    doorRegion ??
    stairRegion ??
    largestRegionId(g.regions)
  );
};

const collectElevatedLevel = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
  y: number,
  zoneId?: string,
): ReadonlySet<number> => {
  const b = s.bounds;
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
  const entry = resolveElevatedEntryRegion(room, { bounds: b, regions }, y, zr, zoneId);
  const keys = new Set<number>();
  if (entry === 0) return keys;
  for (let z = zr.z0; z <= zr.z1; z += 1)
    for (let x = zr.x0; x <= zr.x1; x += 1)
      if (regions[cellIndex(b, x, z)] === entry) keys.add(packCellKey(x, z));
  return keys;
};

const buildElevatedReachable = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
): ReadonlyMap<string, ReadonlySet<number>> => {
  const out = new Map<string, ReadonlySet<number>>();
  const visit = (y: number, zoneId?: string): void => {
    if (Math.abs(y - s.bounds.floorY) <= STEP_TOLERANCE_B) return;
    const key = elevatedLevelKey(y, zoneId);
    if (!out.has(key)) out.set(key, collectElevatedLevel(room, s, extra, boxes, y, zoneId));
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

const resolveEntryRegion = (
  room: InteriorRoomInput,
  grid: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
): number => {
  const entry = room.openings.find((o) => !isWindowOpening(o));
  if (entry) {
    const [x, , z] = openingInwardCell(entry);
    return regionAt(grid, x, z);
  }
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of [...st.exit_cells, ...st.entry_cells]) {
      const region = y === grid.bounds.floorY ? regionAt(grid, x, z) : 0;
      if (region !== 0) return region;
    }
  }
  return grid.regions.find((id) => id !== 0) ?? 0;
};

const openingBlocked = (op: InteriorOpeningSpan, boxes: readonly ClearanceBox[]): boolean => {
  const window = isWindowOpening(op);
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
    if (!window || box.fixture === 'overhead' || box.fixture === 'truss') return false;
    return ix >= bx0 && ix <= bx1 && iz >= bz0 && iz <= bz1;
  });
};

const computeClearanceHeadroom = (
  room: InteriorRoomInput,
  b: InteriorBounds,
  headroom_b: Float64Array,
  clear_path_cells: readonly IntVec3[],
) => {
  const heightAt = ([x, , z]: IntVec3): number =>
    isInsideBounds(b, x, z) ? headroom_b[cellIndex(b, x, z)]! : 0;
  let min = Number.POSITIVE_INFINITY;
  let comfortable = 0;
  for (const cell of clear_path_cells) {
    const h = heightAt(cell);
    min = Math.min(min, h);
    if (h >= 3) comfortable += 1;
  }
  const required: IntVec3[] = [
    ...room.openings.filter((op) => !isWindowOpening(op)).map(openingInwardCell),
    ...(room.stairs ?? []).flatMap((s) =>
      [...s.entry_cells, ...s.exit_cells].filter((p) => p[1] === b.floorY),
    ),
    ...room.volumes.flatMap((v): readonly IntVec3[] =>
      v.kind === 'mezzanine' && v.stair_at ? [[v.stair_at[0], b.floorY, v.stair_at[1]]] : [],
    ),
  ];
  for (const cell of required) min = Math.min(min, heightAt(cell));
  return {
    min_headroom_b: Number.isFinite(min) ? min : 0,
    comfortable_headroom_ratio: comfortable / Math.max(1, clear_path_cells.length),
  };
};

const countInteriorCells = (b: InteriorBounds): number => {
  if (b.shape !== 'octagon') return boundsWidth(b) * boundsDepth(b);
  let count = 0;
  for (let z = b.z0; z <= b.z1; z += 1)
    for (let x = b.x0; x <= b.x1; x += 1) if (isInsideBounds(b, x, z)) count += 1;
  return count;
};

const resolveGroundSurfaces = (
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

const countBlockedOpenings = (
  openings: readonly InteriorOpeningSpan[],
  reachable: ReadonlySet<number>,
  finalBoxes: readonly ClearanceBox[],
) => {
  const doors: string[] = [];
  let windows = 0;
  for (const op of openings) {
    const blocked = openingBlocked(op, finalBoxes);
    if (isWindowOpening(op)) {
      if (blocked) windows += 1;
    } else {
      const [x, , z] = openingInwardCell(op);
      if (blocked || !reachable.has(packCellKey(x, z))) doors.push(op.id);
    }
  }
  return { doors, windows };
};

/** Rasterizes and floods the final geometry, then seals its clearance verdict with the grid. */
export const buildCirculationSnapshot = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  boxes: readonly ClearanceBox[],
  mounts: readonly CustomPropMount[] = [],
): CirculationSnapshot => {
  const finalBoxes = mounts.length ? boxes.concat(mountBoxes(mounts)) : boxes;
  const { bounds: b, partitionCells } = structure;
  const extraSupports = collectBoxFloorSupports(finalBoxes, b);
  const surface_y_b = resolveGroundSurfaces(room, structure, extraSupports);
  const headroom_b = rasterizeLevelHeadroom(
    structure,
    extraSupports,
    finalBoxes,
    b,
    (i) => surface_y_b[i]!,
    true,
  );
  const regions = labelRegions(b, headroom_b, surface_y_b);
  const entryRegion = resolveEntryRegion(room, { bounds: b, regions });
  const w = boundsWidth(b);
  const clear_path_cells: IntVec3[] = [];
  if (entryRegion !== 0) {
    regions.forEach((id, i) => {
      if (id === entryRegion)
        clear_path_cells.push([b.x0 + (i % w), b.floorY, b.z0 + Math.floor(i / w)]);
    });
  }
  const reachable = new Set(clear_path_cells.map(([x, , z]) => packCellKey(x, z)));
  const elevated_reachable = buildElevatedReachable(room, structure, extraSupports, finalBoxes);
  const propIndex = new FacingIndex(room.props);
  const { doors, windows } = countBlockedOpenings(room.openings, reachable, finalBoxes);
  const blockedOpenings = doors.length + windows;
  const blockedStairs = room.volumes.filter(
    (v) =>
      v.kind === 'mezzanine' &&
      v.stair_at !== undefined &&
      (!reachable.has(packCellKey(...v.stair_at)) ||
        !elevated_reachable.get(elevatedLevelKey(walkingSurfaceY(room, v), v.id))?.size),
  ).length;
  const access = evaluateInteriorAccess({
    env: {
      room,
      bounds: b,
      partitionCells,
      gridSolids: structure.gridSolids,
      unsupportedFloor: structure.unsupportedFloor,
      floorSupports: structure.floorSupports,
    },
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
  const headroom = computeClearanceHeadroom(room, b, headroom_b, clear_path_cells);
  return {
    bounds: b,
    partitionCells,
    gridSolids: structure.gridSolids,
    unsupportedFloor: structure.unsupportedFloor,
    floorSupports: structure.floorSupports,
    regions,
    headroom_b,
    surface_y_b,
    clear_path_cells,
    reachable,
    elevated_reachable,
    propIndex,
    walkable_ratio: clear_path_cells.length / Math.max(1, countInteriorCells(b)),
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
