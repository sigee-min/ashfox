import type { WorldCompiledLane } from '../contract';
import { distToPolyline2d } from '../landUse';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { CIVIL_REGIME_PROFILES, URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';
import { buildingRoleProfile } from './roles';

export const STONE_SURFACE = surfaceIndexOf('stone');
export const COBBLE_SURFACE = surfaceIndexOf('cobble');
export const GRAVEL_SURFACE = surfaceIndexOf('gravel');
export const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const CONCRETE_SURFACE = surfaceIndexOf('concrete');

const isUrbanSurface = (surface: number): boolean =>
  surface === ASPHALT_SURFACE ||
  surface === CONCRETE_SURFACE ||
  surface >= URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;

/**
 * The border laid against a paved surface: always the other stone, so a kerb or gutter reads as its
 * own course instead of dissolving into the street.
 */
export const borderSurfaceOf = (surface: number): number => {
  if (isUrbanSurface(surface)) return URBAN_ROAD_SURFACE_CODES.curbStone;
  if (surface === STONE_SURFACE) return COBBLE_SURFACE;
  if (surface === COBBLE_SURFACE) return STONE_SURFACE;
  return surface === GRAVEL_SURFACE ? surfaceIndexOf('dirt') : GRAVEL_SURFACE;
};

/** What the square itself is paved with. */
export const plazaSurface = (village: PlannedVillage): number => {
  if (village.regime === 'modern_urban') return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  return village.regime === 'rural' ? GRAVEL_SURFACE : STONE_SURFACE;
};

/** Yards that live off a worn path rather than a paved approach. */
const PATH_YARDS: ReadonlySet<string> = new Set(['cottage', 'farm']);

/** What a street, or the path from one door, is paved with. */
export const laneSurfaceOf = (
  village: Pick<PlannedVillage, 'regime' | 'entries'>,
  lane: Pick<WorldCompiledLane, 'rank' | 'targetAlias'>,
): number => {
  const prof = CIVIL_REGIME_PROFILES[village.regime];
  if (lane.targetAlias === undefined) {
    return surfaceIndexOf(lane.rank === 'avenue' ? prof.avenueSurface : prof.streetSurface);
  }
  if (village.regime === 'modern_urban') return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  const entry = village.entries.find((e) => e.placement.alias === lane.targetAlias);
  return PATH_YARDS.has(buildingRoleProfile(entry?.placement.role).yard)
    ? GRAVEL_SURFACE
    : STONE_SURFACE;
};

/** Share of the plaza radius laid as one patterned floor, inside its kerb ring. */
export const PLAZA_CORE = 0.86;
/** Cobbles worn around the centerpiece, and the eight courses that drain the square outward. */
const CENTER_APRON_M = 2.3;
const DRAIN_HALF_M = 0.55;

/** True where a paved square changes course: around its centerpiece and along its drains. */
export const isPlazaCobble = (village: PlannedVillage, dx: number, dz: number): boolean => {
  const dist = Math.hypot(dx, dz);
  if (village.center === 'none' || village.regime === 'modern_urban') return false;
  if (dist <= CENTER_APRON_M) return true;
  const turn = Math.atan2(dx, dz) - (village.mainAxisDeg * Math.PI) / 180;
  const eighth = Math.PI / 4;
  const off = turn - Math.round(turn / eighth) * eighth;
  return Math.abs(Math.sin(off)) * dist <= DRAIN_HALF_M;
};

type LanePoint = WorldCompiledLane['points'][number];
type LaneSegment = readonly [LanePoint, LanePoint];

interface RepaveCell {
  readonly bounds: WorldBox;
  readonly samples: Map<string, Xz>;
  readonly segments: LaneSegment[];
}

const addRepaveSample = (
  cells: Map<number, RepaveCell>,
  idx: number,
  x: number,
  z: number,
): void => {
  let cell = cells.get(idx);
  if (!cell) {
    cell = { bounds: [x, x, z, z], samples: new Map(), segments: [] };
    cells.set(idx, cell);
  }
  cell.samples.set(`${x},${z}`, [x, z]);
  expandWorldBox(cell.bounds, x, z, 0);
};

const collectRepaveCells = (
  points: readonly LanePoint[],
  reach: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): Map<number, RepaveCell> => {
  const cells = new Map<number, RepaveCell>();
  for (const [px, , pz] of points) {
    for (let dz = -reach; dz <= reach; dz += env.cellSize) {
      for (let dx = -reach; dx <= reach; dx += env.cellSize) {
        const idx = gridCellIndex(env, px + dx, pz + dz);
        if (buildingsMask[idx] || env.roadMask[idx]! < 0.9 || env.roadSurface[idx] === surface) {
          continue;
        }
        addRepaveSample(cells, idx, px + dx, pz + dz);
      }
    }
  }
  return cells;
};

const intervalGap = (minA: number, maxA: number, minB: number, maxB: number): number =>
  Math.max(0, minA - maxB, minB - maxA);

const spanReachesSamples = (
  [[ax, , az], [bx, , bz]]: LaneSegment,
  [minX, maxX, minZ, maxZ]: WorldBox,
  radius: number,
): boolean => {
  const gapX = intervalGap(minX, maxX, Math.min(ax, bx), Math.max(ax, bx));
  const gapZ = intervalGap(minZ, maxZ, Math.min(az, bz), Math.max(az, bz));
  // First reject by the distance between the two bounding boxes. This also rejects
  // corner misses where one raster cell contains many distinct vertex-relative samples.
  if (Math.hypot(gapX, gapZ) > radius) return false;
  const dx = bx - ax;
  const dz = bz - az;
  const midX = (minX + maxX) * 0.5;
  const midZ = (minZ + maxZ) * 0.5;
  const extent = ((maxX - minX) * Math.abs(dz) + (maxZ - minZ) * Math.abs(dx)) * 0.5;
  // A diagonal span's normal gives a tighter lower bound inside its axis-aligned box.
  return Math.abs((midX - ax) * dz - (midZ - az) * dx) <= extent + radius * Math.hypot(dx, dz);
};

const indexRepaveSpan = (
  span: LaneSegment,
  segment: LaneSegment,
  radius: number,
  env: VillageTerrainEnv,
  cells: ReadonlyMap<number, RepaveCell>,
): void => {
  const [[ax, , az], [bx, , bz]] = span;
  const first = gridCellIndex(env, Math.min(ax, bx) - radius, Math.min(az, bz) - radius);
  const last = gridCellIndex(env, Math.max(ax, bx) + radius, Math.max(az, bz) + radius);
  const minX = first % env.gridSize;
  const maxX = last % env.gridSize;
  for (let row = first - minX; row <= last - maxX; row += env.gridSize) {
    for (let x = minX; x <= maxX; x += 1) {
      const cell = cells.get(row + x);
      if (!cell || cell.segments.at(-1) === segment) continue;
      if (spanReachesSamples(span, cell.bounds, radius)) cell.segments.push(segment);
    }
  }
};

const indexRepaveSegment = (
  segment: LaneSegment,
  halfWidth: number,
  env: VillageTerrainEnv,
  cells: ReadonlyMap<number, RepaveCell>,
): void => {
  const [[ax, , az], [bx, , bz]] = segment;
  const vx = bx - ax;
  const vz = bz - az;
  // Visit local raster bounds along long diagonals. Test coverage against the unsplit segment.
  const stride = Math.max(env.cellSize, halfWidth);
  const parts = Math.max(1, Math.ceil(Math.max(Math.abs(vx), Math.abs(vz)) / stride));
  const scale = Math.max(halfWidth, Math.abs(ax), Math.abs(az), Math.abs(bx), Math.abs(bz));
  // Pad the broad phase for rounding in interpolation and grid conversion.
  const radius = halfWidth + 8 * Number.EPSILON * scale;
  let start = segment[0];
  for (let part = 1; part <= parts; part += 1) {
    const t = part / parts;
    const end: LanePoint = [ax + vx * t, 0, az + vz * t];
    indexRepaveSpan([start, end], segment, radius, env, cells);
    start = end;
  }
};

const repaveCellIsCovered = (cell: RepaveCell, halfWidth: number): boolean => {
  // Rounding can collapse positions with different coverage into one raster cell.
  // Keep the cell if any original sample lies within reach of a local segment.
  for (const [x, z] of cell.samples.values()) {
    for (const segment of cell.segments) {
      if (distToPolyline2d(x, z, segment) <= halfWidth) return true;
    }
  }
  return false;
};

const repaveLane = (
  lane: WorldCompiledLane,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const { points } = lane;
  if (points.length === 0) return;
  const halfWidth = lane.width * 0.5;
  const cells = collectRepaveCells(points, Math.ceil(halfWidth), surface, env, buildingsMask);
  if (cells.size === 0) return;
  const seenSegments = new Set<string>();
  for (let i = Math.min(1, points.length - 1); i < points.length; i += 1) {
    const a = points[Math.max(0, i - 1)]!;
    const b = points[i]!;
    // Retain endpoint order because the distance projection uses the original start.
    const key = `${a[0]},${a[2]},${b[0]},${b[2]}`;
    if (seenSegments.has(key)) continue;
    seenSegments.add(key);
    indexRepaveSegment([a, b], halfWidth, env, cells);
  }
  for (const [idx, cell] of cells) {
    if (repaveCellIsCovered(cell, halfWidth)) env.roadSurface[idx] = surface;
  }
};

/** Lays the square's pattern over every street and road that crosses it. */
export const repavePlaza = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  if (village.center === 'none') return;
  const [cx, cz] = village.plazaCenter;
  const reach = Math.floor(village.plazaRadius * PLAZA_CORE);
  const surface = plazaSurface(village);
  for (let dz = -reach; dz <= reach; dz += env.cellSize) {
    for (let dx = -reach; dx <= reach; dx += env.cellSize) {
      const idx = gridCellIndex(env, cx + dx, cz + dz);
      if (Math.hypot(dx, dz) > reach || buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] = isPlazaCobble(village, dx, dz) ? borderSurfaceOf(surface) : surface;
    }
  }
};

