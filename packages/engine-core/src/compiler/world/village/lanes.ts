import { fbm2d, hash2d } from '../../../math/noise';
import type { Vec3 } from '../../../model/identity';
import { failWorldLayout } from '../../../project/world/parseSpec';
import {
  type BoulevardLayout,
  fieldMask,
  type SettlementTheme,
  TREE_SCALE_TIERS,
  type WorldCompiledLane,
  type WorldCompiledRoad,
  type WorldHeightfield,
  type WorldVillageExclusionMask,
  type WorldVillageProp,
} from '../contract';
import { isPointInPlacement, WorldReachTieredBins } from '../footprint';
import {
  roadSurfaceAt,
  streetSection,
  surfaceIndexOf,
  URBAN_ROAD_SURFACE_CODES,
} from '../roadCore';
import { gridWorldCoord, sampleGridBilinear } from '../terrain';
import { distToPolyline2d } from '../walkability';
import { nearbyStreetPlacements } from './clearance';
import {
  type BuildingMask,
  clampAboveNeighborWater,
  distToSegment2d,
  gridCellIndex,
  isWetCell,
  type PlannedVillage,
  rasterizePavingSegment,
  type RoadCoreLock,
  sampleBoulevardGradeY,
  siteProfile,
  type StreetEdge,
  type StreetGraphPlan,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import type { PropPose } from './fixtures';
import { buildVillageFootprintMask, prepareVoxelSteps, sealPlacementPads } from './groundworks';
import { detourDoorPath } from './streets';
import { clamp01 } from '@ashfox/internal-contracts';

type LanePoint = WorldCompiledLane['points'][number];

type LaneSegment = readonly [LanePoint, LanePoint];

type SamplePoint = readonly [x: number, z: number];

type SampleBounds = [minX: number, maxX: number, minZ: number, maxZ: number];

type SamplePairs = Map<number, Set<number>>;

type SampleTree =
  | { readonly point: SamplePoint }
  | { readonly bounds: SampleBounds; readonly children: readonly [SampleTree, SampleTree] };

interface RepaveRaster {
  readonly cells: Map<number, SampleTree>;
  readonly env: VillageTerrainEnv;
  readonly halfWidth: number;
  readonly surface: number;
}

const addPair = (pairs: SamplePairs, first: number, second: number): boolean => {
  const values = pairs.get(first);
  if (!values) {
    pairs.set(first, new Set([second]));
    return true;
  }
  if (values.has(second)) return false;
  values.add(second);
  return true;
};

const addRepaveSample = (
  cells: Map<number, SamplePairs>,
  idx: number,
  x: number,
  z: number,
): void => {
  let samples = cells.get(idx);
  if (!samples) {
    samples = new Map();
    cells.set(idx, samples);
  }
  // Distinct samples in one raster cell can have different coverage.
  addPair(samples, x, z);
};

const collectRepaveCells = (
  points: readonly LanePoint[],
  reach: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): Map<number, SamplePairs> => {
  const cells = new Map<number, SamplePairs>();
  for (const [px, , pz] of points) {
    for (let dz = -reach; dz <= reach; dz += env.cellSize) {
      for (let dx = -reach; dx <= reach; dx += env.cellSize) {
        const idx = gridCellIndex(env, px + dx, pz + dz);
        if (
          buildingsMask[idx] ||
          env.roadMask[idx]! < 0.9 ||
          (env.roadSurface[idx] === surface &&
            !env.roadTiles?.[idx] &&
            env.curbProfile?.cells[idx] === undefined)
        ) {
          continue;
        }
        addRepaveSample(cells, idx, px + dx, pz + dz);
      }
    }
  }
  return cells;
};

const buildSampleTree = (byX: SamplePoint[], byZ: SamplePoint[]): SampleTree => {
  if (byX.length === 1) return { point: byX[0]! };
  const bounds: SampleBounds = [byX[0]![0], byX.at(-1)![0], byZ[0]![1], byZ.at(-1)![1]];
  // Split at the median of the wider axis and preserve both orders for the children.
  const splitX = bounds[1] - bounds[0] >= bounds[3] - bounds[2];
  const [along, across] = splitX ? [byX, byZ] : [byZ, byX];
  const middle = Math.floor(along.length / 2);
  const leftAlong = along.slice(0, middle);
  const rightAlong = along.slice(middle);
  const leftPoints = new Set(leftAlong);
  const leftAcross: SamplePoint[] = [];
  const rightAcross: SamplePoint[] = [];
  for (const point of across) {
    (leftPoints.has(point) ? leftAcross : rightAcross).push(point);
  }
  const left = splitX
    ? buildSampleTree(leftAlong, leftAcross)
    : buildSampleTree(leftAcross, leftAlong);
  const right = splitX
    ? buildSampleTree(rightAlong, rightAcross)
    : buildSampleTree(rightAcross, rightAlong);
  return { bounds, children: [left, right] };
};

const indexRepaveSamples = (pairs: SamplePairs): SampleTree => {
  const points: SamplePoint[] = [];
  for (const [x, zs] of pairs) {
    for (const z of zs) points.push([x, z]);
  }
  const byX = points.sort((a, b) => a[0] - b[0]);
  const byZ = [...points].sort((a, b) => a[1] - b[1]);
  return buildSampleTree(byX, byZ);
};

const intervalGap = (minA: number, maxA: number, minB: number, maxB: number): number =>
  Math.max(0, minA - maxB, minB - maxA);

const spanReachesSamples = (
  [[ax, , az], [bx, , bz]]: LaneSegment,
  [minX, maxX, minZ, maxZ]: SampleBounds,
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

const spanCoversSample = (
  node: SampleTree,
  span: LaneSegment,
  segment: LaneSegment,
  radius: number,
  halfWidth: number,
): boolean => {
  if ('point' in node) {
    const [x, z] = node.point;
    return distToPolyline2d(x, z, segment) <= halfWidth;
  }
  if (!spanReachesSamples(span, node.bounds, radius)) return false;
  const [left, right] = node.children;
  return (
    spanCoversSample(left, span, segment, radius, halfWidth) ||
    spanCoversSample(right, span, segment, radius, halfWidth)
  );
};

const repaveSpan = (
  span: LaneSegment,
  segment: LaneSegment,
  radius: number,
  { env, cells, halfWidth, surface }: RepaveRaster,
): void => {
  const [[ax, , az], [bx, , bz]] = span;
  const first = gridCellIndex(env, Math.min(ax, bx) - radius, Math.min(az, bz) - radius);
  const last = gridCellIndex(env, Math.max(ax, bx) + radius, Math.max(az, bz) + radius);
  const minX = first % env.gridSize;
  const maxX = last % env.gridSize;
  for (let row = first - minX; row <= last - maxX; row += env.gridSize) {
    for (let x = minX; x <= maxX; x += 1) {
      const idx = row + x;
      const samples = cells.get(idx);
      if (!samples || !spanCoversSample(samples, span, segment, radius, halfWidth)) continue;
      paintPaving(env, idx, surface);
      cells.delete(idx);
    }
  }
};

const repaveSegment = (segment: LaneSegment, raster: RepaveRaster): void => {
  const { halfWidth, env, cells } = raster;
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
  for (let part = 1; part <= parts && cells.size > 0; part += 1) {
    const t = part / parts;
    const end: LanePoint = [ax + vx * t, 0, az + vz * t];
    repaveSpan([start, end], segment, radius, raster);
    start = end;
  }
};

const lanePointId = (
  pointIds: Map<number, Map<number, number>>,
  [x, , z]: LanePoint,
  index: number,
): number => {
  let idsByZ = pointIds.get(x);
  if (!idsByZ) {
    idsByZ = new Map();
    pointIds.set(x, idsByZ);
  }
  const id = idsByZ.get(z);
  if (id !== undefined) return id;
  idsByZ.set(z, index);
  return index;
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
  const samplesByCell = collectRepaveCells(
    points,
    Math.ceil(halfWidth),
    surface,
    env,
    buildingsMask,
  );
  const cells = new Map<number, SampleTree>();
  for (const [idx, samples] of samplesByCell) cells.set(idx, indexRepaveSamples(samples));
  const raster = { cells, env, halfWidth, surface };
  const pointIds = new Map<number, Map<number, number>>();
  const seenSegments = new Map<number, Set<number>>();
  for (let i = Math.min(1, points.length - 1); i < points.length && cells.size > 0; i += 1) {
    const start = Math.max(0, i - 1);
    const a = points[start]!;
    const b = points[i]!;
    // Retain endpoint order because the distance projection uses the original start.
    if (!addPair(seenSegments, lanePointId(pointIds, a, start), lanePointId(pointIds, b, i))) {
      continue;
    }
    repaveSegment([a, b], raster);
  }
};

const STONE_SURFACE = surfaceIndexOf('stone');

const COBBLE_SURFACE = surfaceIndexOf('cobble');

const GRAVEL_SURFACE = surfaceIndexOf('gravel');

const ASPHALT_SURFACE = surfaceIndexOf('asphalt');

const isUrbanSurface = (surface: number): boolean =>
  roadSurfaceAt(surface).slope.profile === 'modern';

/**
 * The border laid against a paved surface: always the other stone, so a kerb or gutter reads as its
 * own course instead of dissolving into the street.
 */
const borderSurfaceOf = (surface: number): number => {
  if (isUrbanSurface(surface)) return URBAN_ROAD_SURFACE_CODES.curbStone;
  if (surface === STONE_SURFACE) return COBBLE_SURFACE;
  if (surface === COBBLE_SURFACE) return STONE_SURFACE;
  return surface === GRAVEL_SURFACE ? surfaceIndexOf('dirt') : GRAVEL_SURFACE;
};

/** What the square itself is paved with. */
const plazaSurface = (village: PlannedVillage): number => {
  if (village.theme.features.sidewalks) return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  return surfaceIndexOf(village.theme.plaza);
};

/** Yards that live off a worn path rather than a paved approach. */
const PATH_YARDS: ReadonlySet<string> = new Set(['cottage', 'farm']);

const laneSurfaceOf = (
  village: Pick<PlannedVillage, 'theme'>,
  lane: Pick<WorldCompiledLane, 'rank' | 'width'>,
): number => {
  return streetSection(village.theme, lane).code;
};

const doorSurfaceOf = (
  village: Pick<PlannedVillage, 'theme'>,
  entry: PlannedVillage['entries'][number] | undefined,
): number => {
  if (village.theme.features.sidewalks) return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  return PATH_YARDS.has(siteProfile(entry?.placement.building).yard)
    ? GRAVEL_SURFACE
    : STONE_SURFACE;
};

/** Share of the plaza radius laid as one patterned floor, inside its kerb ring. */
const PLAZA_CORE = 0.86;

/** Cobbles worn around the centerpiece, and the eight courses that drain the square outward. */
const CENTER_APRON_M = 2.3;

const DRAIN_HALF_M = 0.55;

/** True where a paved square changes course: around its centerpiece and along its drains. */
const isPlazaCobble = (village: PlannedVillage, dx: number, dz: number): boolean => {
  const dist = Math.hypot(dx, dz);
  if (village.center === 'none' || village.theme.features.sidewalks) return false;
  if (dist <= CENTER_APRON_M) return true;
  const turn = Math.atan2(dx, dz) - (village.mainAxisDeg * Math.PI) / 180;
  const eighth = Math.PI / 4;
  const off = turn - Math.round(turn / eighth) * eighth;
  return Math.abs(Math.sin(off)) * dist <= DRAIN_HALF_M;
};

/** Lays the square's pattern over every street and road that crosses it. */
const repavePlaza = (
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
const keepRoadway = (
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
const stampModernUrbanRoadMarkings = (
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
const repaveStreetOrder = (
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

const END_CAP_BLEND_M = 2;

/** The locked height inside the carriageway or sidewalk band, or null outside both. */
const lockedBoulevardY = (
  section: BoulevardLayout,
  absLat: number,
  roadY: number,
): number | null => {
  const { curbOffset, outerOffset, curbHeightM } = section.sidewalks[0];
  if (absLat <= curbOffset) return roadY;
  if (absLat <= outerOffset) return roadY + curbHeightM;
  return null;
};

/** Blends terrain outside the locked cross-section toward the boulevard grade. */
const blendBoulevardShoulder = (
  section: BoulevardLayout,
  env: VillageTerrainEnv,
  idx: number,
  station: number,
  absLat: number,
  roadY: number,
): void => {
  const { curbOffset, outerOffset, curbHeightM } = section.sidewalks[0];
  const tLat = clamp01((absLat - outerOffset) / 4);
  const endDist = Math.max(0, -station, station - section.length);
  const tLon = clamp01(endDist / END_CAP_BLEND_M);
  const t = Math.max(tLat, tLon);
  const targetY = roadY + (absLat > curbOffset ? curbHeightM : 0);
  env.heights[idx] = targetY + (env.heights[idx]! - targetY) * t;
};

/** Grades one cell; returns whether its station lies within the section length. */
const gradeBoulevardCell = (
  section: BoulevardLayout,
  env: VillageTerrainEnv,
  locks: number[],
  idx: number,
  station: number,
  absLat: number,
): boolean => {
  const clampedS = Math.max(0, Math.min(section.length, station));
  const roadY = sampleBoulevardGradeY(section.gradeProfile, clampedS);
  const inLength = station >= 0 && station <= section.length;
  const lockedY = inLength ? lockedBoulevardY(section, absLat, roadY) : null;
  if (lockedY === null) {
    blendBoulevardShoulder(section, env, idx, station, absLat, roadY);
  } else {
    env.heights[idx] = lockedY;
    locks.push(idx);
  }
  return inLength;
};

const medianSurfaceOf = (section: BoulevardLayout, absLat: number): number => {
  const halfWidth = section.median.halfWidth;
  const isEdge = halfWidth - absLat <= Math.min(0.65, halfWidth * 0.4);
  return isEdge || section.median.kind === 'guardrail'
    ? URBAN_ROAD_SURFACE_CODES.medianCurb
    : URBAN_ROAD_SURFACE_CODES.medianPlanted;
};

/** Stamps the median or carriageway surface for a cell within the section length. */
const stampBoulevardCellSurface = (
  section: BoulevardLayout,
  env: VillageTerrainEnv,
  idx: number,
  absLat: number,
): void => {
  if (absLat < section.median.halfWidth) {
    env.roadMask[idx] = 0.96;
    env.roadSurface[idx] = medianSurfaceOf(section, absLat);
  } else if (absLat <= section.sidewalks[0].curbOffset) {
    env.roadMask[idx] = 0.95;
    env.roadSurface[idx] = ASPHALT_SURFACE;
  }
};

const stampBoulevardCorridor = (
  sec: BoulevardLayout,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
): number[] => {
  const locks: number[] = [];
  const pad = sec.sidewalks[0].outerOffset + 4;
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  const clampG = (v: number, fn: (n: number) => number): number =>
    Math.max(0, Math.min(maxG, fn((v + half) / env.cellSize)));
  const minX = clampG(Math.min(sec.from[0], sec.to[0]) - pad, Math.floor);
  const maxX = clampG(Math.max(sec.from[0], sec.to[0]) + pad, Math.ceil);
  const minZ = clampG(Math.min(sec.from[1], sec.to[1]) - pad, Math.floor);
  const maxZ = clampG(Math.max(sec.from[1], sec.to[1]) + pad, Math.ceil);
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const [dx, dz] = [wx - sec.from[0], wz - sec.from[1]];
      const station = dx * sec.axis[0] + dz * sec.axis[1];
      const absLat = Math.abs(dx * sec.right[0] + dz * sec.right[1]);
      if (station < -2 || station > sec.length + 2 || absLat > pad) continue;
      const idx = row + gx;
      if (isProtected(idx) || isWetCell(env, idx)) continue;
      if (gradeBoulevardCell(sec, env, locks, idx, station, absLat)) {
        stampBoulevardCellSurface(sec, env, idx, absLat);
      }
    }
  }
  return locks;
};

const stampBoulevardLine = (
  section: BoulevardLayout,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
  lateral: number,
  surface: number,
): void => {
  const steps = Math.max(1, Math.ceil(section.length / 0.5));
  for (let i = 0; i <= steps; i += 1) {
    const s = (section.length * i) / steps;
    if (section.crossings.some((c) => Math.abs(s - c.station) <= c.zebraWidth * 0.5 + 0.6))
      continue;
    const wx = section.from[0] + section.axis[0] * s + section.right[0] * lateral;
    const wz = section.from[1] + section.axis[1] * s + section.right[1] * lateral;
    const idx = gridCellIndex(env, wx, wz);
    if (isProtected(idx) || env.roadMask[idx]! < 0.9) continue;
    env.roadMask[idx] = 0.97;
    env.roadSurface[idx] = surface;
  }
};

const stampBoulevardBand = (
  sec: BoulevardLayout,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
  range: readonly [number, number, number, number],
  skipMedian: boolean,
  surface: number,
): void => {
  const [s0, s1, l0, l1] = range;
  const medianHalf = sec.median.halfWidth;
  for (let s = s0; s <= s1 + 1e-6; s += 0.5) {
    for (let lat = l0; lat <= l1 + 1e-6; lat += 0.5) {
      if (skipMedian && Math.abs(lat) < medianHalf) continue;
      const wx = sec.from[0] + sec.axis[0] * s + sec.right[0] * lat;
      const wz = sec.from[1] + sec.axis[1] * s + sec.right[1] * lat;
      const idx = gridCellIndex(env, wx, wz);
      if (isProtected(idx) || env.roadMask[idx]! < 0.9) continue;
      env.roadMask[idx] = 0.98;
      env.roadSurface[idx] = surface;
    }
  }
};

const stampBoulevardCrossings = (
  sec: BoulevardLayout,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
): void => {
  const medH = sec.median.halfWidth;
  const curb = sec.sidewalks[0].curbOffset;
  const zebraCode =
    Math.abs(sec.axis[0]) > Math.abs(sec.axis[1])
      ? URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX
      : URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
  for (const c of sec.crossings) {
    const zH = c.zebraWidth * 0.5;
    stampBoulevardBand(
      sec,
      env,
      isProtected,
      [c.station - zH, c.station + zH, -curb + 0.25, curb - 0.25],
      true,
      zebraCode,
    );
    for (const sb of c.stopBars) {
      const [lo, hi] = sb.side === 'right' ? [medH + 0.2, curb - 0.2] : [-curb + 0.2, -medH - 0.2];
      stampBoulevardBand(
        sec,
        env,
        isProtected,
        [sb.station - 0.35, sb.station + 0.35, lo, hi],
        false,
        URBAN_ROAD_SURFACE_CODES.stopBar,
      );
    }
  }
};

/** Grades and stamps a `BoulevardLayout` (carriageways, median, curbs, sidewalks, markings, crossings). */
export const stampBoulevardPaving = (
  section: BoulevardLayout,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  // Publish new locks only after the section's own markings and curbs have been stamped.
  const isProtected = (idx: number) => Boolean(buildingsMask[idx] || env.lockedPads[idx]);
  const locks = stampBoulevardCorridor(section, env, isProtected);
  const curbOffset = section.sidewalks[0].curbOffset;
  const boulevardLane: WorldCompiledLane = {
    id: `boulevard:${section.name}`,
    rank: 'avenue',
    width: curbOffset * 2,
    sidewalkWidthM: section.sidewalkWidth,
    curbHeightM: section.sidewalks[0].curbHeightM,
    points: section.gradeProfile.map((g) => [
      section.from[0] + section.axis[0] * g.station,
      g.y,
      section.from[1] + section.axis[1] * g.station,
    ]),
  };
  bakeModernUrbanCurbBorders(boulevardLane, env, isProtected);
  const dashedCode =
    Math.abs(section.axis[0]) > Math.abs(section.axis[1])
      ? URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX
      : URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;
  const halfLanes = section.laneCount / 2;
  const medianHalf = section.median.halfWidth;
  stampBoulevardLine(
    section,
    env,
    isProtected,
    medianHalf + 0.4,
    URBAN_ROAD_SURFACE_CODES.laneSolid,
  );
  stampBoulevardLine(
    section,
    env,
    isProtected,
    -(medianHalf + 0.4),
    URBAN_ROAD_SURFACE_CODES.laneSolid,
  );
  for (let k = 1; k < halfLanes; k += 1) {
    const lat = medianHalf + k * section.laneWidth;
    stampBoulevardLine(section, env, isProtected, lat, dashedCode);
    stampBoulevardLine(section, env, isProtected, -lat, dashedCode);
  }
  stampBoulevardCrossings(section, env, isProtected);
  for (const idx of locks) env.lockedPads[idx] = 1;
};

/** Stamps the plaza: patterned core, a contrasting kerb ring, and a yard verge. */
const stampPlazaCell = (
  idx: number,
  dx: number,
  dz: number,
  village: PlannedVillage,
  env: VillageTerrainEnv,
): void => {
  if (isWetCell(env, idx)) return;
  const dist = Math.hypot(dx, dz);
  const coreSurf = plazaSurface(village);
  const border = borderSurfaceOf(coreSurf);
  const hasCenter = village.center !== 'none';
  const [inner, curb, verge] = hasCenter
    ? [village.plazaRadius * PLAZA_CORE, village.plazaRadius + 1.05, village.plazaRadius + 1.85]
    : [village.plazaRadius * 0.68, village.plazaRadius + 0.95, village.plazaRadius + 1.65];
  if (dist <= inner) {
    applyRoadLayer(env, idx, 0.97, isPlazaCobble(village, dx, dz) ? border : coreSurf);
    return;
  }
  if (dist <= curb) {
    applyRoadLayer(env, idx, hasCenter ? 0.84 : 0.72, border);
    return;
  }
  if (dist <= verge) {
    const t = (dist - curb) / Math.max(0.1, verge - curb);
    applyRoadLayer(
      env,
      idx,
      0.18 + 0.14 * (1 - t),
      village.theme?.features.sidewalks ? border : GRAVEL_SURFACE,
    );
  }
};

const stampForecourtCell = (
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  wx: number,
  wz: number,
  maskVal: number,
  surface: number,
): void => {
  const idx = gridCellIndex(env, wx, wz);
  if (buildingsMask[idx] || isWetCell(env, idx)) return;
  applyRoadLayer(env, idx, maskVal, surface);
};

const resolveForecourtSample = (
  d: number,
  l: number,
  depthStart: number,
  depthEnd: number,
  halfLat: number,
  theme?: SettlementTheme,
): { readonly maskVal: number; readonly surface: number } => {
  const inCore = d <= depthEnd && Math.abs(l) <= halfLat;
  if (theme?.features.sidewalks) {
    if (inCore) return { maskVal: 0.88, surface: URBAN_ROAD_SURFACE_CODES.sidewalkPaver };
    if (Math.abs(l) <= halfLat + 0.35) {
      return { maskVal: 0.48, surface: URBAN_ROAD_SURFACE_CODES.curbStone };
    }
    return { maskVal: 0.24, surface: URBAN_ROAD_SURFACE_CODES.sidewalkPaver };
  }
  if (inCore && d <= depthStart + 1.6) return { maskVal: 0.94, surface: STONE_SURFACE };
  if (inCore) return { maskVal: 0.82, surface: COBBLE_SURFACE };
  if (Math.abs(l) <= halfLat + 0.35) return { maskVal: 0.42, surface: COBBLE_SURFACE };
  return { maskVal: 0.23, surface: GRAVEL_SURFACE };
};

/** Stamps stone/cobble door forecourt apron with a feathered gravel verge border. */
const bakeEntryForecourt = (
  entry: PlannedVillage['entries'][number],
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  theme?: SettlementTheme,
): void => {
  const p = entry.placement;
  const rad = (p.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
  const halfLat = Math.min(2.4, Math.max(1.4, p.footprint[0] * 0.3));
  const depthStart = p.footprint[1] * 0.5 + 0.4;
  const depthEnd = p.footprint[1] * 0.5 + 3.2;
  const step = Math.max(0.5, env.cellSize * 0.5);
  for (let d = depthStart; d <= depthEnd + 0.75; d += step) {
    for (let l = -halfLat - 0.75; l <= halfLat + 0.75; l += step) {
      const { maskVal, surface } = resolveForecourtSample(
        d,
        l,
        depthStart,
        depthEnd,
        halfLat,
        theme,
      );
      stampForecourtCell(
        env,
        buildingsMask,
        p.position[0] + fx * d + rx * l,
        p.position[2] + fz * d + rz * l,
        maskVal,
        surface,
      );
    }
  }
};

const lockRoadSample = (lock: Uint8Array, env: VillageTerrainEnv, px: number, pz: number): void => {
  const half = env.size * 0.5;
  const fx = (px + half) / env.cellSize;
  const fz = (pz + half) / env.cellSize;
  const x0 = Math.max(0, Math.min(env.gridSize - 1, Math.floor(fx)));
  const x1 = Math.max(0, Math.min(env.gridSize - 1, Math.ceil(fx)));
  const z0 = Math.max(0, Math.min(env.gridSize - 1, Math.floor(fz)));
  const z1 = Math.max(0, Math.min(env.gridSize - 1, Math.ceil(fz)));
  lock[z0 * env.gridSize + x0] = 1;
  lock[z0 * env.gridSize + x1] = 1;
  lock[z1 * env.gridSize + x0] = 1;
  lock[z1 * env.gridSize + x1] = 1;
};

// A present, empty lock skips every cell during locked roadway restoration.
const EMPTY_ROAD_LOCK: RoadCoreLock = Object.freeze([]);

/** Marks 2x2 grid vertices surrounding external world road segments so village grading preserves road slopes. */
export const buildRoadCoreLock = (
  roads: readonly WorldCompiledRoad[],
  env: VillageTerrainEnv,
): RoadCoreLock => {
  let lock: Uint8Array | undefined;
  for (const road of roads) {
    const [first] = road.points;
    if (!first) continue;
    lock ??= new Uint8Array(env.gridSize * env.gridSize);
    lockRoadSample(lock, env, first[0], first[2]);
    let a = first;
    for (let i = 1; i < road.points.length; i += 1) {
      const b = road.points[i]!;
      const segs = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.6));
      for (let s = 1; s <= segs; s += 1) {
        const t = s / segs;
        lockRoadSample(lock, env, a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t);
      }
      a = b;
    }
  }
  return lock ?? EMPTY_ROAD_LOCK;
};

/** Flattens plaza core and stamps stone/cobble plaza surface rings. */
const bakePlazaSurface = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  roadCoreLock?: RoadCoreLock,
): void => {
  const rad = village.plazaRadius + 2.0;
  const flatCore = Math.min(4.2, village.plazaRadius * 0.65);
  const half = env.size * 0.5;
  const minX = Math.max(0, Math.floor((village.plazaCenter[0] - rad + half) / env.cellSize));
  const maxX = Math.min(
    env.gridSize - 1,
    Math.ceil((village.plazaCenter[0] + rad + half) / env.cellSize),
  );
  const minZ = Math.max(0, Math.floor((village.plazaCenter[1] - rad + half) / env.cellSize));
  const maxZ = Math.min(
    env.gridSize - 1,
    Math.ceil((village.plazaCenter[1] + rad + half) / env.cellSize),
  );
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    for (let gx = minX; gx <= maxX; gx += 1) {
      const idx = gz * env.gridSize + gx;
      if (buildingsMask[idx]) continue;
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const [dx, dz] = [wx - village.plazaCenter[0], wz - village.plazaCenter[1]];
      if (
        Math.hypot(dx, dz) <= flatCore &&
        !isWetCell(env, idx) &&
        !env.lockedPads[idx] &&
        !roadCoreLock?.[idx]
      ) {
        env.heights[idx] = clampAboveNeighborWater(env, idx, village.plazaElevation);
      }
      stampPlazaCell(idx, dx, dz, village, env);
    }
  }
};

const sampleNeighborHeightBand = (
  env: VillageTerrainEnv,
  gx: number,
  gz: number,
  roadCoreLock?: RoadCoreLock,
): readonly [number, number] => {
  let [lo, hi] = [Infinity, -Infinity];
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ] as const) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
    const nIdx = nz * env.gridSize + nx;
    if (env.roadMask[nIdx]! < 0.9 && !roadCoreLock?.[nIdx]) continue;
    const nh = Math.round(env.heights[nIdx]!);
    lo = Math.min(lo, nh);
    hi = Math.max(hi, nh);
  }
  return [lo, hi];
};

