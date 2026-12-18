import { paintPaving, rasterizePavingSegment } from './urbanCurb';
import { roadSurfaceAt, streetSection } from '../roadSurface';
import {
  urbanJunctions,
  JUNCTION_PAD,
  type UrbanJunctions,
  type UrbanIntersection,
} from './junctions';
import type { WorldCompiledLane } from '../contract';
import {
  gridCellIndex,
  type BuildingMask,
  type RoadCoreLock,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';
import { distToPolyline2d } from '../landUse';
import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from '../roadSurface';
import { siteProfile } from './roles';

export const STONE_SURFACE = surfaceIndexOf('stone');
export const COBBLE_SURFACE = surfaceIndexOf('cobble');
export const GRAVEL_SURFACE = surfaceIndexOf('gravel');
export const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const isUrbanSurface = (surface: number): boolean =>
  roadSurfaceAt(surface).slope.profile === 'modern';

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
  if (village.theme.features.sidewalks) return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  return surfaceIndexOf(village.theme.plaza);
};

/** Yards that live off a worn path rather than a paved approach. */
const PATH_YARDS: ReadonlySet<string> = new Set(['cottage', 'farm']);

export const laneSurfaceOf = (
  village: Pick<PlannedVillage, 'theme'>,
  lane: Pick<WorldCompiledLane, 'rank' | 'width'>,
): number => {
  return streetSection(village.theme, lane).code;
};

export const doorSurfaceOf = (
  village: Pick<PlannedVillage, 'theme'>,
  entry: PlannedVillage['entries'][number] | undefined,
): number => {
  if (village.theme.features.sidewalks) return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  return PATH_YARDS.has(siteProfile(entry?.placement.building).yard)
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
  if (village.center === 'none' || village.theme.features.sidewalks) return false;
  if (dist <= CENTER_APRON_M) return true;
  const turn = Math.atan2(dx, dz) - (village.mainAxisDeg * Math.PI) / 180;
  const eighth = Math.PI / 4;
  const off = turn - Math.round(turn / eighth) * eighth;
  return Math.abs(Math.sin(off)) * dist <= DRAIN_HALF_M;
};

/** Lays the square's pattern over every street and road that crosses it. */
export const repavePlaza = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  if (village.center === 'none') return;
  const [cx, cz] = village.plazaCenter;
  const reach = Math.floor(village.plazaRadius * PLAZA_CORE);
  const surface = plazaSurface(village);
  for (let dz = -reach; dz <= reach; dz += env.cellSize) {
    for (let dx = -reach; dx <= reach; dx += env.cellSize) {
      const idx = gridCellIndex(env, cx + dx, cz + dz);
      if (Math.hypot(dx, dz) > reach || buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      paintPaving(env, idx, isPlazaCobble(village, dx, dz) ? borderSurfaceOf(surface) : surface);
    }
  }
};

const isRepaveTarget = (
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  idx: number,
  surface: number,
): boolean =>
  !buildingsMask[idx] &&
  env.roadMask[idx]! >= 0.9 &&
  (env.roadSurface[idx] !== surface ||
    Boolean(env.roadTiles?.[idx]) ||
    env.curbProfile?.cells[idx] !== undefined);

const recordRepaveSample = (
  cells: Map<number, (readonly [number, number])[]>,
  seen: Map<number, Set<string>>,
  idx: number,
  x: number,
  z: number,
): void => {
  const key = `${x},${z}`;
  let set = seen.get(idx);
  if (!set) {
    set = new Set();
    seen.set(idx, set);
  }
  if (set.has(key)) return;
  set.add(key);
  const list = cells.get(idx);
  if (list) list.push([x, z]);
  else cells.set(idx, [[x, z]]);
};

const collectRepaveCells = (
  points: readonly WorldCompiledLane['points'][number][],
  reach: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): Map<number, (readonly [number, number])[]> => {
  const cells = new Map<number, (readonly [number, number])[]>();
  const seen = new Map<number, Set<string>>();
  for (const [px, , pz] of points) {
    for (let dz = -reach; dz <= reach; dz += env.cellSize) {
      for (let dx = -reach; dx <= reach; dx += env.cellSize) {
        const idx = gridCellIndex(env, px + dx, pz + dz);
        if (isRepaveTarget(env, buildingsMask, idx, surface))
          recordRepaveSample(cells, seen, idx, px + dx, pz + dz);
      }
    }
  }
  return cells;
};