export interface UrbanIntersection {
  readonly node: StreetNode;
  readonly boxHalf: number;
  readonly branches: readonly { readonly edge: StreetEdge; readonly dir: Xz }[];
}

const edgeOutgoingDir = (edge: StreetEdge, fromStart: boolean): Xz | null => {
  const pts = edge.points;
  if (pts.length < 2) return null;
  const a = fromStart ? pts[0]! : pts[pts.length - 1]!;
  const b = fromStart ? pts[1]! : pts[pts.length - 2]!;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return len > 1e-4 ? [(b[0] - a[0]) / len, (b[1] - a[1]) / len] : null;
};

export const collectUrbanIntersections = (
  village: PlannedVillage,
): readonly UrbanIntersection[] => {
  const byNode = new Map<string, { edge: StreetEdge; dir: Xz }[]>();
  for (const edge of village.streetGraph.edges) {
    const startDir = edgeOutgoingDir(edge, true);
    if (startDir) {
      const list = byNode.get(edge.fromId) ?? [];
      list.push({ edge, dir: startDir });
      byNode.set(edge.fromId, list);
    }
    const endDir = edgeOutgoingDir(edge, false);
    if (endDir) {
      const list = byNode.get(edge.toId) ?? [];
      list.push({ edge, dir: endDir });
      byNode.set(edge.toId, list);
    }
  }
  const out: UrbanIntersection[] = [];
  for (const node of village.streetGraph.nodes) {
    const branches = byNode.get(node.id) ?? [];
    if (branches.length < 2) continue;
    const isCorner =
      branches.length === 2 &&
      Math.abs(
        branches[0]!.dir[0] * branches[1]!.dir[0] + branches[0]!.dir[1] * branches[1]!.dir[1],
      ) < 0.85;
    if (branches.length < 3 && !isCorner && node.kind !== 'plaza') continue;
    const maxW = Math.max(...branches.map((b) => b.edge.width));
    out.push({ node, boxHalf: maxW * 0.5 + 0.5, branches });
  }
  return out;
};