const isLaneCellLocked = (
  env: VillageTerrainEnv,
  idx: number,
  buildingsMask?: BuildingMask,
  roadCoreLock?: RoadCoreLock,
): boolean => {
  if (isWetCell(env, idx) || roadCoreLock?.[idx] || buildingsMask?.[idx]) return true;
  return Boolean(env.lockedPads[idx]) && env.roadMask[idx]! < 0.9;
};

const clampLaneNeighbors = (
  env: VillageTerrainEnv,
  idx: number,
  isLocked: (idx: number) => boolean,
  roadCoreLock?: RoadCoreLock,
): boolean => {
  if (isLocked(idx)) return false;
  const gx = idx % env.gridSize;
  const gz = (idx - gx) / env.gridSize;
  const cur = Math.round(env.heights[idx]!);
  const [lo, hi] = sampleNeighborHeightBand(env, gx, gz, roadCoreLock);
  if (lo > hi) {
    return false;
  }
  const clamped =
    hi - lo > 2 ? Math.round((lo + hi) * 0.5) : Math.max(hi - 1, Math.min(lo + 1, cur));
  const next = clampAboveNeighborWater(env, idx, clamped);
  if (next === cur) return false;
  env.heights[idx] = next;
  return true;
};

const addCellWindow = (
  env: VillageTerrainEnv,
  px: number,
  pz: number,
  halfCells: number,
  seen: Set<number>,
  ordered: number[],
): void => {
  const center = gridCellIndex(env, px, pz);
  const gx = center % env.gridSize;
  const gz = (center - gx) / env.gridSize;
  for (let dz = -halfCells; dz <= halfCells; dz += 1) {
    for (let dx = -halfCells; dx <= halfCells; dx += 1) {
      const [nx, nz] = [gx + dx, gz + dz];
      if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
      const idx = nz * env.gridSize + nx;
      if (!seen.has(idx)) {
        seen.add(idx);
        ordered.push(idx);
      }
    }
  }
};