const repaveSpan = (
  sx: number,
  sz: number,
  ex: number,
  ez: number,
  radius: number,
  seg: readonly [WorldCompiledLane['points'][number], WorldCompiledLane['points'][number]],
  halfWidth: number,
  surface: number,
  env: VillageTerrainEnv,
  cells: Map<number, (readonly [number, number])[]>,
): void => {
  const first = gridCellIndex(env, Math.min(sx, ex) - radius, Math.min(sz, ez) - radius);
  const last = gridCellIndex(env, Math.max(sx, ex) + radius, Math.max(sz, ez) + radius);
  const minX = first % env.gridSize;
  const maxX = last % env.gridSize;
  for (let row = first - minX; row <= last - maxX; row += env.gridSize) {
    for (let x = minX; x <= maxX; x += 1) {
      const idx = row + x;
      const samples = cells.get(idx);
      if (!samples || !samples.some(([px, pz]) => distToPolyline2d(px, pz, seg) <= halfWidth))
        continue;
      paintPaving(env, idx, surface);
      cells.delete(idx);
    }
  }
};

const repaveLane = (
  lane: WorldCompiledLane,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  const { points } = lane;
  if (points.length === 0) return;
  const halfWidth = lane.width * 0.5;
  const cells = collectRepaveCells(points, Math.ceil(halfWidth), surface, env, buildingsMask);
  const stride = Math.max(env.cellSize, halfWidth);
  for (let i = Math.min(1, points.length - 1); i < points.length && cells.size > 0; i += 1) {
    const a = points[Math.max(0, i - 1)]!;
    const b = points[i]!;
    const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
    const parts = Math.max(1, Math.ceil(Math.max(Math.abs(vx), Math.abs(vz)) / stride));
    const scale = Math.max(
      halfWidth,
      Math.abs(a[0]),
      Math.abs(a[2]),
      Math.abs(b[0]),
      Math.abs(b[2]),
    );
    const radius = halfWidth + 8 * Number.EPSILON * scale;
    let [sx, sz] = [a[0], a[2]];
    for (let part = 1; part <= parts && cells.size > 0; part += 1) {
      const t = part / parts;
      const [ex, ez] = [a[0] + vx * t, a[2] + vz * t];
      repaveSpan(sx, sz, ex, ez, radius, [a, b], halfWidth, surface, env, cells);
      [sx, sz] = [ex, ez];
    }
  }
};

const ROADWAY_MASK = 0.85;

interface PavingGridBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

type WorldBox = [minX: number, maxX: number, minZ: number, maxZ: number];

const copyOverride = <T>(
  from: Record<number, T> | undefined,
  to: Record<number, T> | undefined,
  idx: number,
) => {
  if (!to) return;
  const value = from?.[idx];
  if (value !== undefined) to[idx] = value;
  else if (to[idx] !== undefined) delete to[idx];
};

const expandWorldBox = (box: WorldBox, x: number, z: number, radius: number): void => {
  const r = Math.max(0, radius);
  if (x - r < box[0]) box[0] = x - r;
  if (x + r > box[1]) box[1] = x + r;
  if (z - r < box[2]) box[2] = z - r;
  if (z + r > box[3]) box[3] = z + r;
};

const expandUrbanCrosswalkBounds = (box: WorldBox, village: PlannedVillage): void => {
  if (!village.theme.features.markings) return;
  for (const ix of urbanJunctions(village.streetGraph).ordered) {
    expandWorldBox(box, ix.node.pos[0], ix.node.pos[1], ix.crossingRadius);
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

const captureRoadwayCells = (env: VillageTerrainEnv, bounds: PavingGridBounds) => {
  const tiles: NonNullable<VillageTerrainEnv['roadTiles']> = {};
  const curbs: Record<number, number> = {};
  const indices: number[] = [];
  const masks: number[] = [];
  const surfaces: number[] = [];
  for (let gz = bounds.minZ; gz <= bounds.maxZ; gz += 1) {
    const row = gz * env.gridSize;
    for (let gx = bounds.minX; gx <= bounds.maxX; gx += 1) {
      const idx = row + gx;
      const maskVal = env.roadMask[idx]!;
      if (maskVal < ROADWAY_MASK) continue;
      copyOverride(env.roadTiles, tiles, idx);
      copyOverride(env.curbProfile?.cells, curbs, idx);
      indices.push(idx);
      masks.push(maskVal);
      surfaces.push(env.roadSurface[idx]!);
    }
  }
  return { indices, masks, surfaces, tiles, curbs };
};

const restoreRoadwayCells = (
  env: VillageTerrainEnv,
  snapshot: ReturnType<typeof captureRoadwayCells>,
  lock?: RoadCoreLock,
): void => {
  const { indices, masks, surfaces } = snapshot;
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    if (lock && !lock[idx]) continue;
    env.roadSurface[idx] = surfaces[i]!;
    copyOverride(snapshot.tiles, env.roadTiles, idx);
    copyOverride(snapshot.curbs, env.curbProfile?.cells, idx);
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
): { readonly restore: (lock?: RoadCoreLock) => void } => {
  const bounds = settlementPavingBounds(env, village, lanes);
  if (!bounds) return { restore: () => undefined };
  const snapshot = captureRoadwayCells(env, bounds);
  return {
    restore: (lock) => restoreRoadwayCells(env, snapshot, lock),
  };
};

const stampUrbanLaneCenter = (
  lane: WorldCompiledLane,
  intersections: UrbanJunctions,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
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
      if (intersections.near(wx, wz, JUNCTION_PAD.secondary)) continue;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      paintPaving(
        env,
        idx,
        Math.floor(dist) % 14 === 7 ? URBAN_ROAD_SURFACE_CODES.manholeCover : dashedCode,
      );
    }
    arcLen += segLen;
  }
};