const ROADWAY_MASK = 0.85;

interface PavingGridBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

type WorldBox = [minX: number, maxX: number, minZ: number, maxZ: number];

interface RoadwaySnapshot {
  readonly indices: readonly number[];
  readonly masks: readonly number[];
  readonly surfaces: readonly number[];
}

const expandWorldBox = (box: WorldBox, x: number, z: number, radius: number): void => {
  const r = Math.max(0, radius);
  if (x - r < box[0]) box[0] = x - r;
  if (x + r > box[1]) box[1] = x + r;
  if (z - r < box[2]) box[2] = z - r;
  if (z + r > box[3]) box[3] = z + r;
};

const expandUrbanCrosswalkBounds = (box: WorldBox, village: PlannedVillage): void => {
  if (village.regime !== 'modern_urban') return;
  for (const ix of collectUrbanIntersections(village)) {
    const maxCrosswalkHalfW = Math.max(1.2, ix.boxHalf - 0.85);
    expandWorldBox(
      box,
      ix.node.pos[0],
      ix.node.pos[1],
      Math.hypot(ix.boxHalf + 2.2, maxCrosswalkHalfW),
    );
  }
};

const settlementPavingBounds = (
  env: VillageTerrainEnv,
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
): PavingGridBounds | null => {
  if (env.gridSize <= 0) return null;
  const box: WorldBox = [Infinity, -Infinity, Infinity, -Infinity];
  expandWorldBox(box, village.plazaCenter[0], village.plazaCenter[1], village.plazaRadius + 2.0);
  for (const lane of lanes) {
    const reach = Math.max(Math.ceil(lane.width * 0.5), lane.width * 0.5 + 0.1 * env.cellSize);
    for (const [px, , pz] of lane.points) expandWorldBox(box, px, pz, reach);
  }
  for (const entry of village.entries) {
    const p = entry.placement;
    const halfLat = Math.min(2.4, Math.max(1.4, p.footprint[0] * 0.3));
    const depthEnd = p.footprint[1] * 0.5 + 3.2;
    expandWorldBox(box, p.position[0], p.position[2], Math.hypot(depthEnd + 0.75, halfLat + 0.75));
  }
  expandUrbanCrosswalkBounds(box, village);
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  return {
    minX: Math.max(0, Math.min(maxG, Math.floor((box[0] + half) / env.cellSize) - 1)),
    maxX: Math.max(0, Math.min(maxG, Math.ceil((box[1] + half) / env.cellSize) + 1)),
    minZ: Math.max(0, Math.min(maxG, Math.floor((box[2] + half) / env.cellSize) - 1)),
    maxZ: Math.max(0, Math.min(maxG, Math.ceil((box[3] + half) / env.cellSize) + 1)),
  };
};