const collectLaneCells = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
  halfCells = 2,
): number[] => {
  const ordered: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < points.length; i += 1) {
    const b = points[i]!;
    if (i === 0) {
      addCellWindow(env, b[0], b[2], halfCells, seen, ordered);
      continue;
    }
    const a = points[i - 1]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.5));
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      addCellWindow(
        env,
        a[0] + (b[0] - a[0]) * t,
        a[2] + (b[2] - a[2]) * t,
        halfCells,
        seen,
        ordered,
      );
    }
  }
  return ordered;
};

const roundUnlocked = (
  ordered: readonly number[],
  env: VillageTerrainEnv,
  isLocked: (idx: number) => boolean,
) => {
  let changed = false;
  for (const idx of ordered) {
    if (isLocked(idx)) continue;
    const h = env.heights[idx]!;
    if (!Number.isInteger(h)) {
      env.heights[idx] = Math.round(h);
      changed = true;
    }
  }
  return changed;
};

const sweepLane = (
  ordered: readonly number[],
  forward: boolean,
  env: VillageTerrainEnv,
  isLocked: (idx: number) => boolean,
  roadCoreLock?: RoadCoreLock,
): boolean => {
  let moved = false;
  for (let k = 0; k < ordered.length; k++) {
    const idx = ordered[forward ? k : ordered.length - 1 - k]!;
    if (clampLaneNeighbors(env, idx, isLocked, roadCoreLock)) moved = true;
  }
  return moved;
};

