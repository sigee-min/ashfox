import { compareText } from '@ashfox/internal-contracts';
import { streetSection } from '../roadSurface';
import { fieldMask } from '../contract';
import { failWorldLayout } from '../../../project/world/parseSpec';
import type { WorldCompiledLane, WorldVillageExclusionMask } from '../contract';
import { indexStreetPoints, buildDoorWaypoints, doorObstructions } from './doorConnections';
import { sampleGridBilinear } from '../noise';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  isWetCell,
  type PlannedVillage,
  type StreetEdge,
  type BuildingMask,
  type RoadCoreLock,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import {
  bakeEntryForecourt,
  bakeLaneCurbBorders,
  bakePlazaSurface,
  prepareLaneGrade,
} from './curbing';
import { buildVillageFootprintMask, sealPlacementPads } from './padSeal';
import {
  keepRoadway,
  doorSurfaceOf,
  laneSurfaceOf,
  repavePlaza,
  repaveStreetOrder,
  stampModernUrbanRoadMarkings,
} from './paving';
import { detourDoorPath } from './streetDetour';
import { applyRoadLayer, rasterizePavingSegment } from './urbanCurb';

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
  const paintIdx = (idx: number, dist: number, sy: number) => {
    if (isWetCell(env, idx) || buildingsMask[idx]) return;
    if (!roadCoreLock?.[idx] && dist < (bestDist.get(idx) ?? Infinity)) {
      bestDist.set(idx, dist);
      env.heights[idx] = clampAboveNeighborWater(env, idx, sy);
    }
    applyRoadLayer(env, idx, 0.94, surface);
  };
  for (let i = 1; i < pts.length; i += 1) {
    const [prev, cur, prevY, curY] = [pts[i - 1]!, pts[i]!, rawH[i - 1]!, rawH[i]!];
    rasterizePavingSegment(env, prev[0], zOf(prev), cur[0], zOf(cur), halfW, (innerW) => ({
      minDistance: 0,
      maxDistance: innerW,
      paint: (idx, dist, t) => paintIdx(idx, dist, Math.round(prevY + (curY - prevY) * t)),
    }));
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

const gradeSealAndRepaveStreets = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
  roadCoreLock?: RoadCoreLock,
): void => {
  gradeAllLanesSimultaneously(lanes, env, buildingsMask, roadCoreLock);
  sealPlacementPads(village, env);
  repaveStreetOrder(village, lanes, env, buildingsMask);
};

const lanePriority = (lane: WorldCompiledLane): number =>
  lane.targetAlias !== undefined ? 0 : lane.rank === 'avenue' ? 2 : 1;

const orderedLanes = (lanes: readonly WorldCompiledLane[]): readonly WorldCompiledLane[] =>
  [...lanes].sort((a, b) => lanePriority(b) - lanePriority(a) || compareText(a.id, b.id));

const majoritySurface = (surfaces: readonly number[]): number => {
  let best = surfaces[0]!;
  let bestCount = 0;
  for (const s of surfaces) {
    let count = 0;
    for (const other of surfaces) if (other === s) count += 1;
    if (count > bestCount || (count === bestCount && s < best)) {
      best = s;
      bestCount = count;
    }
  }
  return best;
};

const fillEnclosedPockets = (env: VillageTerrainEnv, mask: BuildingMask): void => {
  const n = env.gridSize;
  const fills: { readonly idx: number; readonly surface: number; readonly level: number }[] = [];
  for (let gz = 1; gz < n - 1; gz += 1) {
    const row = gz * n;
    for (let gx = 1; gx < n - 1; gx += 1) {
      const idx = row + gx;
      if (mask[idx] || isWetCell(env, idx) || env.roadMask[idx]! >= 0.36) continue;
      const nbs = [idx - 1, idx + 1, idx - n, idx + n];
      if (!nbs.every((ni) => env.roadMask[ni]! >= 0.8)) continue;
      fills.push({
        idx,
        surface: majoritySurface(nbs.map((ni) => env.roadSurface[ni]!)),
        level: Math.min(...nbs.map((ni) => env.roadMask[ni]!)),
      });
    }
  }
  for (const f of fills) applyRoadLayer(env, f.idx, f.level, f.surface);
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
  const sortedLanes = orderedLanes(lanes);
  for (const lane of sortedLanes) {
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
  gradeSealAndRepaveStreets(village, sortedLanes, env, mask, roadCoreLock);
  roadway.restore();
  repavePlaza(village, env, mask);
  stampModernUrbanRoadMarkings(village, sortedLanes, env, mask);
  for (const lane of sortedLanes) bakeLaneCurbBorders(village, lane, env, mask);
  for (const entry of village.entries) bakeEntryForecourt(entry, env, mask, village.theme);
  fillEnclosedPockets(env, mask);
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
  gradeSealAndRepaveStreets(village, lanes, env, buildingsMask);
  stampModernUrbanRoadMarkings(village, lanes, env, buildingsMask);
  return { lanes, masks: collectExclusionMasks(village, lanes) };
};