const captureRoadwayCells = (env: VillageTerrainEnv, bounds: PavingGridBounds): RoadwaySnapshot => {
  const indices: number[] = [];
  const masks: number[] = [];
  const surfaces: number[] = [];
  for (let gz = bounds.minZ; gz <= bounds.maxZ; gz += 1) {
    const row = gz * env.gridSize;
    for (let gx = bounds.minX; gx <= bounds.maxX; gx += 1) {
      const idx = row + gx;
      const maskVal = env.roadMask[idx]!;
      if (maskVal < ROADWAY_MASK) continue;
      indices.push(idx);
      masks.push(maskVal);
      surfaces.push(env.roadSurface[idx]!);
    }
  }
  return { indices, masks, surfaces };
};

const restoreRoadwayCells = (
  env: VillageTerrainEnv,
  snapshot: RoadwaySnapshot,
  lock?: Uint8Array,
): void => {
  const { indices, masks, surfaces } = snapshot;
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    if (lock && !lock[idx]) continue;
    env.roadSurface[idx] = surfaces[i]!;
    if (lock) env.roadMask[idx] = masks[i]!;
  }
};

/**
 * Remembers already-paved cells within a settlement's clipped grid footprint so village paving
 * laid up to a through road stops at its edge without cloning full-world buffers.
 */