/** Grades lane cells iteratively so adjacent street elevation steps stay within <= 1 block. */
const prepareLaneGrade = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
  buildingsMask?: BuildingMask,
  roadCoreLock?: RoadCoreLock,
) => {
  const isLocked = (idx: number) => isLaneCellLocked(env, idx, buildingsMask, roadCoreLock);
  const ordered = collectLaneCells(points, env);
  const seal = prepareVoxelSteps(points, env, isLocked);
  const passes = Math.max(48, points.length * 3);
  return (): boolean => {
    let changed = roundUnlocked(ordered, env, isLocked);
    for (let pass = 0; pass < passes; pass++) {
      if (!sweepLane(ordered, pass % 2 === 0, env, isLocked, roadCoreLock)) break;
      changed = true;
    }
    return seal() || changed;
  };
};

const applyLaneCurbIdx = (
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  idx: number,
  isCurb: boolean,
): void => {
  if (buildingsMask[idx] || isWetCell(env, idx)) return;
  const targetMask = isCurb ? 0.72 : 0.24;
  applyRoadLayer(env, idx, targetMask, URBAN_ROAD_SURFACE_CODES.sidewalkPaver);
};

const stampLaneCurbSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  halfW: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  sidewalkW: number,
): void => {
  rasterizePavingSegment(env, a[0], a[2], b[0], b[2], halfW, (innerW) => {
    const curbEnd = innerW + Math.max(env.cellSize * 1.08, sidewalkW);
    return {
      minDistance: innerW - 0.12,
      maxDistance: curbEnd + 0.55,
      paint: (idx, dist) => applyLaneCurbIdx(env, buildingsMask, idx, dist <= curbEnd),
    };
  });
};

/** Lays the kerb or gutter course and the verge along a village lane, cardinal or diagonal. */
const bakeLaneCurbBorders = (
  village: Pick<PlannedVillage, 'theme' | 'entries'>,
  lane: WorldCompiledLane,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): void => {
  const { theme } = village;
  if (!lane.targetAlias) {
    const edge = streetSection(theme, lane).edge;
    if (edge.kind !== 'none' || theme.features.sidewalks)
      bakeModernUrbanCurbBorders(
        lane,
        {
          ...env,
          roadEdge: edge,
          hasSidewalks: theme.features.sidewalks,
          curbHeightM: edge.height,
        },
        (idx) => Boolean(buildingsMask[idx]),
      );
    return;
  }
  if (!theme.features.sidewalks) return;
  const halfW = lane.width * 0.5;
  const sidewalkW = lane.sidewalkWidthM ?? 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    stampLaneCurbSegment(
      lane.points[i - 1]!,
      lane.points[i]!,
      halfW,
      env,
      buildingsMask,
      sidewalkW,
    );
  }
};

// Store only deviations from the main road profile, at the cell that won the paving pass.
const paintPaving = (env: VillageTerrainEnv, idx: number, surface: number) => {
  if (env.roadTiles?.[idx]) delete env.roadTiles[idx];
  env.roadSurface[idx] = surface;
  const { curbProfile, curbHeightM } = env;
  if (!curbProfile) return;
  if (
    curbHeightM !== undefined &&
    curbHeightM !== curbProfile.height &&
    (surface === URBAN_ROAD_SURFACE_CODES.curbStone ||
      surface === URBAN_ROAD_SURFACE_CODES.sidewalkPaver)
  )
    curbProfile.cells[idx] = curbHeightM;
  else if (curbProfile.cells[idx] !== undefined) delete curbProfile.cells[idx];
};

const applyRoadLayer = (
  env: VillageTerrainEnv,
  idx: number,
  mask: number,
  surface: number,
): boolean => {
  if (env.roadMask[idx]! >= mask) return false;
  env.roadMask[idx] = mask;
  paintPaving(env, idx, surface);
  return true;
};

const DIRT_SURFACE = surfaceIndexOf('dirt');

/** Not a paving: the cell goes back to the ground it was cut from. */
const TURF = -1;

type Course = 'avenue' | 'lane' | 'path';

type WearVillage = Pick<
  PlannedVillage,
  'at' | 'radius' | 'center' | 'plazaCenter' | 'plazaRadius' | 'theme'
>;

/** Where a cell lies across the widest street that covers or borders it. */
interface StreetBand {
  readonly course: Course;
  readonly wear: number;
  readonly authored: boolean;
  /** Metres from the centre line, and from the paving's edge (negative on the street). */
  readonly centerM: number;
  readonly edgeM: number;
}

type Street = Pick<WorldCompiledLane, 'width' | 'points'> & {
  readonly course: Course;
  readonly wear: number;
  readonly authored: boolean;
};

/** Border course beyond the paving that verge, gutter spill and weeds share. */
const MARGIN_M = 1.3;

/** Past the margin a street's mask fades out over grass; plants may have that strip back. */
const FADE_M = 2.6;

/** Road mask below which a cell already shows its natural ground. */
const BARE_MASK = 0.36;

const COURSE_RANK: Readonly<Record<Course, number>> = {
  avenue: 2,
  lane: 1,
  path: 0,
};

const TURF_MASK = 0.06;

/** Road mask of a street's own paving; a neighbour's street running past is not ours to turf. */
const STREET_CORE = 0.9;

/** A street keeps this much of its middle paved whatever grows in from the sides. */
const CORRIDOR_HALF_M = 1.1;

const streetsOf = (
  lanes: readonly WorldCompiledLane[],
  roads: readonly WorldCompiledRoad[],
  theme: WearVillage['theme'],
): readonly Street[] => [
  ...lanes.map((l): Street => ({
    width: l.width,
    wear: streetSection(theme, l).wear,
    authored: false,
    points: l.points,
    course: l.targetAlias ? 'path' : l.rank === 'avenue' ? 'avenue' : 'lane',
  })),
  ...roads
    .filter((r) => r.routeKind !== 'ferry')
    .map((r): Street => ({
      width: r.width,
      wear: theme.avenue.wear,
      course: 'avenue',
      authored: true,
      points: r.points,
    })),
];

const authoredCore = (band?: StreetBand): boolean => !!band?.authored && band.edgeM <= 0;

const outranks = (a: StreetBand, b: StreetBand | undefined): boolean => {
  if (!b) return true;
  if (authoredCore(a) !== authoredCore(b)) return authoredCore(a);
  if (a.edgeM <= 0 !== b.edgeM <= 0) return a.edgeM <= 0;
  const rank = COURSE_RANK[a.course] - COURSE_RANK[b.course];
  return a.edgeM <= 0 && rank !== 0 ? rank > 0 : a.edgeM < b.edgeM;
};

const gridRange = (env: VillageTerrainEnv, lo: number, hi: number): Xz => {
  const half = env.size * 0.5;
  return [
    Math.max(0, Math.floor((lo + half) / env.cellSize)),
    Math.min(env.gridSize - 1, Math.ceil((hi + half) / env.cellSize)),
  ];
};

const surveySegment = (
  street: Street,
  a: Xz,
  b: Xz,
  env: VillageTerrainEnv,
  bands: Map<number, StreetBand>,
  village: WearVillage,
): void => {
  const reach = street.width * 0.5 + FADE_M;
  const [[cx, cz], radius] = [village.at, street.authored ? village.radius + 8 : Infinity];
  const [x0, x1] = gridRange(
    env,
    Math.max(cx - radius, Math.min(a[0], b[0]) - reach),
    Math.min(cx + radius, Math.max(a[0], b[0]) + reach),
  );
  const [z0, z1] = gridRange(
    env,
    Math.max(cz - radius, Math.min(a[1], b[1]) - reach),
    Math.min(cz + radius, Math.max(a[1], b[1]) + reach),
  );
  for (let gz = z0; gz <= z1; gz += 1) {
    for (let gx = x0; gx <= x1; gx += 1) {
      const at: Xz = [
        gridWorldCoord(gx, env.gridSize, env.size),
        gridWorldCoord(gz, env.gridSize, env.size),
      ];
      const centerM = distToSegment2d(at, a, b);
      if (centerM > reach || (street.authored && Math.hypot(at[0] - cx, at[1] - cz) > radius))
        continue;
      const band = {
        course: street.course,
        wear: street.wear,
        authored: street.authored,
        centerM,
        edgeM: centerM - street.width * 0.5,
      };
      const idx = gz * env.gridSize + gx;
      if (outranks(band, bands.get(idx))) bands.set(idx, band);
    }
  }
};

/** Cross-section position of every cell on or beside a street. */
const surveyStreets = (
  streets: readonly Street[],
  env: VillageTerrainEnv,
  village: WearVillage,
): Map<number, StreetBand> => {
  const bands = new Map<number, StreetBand>();
  for (const s of streets) {
    for (let i = 1; i < s.points.length; i += 1) {
      const [a, b] = [s.points[i - 1]!, s.points[i]!];
      surveySegment(s, [a[0], a[2]], [b[0], b[2]], env, bands, village);
    }
  }
  return bands;
};

/** Seeded ground noise: broad patches of repair and wear, and one loose stone at a time. */
interface Wear {
  readonly patch: number;
  readonly grain: number;
}

const worn = (fraction: number, idx: number, n: number) =>
  fraction === 1 || hash2d(idx % n, Math.floor(idx / n), 11987139, 'decimeter') < fraction;

const wearAt = (x: number, z: number): Wear => ({
  patch: fbm2d(x * 0.27, z * 0.27, 6113, 2),
  grain: hash2d(x, z, 6121, 'decimeter'),
});

/** Cobbled crown, flagged wheel tracks either side of it, and a pebble gutter under the kerb. */
const avenue = ({ centerM, edgeM }: StreetBand, { patch, grain }: Wear): number => {
  if (edgeM > -0.75) return patch > 0.3 ? DIRT_SURFACE : COBBLE_SURFACE;
  if (centerM <= 0.6) return COBBLE_SURFACE;
  if (centerM <= 1.6) return grain < 0.14 || patch > 0.36 ? COBBLE_SURFACE : STONE_SURFACE;
  return patch > 0.1 ? DIRT_SURFACE : COBBLE_SURFACE;
};

/** A cobbled middle with trodden earth and gravel where walls keep carts off. */
const laneSurface = ({ centerM }: StreetBand, { patch, grain }: Wear): number => {
  if (centerM <= 0.6) return grain < 0.12 ? STONE_SURFACE : COBBLE_SURFACE;
  if (patch > 0.12) return DIRT_SURFACE;
  return grain < 0.18 ? DIRT_SURFACE : COBBLE_SURFACE;
};

const pathSurface = (_band: StreetBand, { patch, grain }: Wear): number => {
  if (patch > 0.05) return DIRT_SURFACE;
  return grain < 0.55 ? COBBLE_SURFACE : STONE_SURFACE;
};