const stampCrosswalkBranch = (
  ix: UrbanIntersection,
  { dir, crossingHalfWidth: halfW }: UrbanIntersection['branches'][number],
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  const [ux, uz] = dir;
  const [px, pz] = [-uz, ux];
  const crosswalkCode =
    Math.abs(ux) > Math.abs(uz)
      ? URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX
      : URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
  for (let along = ix.boxHalf; along <= ix.crossingEnd; along += 0.5) {
    for (let across = -halfW; across <= halfW; across += 0.5) {
      const wx = ix.node.pos[0] + ux * along + px * across;
      const wz = ix.node.pos[1] + uz * along + pz * across;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      paintPaving(env, idx, crosswalkCode);
    }
  }
};

const stampUrbanCrosswalks = (
  intersections: readonly UrbanIntersection[],
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  for (const ix of intersections) {
    for (const branch of ix.branches) {
      stampCrosswalkBranch(ix, branch, env, buildingsMask);
    }
  }
};

/** Stamps dashed lane markings, manholes, and intersection crosswalks for `paved` streets. */
export const stampModernUrbanRoadMarkings = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  if (!village.theme.features.markings) return;
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const intersections = urbanJunctions(village.streetGraph);
  for (const lane of streets) {
    if (streetSection(village.theme, lane).lanes.some((strip) => strip.use === 'drive'))
      stampUrbanLaneCenter(lane, intersections, env, buildingsMask);
  }
  stampUrbanCrosswalks(intersections.ordered, env, buildingsMask);
};

/**
 * Door paths stop at the street's edge and side streets at the avenue's, whatever was laid last.
 */
export const repaveStreetOrder = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const order = streets.sort((a, b) => Number(a.rank === 'avenue') - Number(b.rank === 'avenue'));
  for (const lane of order) {
    const section = streetSection(village.theme, lane);
    repaveLane(lane, section.code, env, buildingsMask);
    paintSection(section, lane, env, buildingsMask);
  }
};

const paintSection = (
  section: ReturnType<typeof streetSection>,
  lane: WorldCompiledLane,
  env: VillageTerrainEnv,
  mask: BuildingMask,
) => {
  const { roadTiles, roadBindings } = env;
  if (!roadTiles) return;
  const { code, lanes, width } = section;
  if (!roadBindings) throw new Error('Road strip painting requires road bindings');
  const core = roadBindings[roadSurfaceAt(code).slope.coreTile];
  if (lanes.every((strip) => strip.surface === core)) return;
  const paint = (idx: number, _distance: number, _t: number, lateral: number) => {
    if (mask[idx] || env.roadMask[idx]! < 0.9 || env.roadSurface[idx] !== code) return;
    const pos = (lateral * width) / lane.width;
    const strip = lanes.find((s) => pos < s.offset + s.width / 2) ?? lanes.at(-1)!;
    roadTiles[idx] = { code, tile: strip.surface };
  };
  for (let i = 1; i < lane.points.length; i++) {
    const [ax, , az] = lane.points[i - 1]!;
    const [bx, , bz] = lane.points[i]!;
    rasterizePavingSegment(env, ax, az, bx, bz, lane.width / 2, (maxDistance) => ({
      minDistance: 0,
      maxDistance,
      paint,
    }));
  }
};