export const keepRoadway = (
  env: VillageTerrainEnv,
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
): { readonly restore: (lock?: Uint8Array) => void } => {
  const bounds = settlementPavingBounds(env, village, lanes);
  if (!bounds) return { restore: () => undefined };
  const snapshot = captureRoadwayCells(env, bounds);
  return {
    restore: (lock) => restoreRoadwayCells(env, snapshot, lock),
  };
};

const isNearIntersection = (
  wx: number,
  wz: number,
  intersections: readonly UrbanIntersection[],
): boolean =>
  intersections.some(
    (ix) => Math.hypot(wx - ix.node.pos[0], wz - ix.node.pos[1]) <= ix.boxHalf + 2.6,
  );

const stampUrbanLaneCenter = (
  lane: WorldCompiledLane,
  intersections: readonly UrbanIntersection[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  let arcLen = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const dashedCode =
      Math.abs(b[0] - a[0]) > Math.abs(b[2] - a[2])
        ? URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX
        : URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;
    const steps = Math.max(1, Math.ceil(segLen / 0.5));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const [wx, wz] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
      const dist = arcLen + segLen * t;
      if (isNearIntersection(wx, wz, intersections)) continue;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] =
        Math.floor(dist) % 14 === 7 ? URBAN_ROAD_SURFACE_CODES.manholeCover : dashedCode;
    }
    arcLen += segLen;
  }
};

const stampCrosswalkBranch = (
  ix: UrbanIntersection,
  edge: StreetEdge,
  dir: Xz,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const [ux, uz] = dir;
  const [px, pz] = [-uz, ux];
  const crosswalkCode =
    Math.abs(ux) > Math.abs(uz)
      ? URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX
      : URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
  const halfW = Math.max(1.2, edge.width * 0.5 - 0.35);
  for (let along = ix.boxHalf; along <= ix.boxHalf + 2.2; along += 0.5) {
    for (let across = -halfW; across <= halfW; across += 0.5) {
      const wx = ix.node.pos[0] + ux * along + px * across;
      const wz = ix.node.pos[1] + uz * along + pz * across;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] = crosswalkCode;
    }
  }
};

const stampUrbanCrosswalks = (
  intersections: readonly UrbanIntersection[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  for (const ix of intersections) {
    for (const { edge, dir } of ix.branches) {
      stampCrosswalkBranch(ix, edge, dir, env, buildingsMask);
    }
  }
};

/** Stamps dashed lane markings, manholes, and intersection crosswalks for `modern_urban` streets. */
export const stampModernUrbanRoadMarkings = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  if (village.regime !== 'modern_urban') return;
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const intersections = collectUrbanIntersections(village);
  for (const lane of streets) stampUrbanLaneCenter(lane, intersections, env, buildingsMask);
  stampUrbanCrosswalks(intersections, env, buildingsMask);
};

/**
 * Door paths stop at the street's edge and side streets at the avenue's, whatever was laid last.
 */
export const repaveStreetOrder = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const order = [...streets].sort(
    (a, b) => Number(a.rank === 'avenue') - Number(b.rank === 'avenue'),
  );
  for (const lane of order) repaveLane(lane, laneSurfaceOf(village, lane), env, buildingsMask);
  stampModernUrbanRoadMarkings(village, lanes, env, buildingsMask);
};