/** Grass works in from the verge, deepest where nobody walks. */
const marginSurface = (course: Course, { patch, grain }: Wear): number => {
  const trodden = course === 'avenue' ? 0.2 : 0.26;
  return patch + (grain - 0.5) * 0.4 < trodden ? TURF : DIRT_SURFACE;
};

const bandSurface = (band: StreetBand, wear: Wear): number => {
  if (band.edgeM > 0.05) return marginSurface(band.course, wear);
  const ragged = band.edgeM > -0.6 && band.centerM > CORRIDOR_HALF_M;
  if (ragged && band.course !== 'avenue' && wear.grain > 0.8) return TURF;
  if (band.course === 'avenue') return avenue(band, wear);
  return band.course === 'lane' ? laneSurface(band, wear) : pathSurface(band, wear);
};

/** Flags around the well, then cobbles patched with bare earth out to the gutter. */
const plazaSurfaceAt = (distM: number, radiusM: number, { patch, grain }: Wear): number => {
  if (distM <= 2.4) return STONE_SURFACE;
  if (distM <= 3.4) return COBBLE_SURFACE;
  if (distM > radiusM * PLAZA_CORE) return patch > 0.3 ? DIRT_SURFACE : COBBLE_SURFACE;
  if (patch > 0.46) return DIRT_SURFACE;
  return patch < -0.12 && grain < 0.85 ? STONE_SURFACE : COBBLE_SURFACE;
};

/** Grass rim round the square where its stalls, lamps and benches stand. */
const GREEN_RIM_M = 1.2;

/** Radius the square is really paved to; only streets cross the green rim outside it. */
export const pavedSquareM = (village: Pick<PlannedVillage, 'plazaRadius'>): number =>
  village.plazaRadius - GREEN_RIM_M;

/** Plaza trees stand in a bed of their own, never straight out of the paving. */
const GREEN_BED_M = 2.3;

/** Beds round the plaza trees, less whatever a street's middle or the centrepiece needs. */
export const createBedTest = (
  props: readonly WorldVillageProp[],
): ((at: Xz, fromCenterM: number, fromStreetM: number) => boolean) => {
  const beds = props
    .filter((p) => p.kind === 'tree')
    .map((p): Xz => [p.position[0] + 0.5, p.position[2] + 0.5]);
  return (at, fromCenterM, fromStreetM) =>
    fromCenterM > 2.4 &&
    fromStreetM > CORRIDOR_HALF_M &&
    beds.some((b) => Math.hypot(at[0] - b[0], at[1] - b[1]) <= GREEN_BED_M);
};

const isLevel = (env: VillageTerrainEnv, idx: number): boolean => {
  const [n, y] = [env.gridSize, Math.round(env.heights[idx]!)];
  return [-n - 1, -n, -n + 1, -1, 1, n - 1, n, n + 1].every(
    (o) => Math.round(env.heights[idx + o] ?? NaN) === y,
  );
};

const lay = (env: VillageTerrainEnv, idx: number, surface: number, mask: number): void => {
  if (surface === TURF) {
    if (!isLevel(env, idx)) return;
    env.roadMask[idx] = TURF_MASK;
  } else {
    env.roadSurface[idx] = surface;
    env.roadMask[idx] = Math.max(env.roadMask[idx]!, mask);
  }
  if (env.roadTiles?.[idx]) delete env.roadTiles[idx];
  if (env.curbProfile?.cells[idx] !== undefined) delete env.curbProfile.cells[idx];
};

interface SquareCell {
  readonly at: Xz;
  readonly distM: number;
  readonly band: StreetBand | undefined;
}

const wearSquareCell = (
  env: VillageTerrainEnv,
  idx: number,
  { at, distM, band }: SquareCell,
  paved: number,
  inBed: ReturnType<typeof createBedTest>,
): void => {
  const wear = wearAt(...at);
  const onStreet = (band?.edgeM ?? 1) <= 0.05;
  if (inBed(at, distM, band?.centerM ?? Infinity)) lay(env, idx, TURF, 0);
  else if (distM > paved && !onStreet) lay(env, idx, marginSurface('avenue', wear), 0.62);
  else lay(env, idx, plazaSurfaceAt(distM, paved, wear), 0.84);
};

const wearPlaza = (
  village: WearVillage,
  env: VillageTerrainEnv,
  buildings: BuildingMask,
  bands: Map<number, StreetBand>,
  inBed: ReturnType<typeof createBedTest>,
): void => {
  if (village.center === 'none') return;
  const [[cx, cz], r] = [village.plazaCenter, village.plazaRadius + 1.05];
  const [x0, x1] = gridRange(env, cx - r, cx + r);
  const [z0, z1] = gridRange(env, cz - r, cz + r);
  for (let gz = z0; gz <= z1; gz += 1) {
    for (let gx = x0; gx <= x1; gx += 1) {
      const idx = gz * env.gridSize + gx;
      const at: Xz = [
        gridWorldCoord(gx, env.gridSize, env.size),
        gridWorldCoord(gz, env.gridSize, env.size),
      ];
      const distM = Math.hypot(at[0] - cx, at[1] - cz);
      if (distM > r || buildings[idx] || isWetCell(env, idx)) continue;
      const band = bands.get(idx);
      bands.delete(idx);
      if (authoredCore(band)) continue;
      if (!worn(band?.wear ?? village.theme.road.wear, idx, env.gridSize)) continue;
      wearSquareCell(env, idx, { at, distM, band }, pavedSquareM(village), inBed);
    }
  }
};

const wearStreetCell = (
  env: VillageTerrainEnv,
  buildings: BuildingMask,
  idx: number,
  band: StreetBand,
): void => {
  const isMargin = band.edgeM > 0.05;
  if (band.authored && !isMargin) return;
  if (buildings[idx] || isWetCell(env, idx)) return;
  if (isMargin && env.roadMask[idx]! >= STREET_CORE) return;
  if (band.edgeM > MARGIN_M) {
    if (env.roadMask[idx]! < BARE_MASK) env.roadMask[idx] = Math.min(TURF_MASK, env.roadMask[idx]!);
    return;
  }
  const gx = idx % env.gridSize;
  const x = gridWorldCoord(gx, env.gridSize, env.size);
  const z = gridWorldCoord((idx - gx) / env.gridSize, env.gridSize, env.size);
  lay(env, idx, bandSurface(band, wearAt(x, z)), isMargin ? 0.62 : 0.94);
};

/**
 * Wears a medieval settlement's paving in: every street gets a cross-section of crown, tracks and
 * gutter, patched by seeded noise, and grass breaks up its outer edge. Only surfaces and road masks
 * change; the graded ground, and a paved middle on every street, stay as they were.
 */
export const wearStreets = (
  village: WearVillage,
  lanes: readonly WorldCompiledLane[],
  roads: readonly WorldCompiledRoad[],
  props: readonly WorldVillageProp[],
  env: VillageTerrainEnv,
  buildings: BuildingMask,
): void => {
  const { road, avenue } = village.theme;
  if (!road.wear && !avenue.wear) return;
  const bands = surveyStreets(streetsOf(lanes, roads, village.theme), env, village);
  wearPlaza(village, env, buildings, bands, createBedTest(props));
  for (const [idx, band] of bands) {
    if (worn(band.wear, idx, env.gridSize)) wearStreetCell(env, buildings, idx, band);
  }
};
/** Horizontal distance along a compiled lane, independent of elevation. Stop at the first segment reaching stopAt. */
export const laneLength = (points: WorldCompiledLane['points'], stopAt = Infinity): number => {
  let len = 0;
  for (let i = 1; i < points.length && len < stopAt; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    len += Math.hypot(b[0] - a[0], b[2] - a[2]);
  }
  return len;
};

/** Lane sampling and kerb posing shared by the `street-furnished` street dressing passes. */

export const dirDeg = (dx: number, dz: number): number =>
  ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;

/** Avenues and ring roads carry the boulevard dressing; everything else is a side street. */
export const isArterialLane = (lane: WorldCompiledLane): boolean =>
  lane.targetAlias === undefined && (lane.rank === 'avenue' || lane.rank === 'ring');

export const isSecondaryOrAlley = (lane: WorldCompiledLane): boolean =>
  lane.targetAlias === undefined && !isArterialLane(lane);

export interface LaneSample {
  readonly at: Xz;
  readonly dir: Xz;
  readonly dist: number;
  readonly totalLen: number;
}

export const sampleLanePoints = (
  lane: Pick<WorldCompiledLane, 'points'>,
  stepM: number,
  minFraction = 0.6,
): readonly LaneSample[] => {
  const totalLen = laneLength(lane.points);
  if (totalLen < stepM * minFraction) return [];
  const out: LaneSample[] = [];
  let acc = 0;
  let nextAt = stepM * 0.5;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
    const segLen = Math.hypot(vx, vz);
    if (segLen < 1e-4) continue;
    const dir: Xz = [vx / segLen, vz / segLen];
    while (nextAt <= acc + segLen) {
      const t = (nextAt - acc) / segLen;
      out.push({ at: [a[0] + vx * t, a[2] + vz * t], dir, dist: nextAt, totalLen });
      nextAt += stepM;
    }
    acc += segLen;
  }
  return out;
};

export const curbPoses = (
  sample: LaneSample,
  laneWidth: number,
  halfDepth: number,
  side: 1 | -1,
  faceAlong = false,
): readonly PropPose[] => {
  const [ux, uz] = sample.dir;
  const [px, pz] = [-uz, ux];
  const base = laneWidth * 0.5 + 0.18 + halfDepth;
  const facingDeg = faceAlong ? dirDeg(ux, uz) : dirDeg(-px * side, -pz * side);
  return [base, base + 0.35, base + 0.75, base + 1.15].map((off) => ({
    at: [sample.at[0] + px * off * side, sample.at[1] + pz * off * side] as const,
    facingDeg,
  }));
};

/** Crown reach kept clear of each `modern_streetlight` head and its neighbours' facades. */
export const STREET_CROWN_M = TREE_SCALE_TIERS.street.maxSpreadM / 2;

export interface UrbanIntersection {
  readonly node: StreetNode;
  readonly boxHalf: number;
  readonly crossingEnd: number;
  readonly crossingRadius: number;
  readonly branches: readonly UrbanBranch[];
}

interface UrbanBranch {
  readonly edge: StreetEdge;
  readonly dir: Xz;
  readonly crossingHalfWidth: number;
}

const register = (
  byNode: Map<string, UrbanBranch[]>,
  id: string,
  edge: StreetEdge,
  sample: number,
  step: 1 | -1,
) => {
  const a = edge.points[sample];
  const b = edge.points[sample + step];
  if (!a || !b) return;
  const dx = b[0] - a[0],
    dz = b[1] - a[1];
  const len = Math.hypot(dx, dz);
  if (len <= 1e-4) return;
  const list = byNode.get(id) ?? [];
  list.push({
    edge,
    dir: [dx / len, dz / len],
    crossingHalfWidth: Math.max(1.2, edge.width * 0.5 - 0.35),
  });
  byNode.set(id, list);
};

const collectUrbanIntersections = (graph: StreetGraphPlan): readonly UrbanIntersection[] => {
  const byNode = new Map<string, UrbanBranch[]>();
  for (const edge of graph.edges) {
    register(byNode, edge.fromId, edge, 0, 1);
    register(byNode, edge.toId, edge, edge.points.length - 1, -1);
  }
  const out: UrbanIntersection[] = [];
  for (const node of graph.nodes) {
    if (node.kind === 'attachment') {
      register(byNode, node.id, node.trunk, node.sample, -1);
      register(byNode, node.id, node.trunk, node.sample, 1);
    }
    const branches = byNode.get(node.id) ?? [];
    if (branches.length < 2) continue;
    const isCorner =
      branches.length === 2 &&
      Math.abs(
        branches[0]!.dir[0] * branches[1]!.dir[0] + branches[0]!.dir[1] * branches[1]!.dir[1],
      ) < 0.85;
    if (branches.length < 3 && !isCorner && node.kind !== 'plaza') continue;
    const maxW = Math.max(...branches.map((b) => b.edge.width));
    const boxHalf = maxW * 0.5 + 0.5;
    const crossingEnd = boxHalf + 2.2;
    const crossingRadius = Math.hypot(
      crossingEnd,
      Math.max(...branches.map((b) => b.crossingHalfWidth)),
    );
    out.push({ node, boxHalf, crossingEnd, crossingRadius, branches });
  }
  return out;
};

export const JUNCTION_PAD = { secondary: 2.6, arterial: 2.9, vehicle: 4.8 } as const;

type JunctionPad = (typeof JUNCTION_PAD)[keyof typeof JUNCTION_PAD];

export interface UrbanJunctions {
  readonly ordered: readonly UrbanIntersection[];
  near(x: number, z: number, pad: JunctionPad): boolean;
}

const byGraph = new WeakMap<StreetGraphPlan, UrbanJunctions>();

/** Index each centre once by clearance reach. Signals and crosswalks retain street graph order. */
export const urbanJunctions = (graph: StreetGraphPlan): UrbanJunctions => {
  const cached = byGraph.get(graph);
  if (cached) return cached;
  const ordered = collectUrbanIntersections(graph);
  const bins = new WorldReachTieredBins<UrbanIntersection>(16);
  for (const ix of ordered) {
    bins.add(...ix.node.pos, ix.boxHalf, ix);
  }
  const index: UrbanJunctions = {
    ordered,
    near(x, z, pad) {
      return bins.someNear(
        x,
        z,
        pad,
        (ix) => Math.hypot(x - ix.node.pos[0], z - ix.node.pos[1]) <= ix.boxHalf + pad,
      );
    },
  };
  byGraph.set(graph, index);
  return index;
};

export interface ShoreMasks {
  readonly lakeMask: Uint8Array;
  readonly oceanMask: Uint8Array;
}

type ShoreKind = 'lake' | 'oceanShore';

type ShorePath = {
  readonly kind: ShoreKind;
  readonly points: readonly Vec3[];
  readonly seed: string;
};

type Edge = { readonly from: number; readonly to: number; readonly level: number };

type EdgeBuckets = Map<string, Edge[]>;

const SIDES = [
  { dx: 0, dz: -1, x: -1, z: -1, endX: 1, endZ: -1 },
  { dx: 1, dz: 0, x: 1, z: -1, endX: 1, endZ: 1 },
  { dx: 0, dz: 1, x: 1, z: 1, endX: -1, endZ: 1 },
  { dx: -1, dz: 0, x: -1, z: 1, endX: -1, endZ: -1 },
] as const;

const appendShoreEdges = (
  hf: WorldHeightfield,
  mask: Uint8Array,
  x: number,
  z: number,
  level: number,
  buckets: EdgeBuckets,
): void => {
  const n = hf.gridSize;
  const stride = n * 2 + 1;
  for (const side of SIDES) {
    const nx = x + side.dx;
    const nz = z + side.dz;
    if (nx < 0 || nz < 0 || nx >= n || nz >= n || mask[nz * n + nx]) continue;
    // Work in half-cell coordinates so adjacent shore edges share exact endpoints.
    const sx = x * 2 + 1;
    const sz = z * 2 + 1;
    const from = (sz + side.z) * stride + sx + side.x;
    const to = (sz + side.endZ) * stride + sx + side.endX;
    const cx = Math.min(hf.chunksPerAxis - 1, Math.floor(x / hf.chunkQuads));
    const cz = Math.min(hf.chunksPerAxis - 1, Math.floor(z / hf.chunkQuads));
    const key = `${cx}_${cz}`;
    const edges = buckets.get(key) ?? [];
    edges.push({ from, to, level });
    buckets.set(key, edges);
  }
};

const nextEdge = (
  outgoing: ReadonlyMap<number, readonly Edge[]>,
  used: ReadonlySet<Edge>,
  point: number,
): Edge | undefined => outgoing.get(point)?.find((edge) => !used.has(edge));

const shorePoint = (hf: WorldHeightfield, point: number, level: number): Vec3 => {
  const stride = hf.gridSize * 2 + 1;
  const coord = (v: number) =>
    Math.max(-hf.size / 2, Math.min(hf.size / 2, ((v - 1) * hf.cellSize) / 2 - hf.size / 2));
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return [r2(coord(point % stride)), r2(level), r2(coord(Math.floor(point / stride)))];
};

const traceEdges = (hf: WorldHeightfield, edges: readonly Edge[]): readonly (readonly Vec3[])[] => {
  const outgoing = new Map<number, Edge[]>();
  const incoming = new Set(edges.map(({ to }) => to));
  for (const edge of edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  const used = new Set<Edge>();
  const paths: Vec3[][] = [];
  // Start open paths at chunk boundaries before tracing closed loops.
  const starts = [...edges.filter(({ from }) => !incoming.has(from)), ...edges];
  for (const start of starts) {
    if (used.has(start)) continue;
    const points = [shorePoint(hf, start.from, start.level)];
    for (let edge: Edge | undefined = start; edge; edge = nextEdge(outgoing, used, edge.to)) {
      used.add(edge);
      points.push(shorePoint(hf, edge.to, edge.level));
    }
    paths.push(points);
  }
  return paths;
};

export const collectShorePaths = (
  hf: WorldHeightfield,
  masks: ShoreMasks,
): readonly ShorePath[] => {
  const lakeEdges: EdgeBuckets = new Map();
  const oceanEdges: EdgeBuckets = new Map();
  const n = hf.gridSize;
  for (let i = 0; i < Math.max(masks.lakeMask.length, masks.oceanMask.length); i += 1) {
    if (masks.lakeMask[i])
      appendShoreEdges(hf, masks.lakeMask, i % n, Math.floor(i / n), hf.waterLevel[i]!, lakeEdges);
    if (masks.oceanMask[i])
      appendShoreEdges(hf, masks.oceanMask, i % n, Math.floor(i / n), hf.seaLevel, oceanEdges);
  }
  const paths: ShorePath[] = [];
  const byKind = [
    ['lake', lakeEdges],
    ['oceanShore', oceanEdges],
  ] as const;
  for (const [kind, buckets] of byKind) {
    for (const [chunk, edges] of buckets) {
      traceEdges(hf, edges).forEach((points, i) =>
        paths.push({ kind, points, seed: `water_${kind}_${chunk}_${i}` }),
      );
    }
  }
  return paths;
};

type DoorEntry = PlannedVillage['entries'][number];

type Hits = (a: Xz, b: Xz) => boolean;

const PADDING = 0.4;

const samplesHit = (a: Xz, b: Xz, contains: (x: number, z: number) => boolean): boolean => {
  for (let s = 1; s <= 6; s++) {
    const t = s / 7;
    if (contains(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return true;
  }
  return false;
};

const hitsBox =
  (box: DoorEntry['placement']): Hits =>
  (a, b) =>
    samplesHit(a, b, (x, z) => isPointInPlacement(box, x, z, PADDING));

const doorObstructions = (entries: PlannedVillage['entries']): Hits => {
  const occupied = (x: number, z: number) => {
    const point: Xz = [x, z];
    return nearbyStreetPlacements(entries, point, point, PADDING).some(({ value }) =>
      isPointInPlacement(value.placement, x, z, PADDING),
    );
  };
  return (a, b) => samplesHit(a, b, occupied);
};

const obstructionScore = (distance: number, self: Hits, blocked: Hits, door: Xz, pt: Xz) => {
  // A self-hit also incurs the all-buildings penalty. Preserve addition order.
  if (self(door, pt)) return distance + 500 + 250;
  return blocked(door, pt) ? distance + 250 : distance;
};

interface Sample {
  readonly point: Xz;
  readonly ordinal: number;
}

interface Branch extends Sample {
  readonly axis: 0 | 1;
  readonly left: Branch | null;
  readonly right: Branch | null;
}

const partition = (samples: Sample[]): Branch | null => {
  if (!samples.length) return null;
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  for (const {
    point: [x, z],
  } of samples) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const axis = maxX - minX >= maxZ - minZ ? 0 : 1;
  samples.sort((a, b) => a.point[axis] - b.point[axis]);
  const mid = Math.floor(samples.length / 2);
  return {
    ...samples[mid]!,
    axis,
    left: partition(samples.slice(0, mid)),
    right: partition(samples.slice(mid + 1)),
  };
};

interface Search {
  readonly door: Xz;
  readonly self: Hits;
  readonly blocked: Hits;
  target: Xz;
  score: number;
  order: number;
}

const search = (node: Branch | null, query: Search): void => {
  if (!node) return;
  const { point, axis, left, right, ordinal } = node;
  const { door, self, blocked } = query;
  const delta = door[axis] - point[axis];
  search(delta < 0 ? left : right, query);
  if (Math.abs(delta) > query.score) return;
  const distance = Math.hypot(door[0] - point[0], door[1] - point[1]);
  if (distance <= query.score) {
    const cost = obstructionScore(distance, self, blocked, door, point);
    if (cost < query.score || (cost === query.score && ordinal < query.order)) {
      query.target = point;
      query.score = cost;
      query.order = ordinal;
    }
  }
  if (Math.abs(delta) <= query.score) search(delta < 0 ? right : left, query);
};

/** One spatial index per village. Penalties are nonnegative, so a split plane
 * bounds the far side's score. Equal scores still need the original graph order. */
const indexStreetPoints = (village: PlannedVillage) => {
  const samples: Sample[] = [];
  for (const edge of village.streetGraph.edges) {
    for (const point of edge.points) samples.push({ point, ordinal: samples.length });
  }
  const root = partition(samples);
  return (entry: DoorEntry, blocked: Hits) => {
    const query: Search = {
      door: entry.doorThreshold,
      self: hitsBox(entry.placement),
      blocked,
      target: village.plazaCenter,
      score: Infinity,
      order: Infinity,
    };
    search(root, query);
    return { target: query.target, score: query.score };
  };
};

const buildDoorWaypoints = (
  target: Xz,
  door: Xz,
  entry: DoorEntry,
  blocked: Hits,
): readonly Xz[] => {
  const itarget: Xz = [Math.round(target[0]), Math.round(target[1])];
  const idoor: Xz = [Math.round(door[0]), Math.round(door[1])];
  const rad = (entry.placement.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.round(Math.sin(rad)), Math.round(Math.cos(rad))];
  const doorOut: Xz = [idoor[0] + fx, idoor[1] + fz];
  const waypoints: Xz[] = [itarget];
  const self = hitsBox(entry.placement);
  if (self(itarget, doorOut)) {
    const [rx, rz] = [fz, -fx];
    const hw = Math.ceil(entry.placement.footprint[0] * 0.5) + 3;
    const hd = Math.ceil(entry.placement.footprint[1] * 0.5) + 3;
    const side =
      (itarget[0] - entry.placement.position[0]) * rx +
        (itarget[1] - entry.placement.position[2]) * rz >=
      0
        ? 1
        : -1;
    waypoints.push([
      Math.round(entry.placement.position[0] + rx * side * hw + fx * hd),
      Math.round(entry.placement.position[2] + rz * side * hw + fz * hd),
    ]);
  }
  const last = waypoints[waypoints.length - 1]!;
  if (last[0] !== doorOut[0] && last[1] !== doorOut[1]) {
    const elbowA: Xz = [doorOut[0], last[1]];
    const elbowB: Xz = [last[0], doorOut[1]];
    const hits = (elbow: Xz, test: Hits) => test(last, elbow) || test(elbow, doorOut);
    const cost = (elbow: Xz) => Number(hits(elbow, self)) * 2 + Number(hits(elbow, blocked));
    waypoints.push(cost(elbowA) <= cost(elbowB) ? elbowA : elbowB);
  }
  if (Math.hypot(doorOut[0] - last[0], doorOut[1] - last[1]) >= 1) waypoints.push(doorOut);
  waypoints.push(idoor);
  return waypoints;
};

/** One step on the metre raster used to sample and grade village lanes. */
const LANE_MIN_VERTEX_SPACING = 1;

const lanePoints = (
  points: readonly Xz[],
  id: string,
  village: PlannedVillage,
  file: string,
): readonly Xz[] => {
  // Keep both endpoints, including a short final leg. Only copy if a sample drops.
  let kept: Xz[] | undefined;
  let prev = points[0]!;
  for (let i = 1; i < points.length - 1; i++) {
    const point = points[i]!;
    if (Math.hypot(point[0] - prev[0], point[1] - prev[1]) < LANE_MIN_VERTEX_SPACING) {
      kept ??= points.slice(0, i);
    } else {
      kept?.push(point);
      prev = point;
    }
  }
  kept?.push(points[points.length - 1]!);
  const result = kept ?? points;
  if (!result.some(([x, z]) => x !== result[0]![0] || z !== result[0]![1]))
    return failWorldLayout(
      file,
      village.span,
      'at least two distinct vertices for lane ' + id,
      'degenerate polyline',
    );
  return result;
};

type StripPoint = Xz | WorldCompiledLane['points'][number];

const zOf = (p: StripPoint) => (p.length === 2 ? p[1] : p[2]);

const resolveLockedStripElevs = (
  pts: readonly StripPoint[],
  env: VillageTerrainEnv,
  endY: number | undefined,
  buildingsMask: BuildingMask | undefined,
  roadCoreLock: RoadCoreLock | undefined,
): (number | null)[] =>
  Array.from({ length: pts.length }, (_, i) => {
    const p = pts[i]!;
    const idx = gridCellIndex(env, p[0], zOf(p));
    if (roadCoreLock?.[idx] || buildingsMask?.[idx]) return Math.round(env.heights[idx]!);
    if (i === pts.length - 1 && endY !== undefined) return Math.round(endY);
    if ((i === 0 || i === pts.length - 1) && env.lockedPads[idx])
      return Math.round(env.heights[idx]!);
    return null;
  });

const clampStripNeighborSteps = (rawH: number[], locked: readonly (number | null)[]): void => {
  for (let i = rawH.length - 2; i >= 0; i -= 1) {
    rawH[i] = locked[i] ?? Math.max(rawH[i + 1]! - 1, Math.min(rawH[i + 1]! + 1, rawH[i]!));
  }
  for (let i = 1; i < rawH.length; i += 1) {
    rawH[i] = locked[i] ?? Math.max(rawH[i - 1]! - 1, Math.min(rawH[i - 1]! + 1, rawH[i]!));
  }
};

const smoothAndClampStripElevations = (
  pts: readonly StripPoint[],
  env: VillageTerrainEnv,
  endY?: number,
  buildingsMask?: BuildingMask,
  roadCoreLock?: RoadCoreLock,
): number[] => {
  const locked = resolveLockedStripElevs(pts, env, endY, buildingsMask, roadCoreLock);
  const rawH = Array.from(
    { length: pts.length },
    (_, i) =>
      locked[i] ??
      Math.round(sampleGridBilinear(env.heights, env.gridSize, env.size, pts[i]![0], zOf(pts[i]!))),
  );
  for (let pass = 0; pass < 8; pass += 1) {
    for (let i = 1; i < rawH.length - 1; i += 1) {
      rawH[i] = locked[i] ?? Math.round((rawH[i - 1]! + rawH[i]! + rawH[i + 1]!) / 3);
    }
  }
  clampStripNeighborSteps(rawH, locked);
  return rawH;
};

const paintStripIdx = (
  idx: number,
  dist: number,
  sy: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  bestDist: Map<number, number>,
  roadCoreLock?: RoadCoreLock,
): void => {
  if (isWetCell(env, idx) || buildingsMask[idx]) return;
  if (!roadCoreLock?.[idx] && dist < (bestDist.get(idx) ?? Infinity)) {
    bestDist.set(idx, dist);
    env.heights[idx] = clampAboveNeighborWater(env, idx, sy);
  }
  applyRoadLayer(env, idx, 0.94, surface);
};

const paintStripSegment = (
  prev: StripPoint,
  cur: StripPoint,
  prevY: number,
  curY: number,
  halfW: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  bestDist: Map<number, number>,
  roadCoreLock?: RoadCoreLock,
): void => {
  rasterizePavingSegment(env, prev[0], zOf(prev), cur[0], zOf(cur), halfW, (innerW) => ({
    minDistance: 0,
    maxDistance: innerW,
    paint: (idx, dist, t) =>
      paintStripIdx(
        idx,
        dist,
        Math.round(prevY + (curY - prevY) * t),
        surface,
        env,
        buildingsMask,
        bestDist,
        roadCoreLock,
      ),
  }));
};

const paintStreetStrip = (
  pts: readonly StripPoint[],
  width: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  endY?: number,
  roadCoreLock?: RoadCoreLock,
): number[] => {
  const halfW = width * 0.5;

  const rawH = smoothAndClampStripElevations(pts, env, endY, buildingsMask, roadCoreLock);
  const bestDist = new Map<number, number>();
  for (let i = 1; i < pts.length; i += 1) {
    const p = pts[i]!;
    const y = rawH[i]!;

    paintStripSegment(
      pts[i - 1]!,
      p,
      rawH[i - 1]!,
      y,
      halfW,
      surface,
      env,
      buildingsMask,
      bestDist,
      roadCoreLock,
    );
  }
  return rawH;
};

const stampStreetStrip = (
  pts: readonly Xz[],
  width: number,
  surface: number,
  env: VillageTerrainEnv,
  mask: BuildingMask,
  endY?: number,
) => {
  const heights = paintStreetStrip(pts, width, surface, env, mask, endY);
  return pts.map(([x, z], i) => [x, heights[i]!, z] as const);
};

type Entry = PlannedVillage['entries'][number];

const firstEntries = (entries: PlannedVillage['entries']) => {
  const byAlias = new Map<string, Entry>();
  for (const entry of entries) {
    const { alias } = entry.placement;
    if (!byAlias.has(alias)) byAlias.set(alias, entry);
  }
  return byAlias;
};

const buildStreetLane = (
  edge: StreetEdge,
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): WorldCompiledLane => {
  const pts = stampStreetStrip(edge.points, edge.width, edge.surface, env, buildingsMask);
  prepareLaneGrade(pts, env, buildingsMask)();
  const sidewalks = village.theme.features.sidewalks;
  const boundary = streetSection(village.theme, edge).edge;
  const compiled: WorldCompiledLane = {
    id: edge.id,
    rank: edge.rank,
    isStepped: sidewalks ? false : edge.isStepped,
    width: edge.width,
    ...(sidewalks ? { sidewalkWidthM: 1.5 } : {}),
    ...(boundary.kind === 'curb' ? { curbHeightM: boundary.height } : {}),
    points: pts,
  };
  bakeLaneCurbBorders(village, compiled, env, buildingsMask);
  return compiled;
};

const sampleDoorLaneMidPoints = (waypoints: readonly Xz[]): readonly Xz[] => {
  const midPts: Xz[] = [];
  for (let w = 1; w < waypoints.length; w += 1) {
    const [wa, wb] = [waypoints[w - 1]!, waypoints[w]!];
    const steps = Math.max(
      1,
      Math.ceil(Math.hypot(wb[0] - wa[0], wb[1] - wa[1]) / LANE_MIN_VERTEX_SPACING),
    );
    for (let i = w === 1 ? 0 : 1; i <= steps; i += 1) {
      const t = i / steps;
      midPts.push([
        Math.round(wa[0] + (wb[0] - wa[0]) * t),
        Math.round(wa[1] + (wb[1] - wa[1]) * t),
      ]);
    }
  }
  return midPts;
};

// A neighbouring footprint can occupy a corner of the threshold. The
// connector may meet the same doorway one metre to either side, within its
// half-width. Never shift a wet threshold onto dry land.
const doorApproaches = (
  entry: Entry,
  env: VillageTerrainEnv,
  mask: BuildingMask,
): readonly Xz[] => {
  const door = entry.doorThreshold;
  const idx = gridCellIndex(env, ...door);
  if (isWetCell(env, idx)) return [];
  if (!mask[idx]) return [door];
  const rad = (entry.placement.facingDeg * Math.PI) / 180;
  const dx = Math.round(Math.cos(rad)),
    dz = -Math.round(Math.sin(rad));
  return [
    [door[0] + dx, door[1] + dz],
    [door[0] - dx, door[1] - dz],
  ];
};

const buildDoorConnectorLane = (
  village: PlannedVillage,
  entry: Entry,
  nearest: ReturnType<typeof indexStreetPoints>,
  blocked: ReturnType<typeof doorObstructions>,
  byAlias: ReadonlyMap<string, Entry>,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  file: string,
): WorldCompiledLane | null => {
  const { target } = nearest(entry, blocked);
  const path = { targetAlias: entry.placement.alias, rank: 'alley', width: 2.4 } as const;
  let midPts: readonly Xz[] | null = null;
  for (const door of doorApproaches(entry, env, buildingsMask)) {
    const rawMid = sampleDoorLaneMidPoints(buildDoorWaypoints(target, door, entry, blocked));
    midPts = detourDoorPath(rawMid, village.entries, env, buildingsMask, path.width);
    if (midPts) break;
  }
  if (!midPts) return null;
  const id = `lane:${village.name}:${entry.placement.alias}`;
  midPts = lanePoints(midPts, id, village, file);
  const threshold = gridCellIndex(env, ...entry.doorThreshold);
  const doorIdx = buildingsMask[threshold]
    ? gridCellIndex(env, ...midPts[midPts.length - 1]!)
    : threshold;
  if (!env.lockedPads[doorIdx]) env.heights[doorIdx] = entry.placement.padElevation;
  const pts = stampStreetStrip(
    midPts,
    path.width,
    doorSurfaceOf(village, byAlias.get(path.targetAlias)),
    env,
    buildingsMask,
    entry.placement.padElevation,
  );
  prepareLaneGrade(pts, env, buildingsMask)();
  const compiled: WorldCompiledLane = {
    id,
    ...path,
    points: pts,
  };
  bakeLaneCurbBorders(village, compiled, env, buildingsMask);
  return compiled;
};

const laneSegmentMask = (
  points: readonly (readonly [number, number, number])[],
  width: number,
): WorldVillageExclusionMask[] => {
  const masks: WorldVillageExclusionMask[] = [];
  for (let i = 1; i < points.length; i += 2) {
    const a = points[i - 1]!;
    const b = points[Math.min(points.length - 1, i + 1)]!;
    const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (len < 0.5) continue;
    masks.push({
      kind: 'lane',
      center: [(a[0] + b[0]) * 0.5, (a[2] + b[2]) * 0.5],
      halfSize: [width * 0.5 + 1.5, len * 0.5 + 1.5],
      rotationDeg: ((Math.atan2(b[0] - a[0], b[2] - a[2]) * 180) / Math.PI + 360) % 360,
    });
  }
  return masks;
};

const collectExclusionMasks = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
): WorldVillageExclusionMask[] => {
  const masks: WorldVillageExclusionMask[] = [
    {
      kind: 'plaza',
      center: village.plazaCenter,
      halfSize: [village.plazaRadius + 2, village.plazaRadius + 2],
      rotationDeg: 0,
    },
  ];
  for (const lane of lanes) masks.push(...laneSegmentMask(lane.points, lane.width));
  for (const p of village.parcels) {
    masks.push({
      kind: p.parcelKind === 'farmland_plot' ? fieldMask : 'parcel',
      center: p.center,
      halfSize: [p.width * 0.5 + 1.0, p.depth * 0.5 + 1.0],
      rotationDeg: p.streetFacingDeg,
    });
  }
  for (const w of village.fortification?.wallSegments ?? []) {
    const len = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1]);
    masks.push({
      kind: 'wall',
      center: [(w.start[0] + w.end[0]) * 0.5, (w.start[1] + w.end[1]) * 0.5],
      halfSize: [w.thickness * 0.5 + 1.5, len * 0.5 + 1.5],
      rotationDeg:
        ((Math.atan2(w.end[0] - w.start[0], w.end[1] - w.start[1]) * 180) / Math.PI + 360) % 360,
    });
  }
  return masks;
};

const gradeAllLanesSimultaneously = (
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  roadCoreLock?: RoadCoreLock,
): void => {
  const grades = lanes.map((lane) =>
    prepareLaneGrade(lane.points, env, buildingsMask, roadCoreLock),
  );
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const grade of grades) if (grade()) changed = true;
    if (!changed) break;
  }
};

/** Re-asserts plaza & street surfaces after external world roads are routed. */
export const reassertVillagePlazaSurface = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  roadCoreLock: RoadCoreLock,
): void => {
  env = { ...env, curbHeightM: village.theme.curb };
  const mask = buildVillageFootprintMask(village, env);
  const authoredRoadway = village.theme.features.sidewalks
    ? undefined
    : keepRoadway(env, village, lanes);
  bakePlazaSurface(village, env, mask, roadCoreLock);
  const roadway = authoredRoadway ?? keepRoadway(env, village, lanes);
  const byAlias = firstEntries(village.entries);
  for (const lane of lanes) {
    const entry = lane.targetAlias === undefined ? undefined : byAlias.get(lane.targetAlias);
    paintStreetStrip(
      lane.points,
      lane.width,
      lane.targetAlias === undefined ? laneSurfaceOf(village, lane) : doorSurfaceOf(village, entry),
      env,
      mask,
      entry?.placement.padElevation,
      roadCoreLock,
    );
  }
  gradeAllLanesSimultaneously(lanes, env, mask, roadCoreLock);
  sealPlacementPads(village, env);
  repaveStreetOrder(village, lanes, env, mask);
  roadway.restore();
  repavePlaza(village, env, mask);
  stampModernUrbanRoadMarkings(village, lanes, env, mask);
  for (const lane of lanes) bakeLaneCurbBorders(village, lane, env, mask);
  for (const entry of village.entries) bakeEntryForecourt(entry, env, mask, village.theme);
  authoredRoadway?.restore(roadCoreLock);
};

/** Bakes hierarchical street graph edges & short door connections directly onto terrain buffers. */
export const compileVillageLanes = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  file: string,
): {
  readonly lanes: readonly WorldCompiledLane[];
  readonly masks: readonly WorldVillageExclusionMask[];
} => {
  env = { ...env, curbHeightM: village.theme.curb };
  const edges = village.streetGraph.edges.map((edge) => {
    const points = lanePoints(edge.points, edge.id, village, file);
    return points === edge.points ? edge : { ...edge, points };
  });
  const buildingsMask = buildVillageFootprintMask(village, env);
  bakePlazaSurface(village, env, buildingsMask);
  const lanes = edges.map((edge) => buildStreetLane(edge, village, env, buildingsMask));
  const nearest = indexStreetPoints({ ...village, streetGraph: { ...village.streetGraph, edges } });
  const blocked = doorObstructions(village.entries);
  const byAlias = firstEntries(village.entries);
  for (const entry of village.entries) {
    const connector = buildDoorConnectorLane(
      village,
      entry,
      nearest,
      blocked,
      byAlias,
      env,
      buildingsMask,
      file,
    );
    if (connector) lanes.push(connector);
  }
  gradeAllLanesSimultaneously(lanes, env, buildingsMask);
  sealPlacementPads(village, env);
  repaveStreetOrder(village, lanes, env, buildingsMask);
  stampModernUrbanRoadMarkings(village, lanes, env, buildingsMask);
  return { lanes, masks: collectExclusionMasks(village, lanes) };
};

const applyUrbanCurbIdx = (
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
  idx: number,
  dist: number,
  curbEdge: number,
  curbEnd: number,
  along: number,
  totalLen: number,
): void => {
  if (isProtected(idx) || isWetCell(env, idx)) return;
  const isCurbBand = dist <= curbEdge;
  const edge = env.roadEdge;
  const kind = edge?.kind ?? 'curb';

  const drain =
    kind === 'gutter' ||
    (kind === 'curb' && along >= 3 && along <= totalLen - 3 && Math.floor(along) % 12 === 6);
  const codes = URBAN_ROAD_SURFACE_CODES;
  if (!isCurbBand || kind === 'none') {
    applyRoadLayer(env, idx, dist <= curbEnd ? 0.78 : 0.42, codes.sidewalkPaver);
    return;
  }
  const verge = drain ? 'drain' : kind === 'curb' ? 'curb' : 'none';
  const surface = drain && kind === 'curb' ? undefined : edge?.surface;
  layEdge(env, idx, verge, surface);
};

const layEdge = (
  env: VillageTerrainEnv,
  idx: number,
  verge: 'drain' | 'curb' | 'none',
  surface?: string,
) => {
  const codes = URBAN_ROAD_SURFACE_CODES;
  const drain = verge === 'drain';
  const targetMask = drain ? 0.85 : 0.84;
  const code = drain
    ? codes.stormDrainGrate
    : verge === 'none'
      ? codes.sidewalkPaver
      : codes.curbStone;
  if (!applyRoadLayer(env, idx, targetMask, code)) return;
  const core = roadSurfaceAt(code).section.coreTile;
  const tile = surface ?? core;
  if (env.roadTiles && (tile !== core || verge === 'none'))
    env.roadTiles[idx] = { code, tile, verge };
};

const stampUrbanCurbSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  halfW: number,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
  sidewalkW: number,
  alongStart: number,
  totalLen: number,
): number => {
  const len = rasterizePavingSegment(env, a[0], a[2], b[0], b[2], halfW, (innerW, length) => {
    const curbEdge = innerW + env.cellSize * 0.95;
    const curbEnd = innerW + Math.max(env.cellSize * 1.5, sidewalkW);
    return {
      minDistance: innerW - 0.12,
      maxDistance: env.hasSidewalks === false ? curbEdge : curbEnd + 0.55,
      paint: (idx, dist, t) =>
        applyUrbanCurbIdx(
          env,
          isProtected,
          idx,
          dist,
          curbEdge,
          curbEnd,
          alongStart + t * length,
          totalLen,
        ),
    };
  });
  return alongStart + len;
};

/** Stamps `paved` curb stones, recessed storm-drain grates, and sidewalk pavers along a street. */
const bakeModernUrbanCurbBorders = (
  lane: WorldCompiledLane,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
): void => {
  const halfW = lane.width * 0.5;
  const sidewalkW = lane.sidewalkWidthM ?? 0;
  const totalLen = laneLength(lane.points);
  let along = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    along = stampUrbanCurbSegment(
      lane.points[i - 1]!,
      lane.points[i]!,
      halfW,
      env,
      isProtected,
      sidewalkW,
      along,
      totalLen,
    );
  }
};
