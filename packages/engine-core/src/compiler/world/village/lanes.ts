import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldCompiledLane, WorldCompiledRoad, WorldVillageExclusionMask } from '../contract';
import { isPointInPlacement } from '../footprint';
import { gridWorldCoord, sampleGridBilinear } from '../noise';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  isWetCell,
  type PlannedVillage,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import {
  bakeEntryForecourt,
  bakeLaneCurbBorders,
  bakePlazaSurface,
  buildRoadCoreLock,
  gradeLaneOneBlockSteps,
} from './curbing';
import { buildVillageFootprintMask, sealPlacementPads } from './padSeal';
import {
  keepRoadway,
  laneSurfaceOf,
  repavePlaza,
  repaveStreetOrder,
  stampModernUrbanRoadMarkings,
} from './paving';
import { detourGraphEdgesAroundEntries } from './streetDetour';

const resolveLockedStripElevs = (
  pts: readonly Xz[],
  env: VillageTerrainEnv,
  endY: number | undefined,
  buildingsMask: Uint8Array | undefined,
  roadCoreLock: Uint8Array | undefined,
): (number | null)[] =>
  pts.map((p, i) => {
    const idx = gridCellIndex(env, p[0], p[1]);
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
  pts: readonly Xz[],
  env: VillageTerrainEnv,
  endY?: number,
  buildingsMask?: Uint8Array,
  roadCoreLock?: Uint8Array,
): number[] => {
  const locked = resolveLockedStripElevs(pts, env, endY, buildingsMask, roadCoreLock);
  const rawH = pts.map(
    (p, i) =>
      locked[i] ?? Math.round(sampleGridBilinear(env.heights, env.gridSize, env.size, p[0], p[1])),
  );
  if (endY !== undefined && rawH.length > 0 && locked[rawH.length - 1] === null) {
    rawH[rawH.length - 1] = endY;
  }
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
  buildingsMask: Uint8Array,
  bestDist: Map<number, number>,
  roadCoreLock?: Uint8Array,
): void => {
  if (isWetCell(env, idx) || buildingsMask[idx]) return;
  if (!roadCoreLock?.[idx] && dist < (bestDist.get(idx) ?? Infinity)) {
    bestDist.set(idx, dist);
    env.heights[idx] = clampAboveNeighborWater(env, idx, sy);
  }
  if (env.roadMask[idx]! < 0.94) {
    env.roadMask[idx] = 0.94;
    env.roadSurface[idx] = surface;
  }
};

const paintStripSegment = (
  prev: Xz,
  cur: Xz,
  prevY: number,
  curY: number,
  halfW: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  bestDist: Map<number, number>,
  roadCoreLock?: Uint8Array,
): void => {
  const [vx, vz] = [cur[0] - prev[0], cur[1] - prev[1]];
  const len2 = vx * vx + vz * vz;
  const len = Math.sqrt(len2);
  const diagPad = len > 1e-4 ? 0.22 * ((Math.abs(vx) + Math.abs(vz)) / len - 1) * env.cellSize : 0;
  const effHalfW = halfW + diagPad;
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  const minX = Math.max(
    0,
    Math.floor((Math.min(prev[0], cur[0]) - effHalfW + half) / env.cellSize),
  );
  const maxX = Math.min(
    maxG,
    Math.ceil((Math.max(prev[0], cur[0]) + effHalfW + half) / env.cellSize),
  );
  const minZ = Math.max(
    0,
    Math.floor((Math.min(prev[1], cur[1]) - effHalfW + half) / env.cellSize),
  );
  const maxZ = Math.min(
    maxG,
    Math.ceil((Math.max(prev[1], cur[1]) + effHalfW + half) / env.cellSize),
  );
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const t = len2 > 1e-8 ? clamp01(((wx - prev[0]) * vx + (wz - prev[1]) * vz) / len2) : 0;
      const dist = Math.hypot(wx - (prev[0] + vx * t), wz - (prev[1] + vz * t));
      if (dist > effHalfW) continue;
      paintStripIdx(
        row + gx,
        dist,
        Math.round(prevY + (curY - prevY) * t),
        surface,
        env,
        buildingsMask,
        bestDist,
        roadCoreLock,
      );
    }
  }
};

const stampStreetStrip = (
  pts: readonly Xz[],
  width: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  endY?: number,
  roadCoreLock?: Uint8Array,
): readonly (readonly [number, number, number])[] => {
  const halfW = width * 0.5;
  const out: [number, number, number][] = [];
  const rawH = smoothAndClampStripElevations(pts, env, endY, buildingsMask, roadCoreLock);
  const bestDist = new Map<number, number>();
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i]!;
    const y = rawH[i]!;
    out.push([p[0], y, p[1]]);
    if (i === 0) continue;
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
  return out;
};

const buildStreetLane = (
  edge: StreetEdge,
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): WorldCompiledLane => {
  const pts = stampStreetStrip(edge.points, edge.width, edge.surface, env, buildingsMask);
  gradeLaneOneBlockSteps(pts, env, buildingsMask);
  const isModern = village.regime === 'modern_urban';
  const compiled: WorldCompiledLane = {
    id: edge.id,
    rank: edge.rank,
    isStepped: isModern ? false : edge.isStepped,
    width: edge.width,
    ...(isModern ? { sidewalkWidthM: 1.5, curbHeightM: 0.18 } : {}),
    points: pts,
  };
  bakeLaneCurbBorders(village, compiled, env, buildingsMask);
  return compiled;
};

const lineIntersectsBox = (
  a: Xz,
  b: Xz,
  box: PlannedVillage['entries'][number]['placement'],
): boolean => {
  for (let s = 1; s <= 6; s += 1) {
    const t = s / 7;
    if (isPointInPlacement(box, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, 0.4)) {
      return true;
    }
  }
  return false;
};

const segmentHitsAnyBuilding = (a: Xz, b: Xz, entries: PlannedVillage['entries']): boolean =>
  entries.some((e) => lineIntersectsBox(a, b, e.placement));

const nearestStreetPoint = (
  village: PlannedVillage,
  door: Xz,
  box: PlannedVillage['entries'][number]['placement'],
): Xz => {
  let best = village.plazaCenter;
  let bestScore = Infinity;
  for (const edge of village.streetGraph.edges) {
    for (const pt of edge.points) {
      const hitSelf = lineIntersectsBox(door, pt, box) ? 500 : 0;
      const hitOther = segmentHitsAnyBuilding(door, pt, village.entries) ? 250 : 0;
      const d = Math.hypot(door[0] - pt[0], door[1] - pt[1]) + hitSelf + hitOther;
      if (d < bestScore) {
        bestScore = d;
        best = pt;
      }
    }
  }
  return best;
};

const buildDoorWaypoints = (
  target: Xz,
  door: Xz,
  entry: PlannedVillage['entries'][number],
  entries: PlannedVillage['entries'],
): readonly Xz[] => {
  const itarget: Xz = [Math.round(target[0]), Math.round(target[1])];
  const idoor: Xz = [Math.round(door[0]), Math.round(door[1])];
  const rad = (entry.placement.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.round(Math.sin(rad)), Math.round(Math.cos(rad))];
  const doorOut: Xz = [idoor[0] + fx, idoor[1] + fz];
  const waypoints: Xz[] = [itarget];
  if (lineIntersectsBox(itarget, doorOut, entry.placement)) {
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
    const hits = (elbow: Xz, boxes: PlannedVillage['entries']) =>
      segmentHitsAnyBuilding(last, elbow, boxes) || segmentHitsAnyBuilding(elbow, doorOut, boxes);
    const cost = (elbow: Xz) => Number(hits(elbow, [entry])) * 2 + Number(hits(elbow, entries));
    waypoints.push(cost(elbowA) <= cost(elbowB) ? elbowA : elbowB);
  }
  if (Math.hypot(doorOut[0] - last[0], doorOut[1] - last[1]) >= 1) waypoints.push(doorOut);
  waypoints.push(idoor);
  return waypoints;
};

const sampleDoorLaneMidPoints = (waypoints: readonly Xz[]): readonly Xz[] => {
  const midPts: Xz[] = [];
  for (let w = 1; w < waypoints.length; w += 1) {
    const [wa, wb] = [waypoints[w - 1]!, waypoints[w]!];
    const steps = Math.max(1, Math.ceil(Math.hypot(wb[0] - wa[0], wb[1] - wa[1])));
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

const buildDoorConnectorLane = (
  village: PlannedVillage,
  entry: PlannedVillage['entries'][number],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): WorldCompiledLane => {
  const door = entry.doorThreshold;
  const target = nearestStreetPoint(village, door, entry.placement);
  const doorIdx = gridCellIndex(env, door[0], door[1]);
  if (!env.lockedPads[doorIdx] && !isWetCell(env, doorIdx))
    env.heights[doorIdx] = entry.placement.padElevation;
  const rawMid = sampleDoorLaneMidPoints(buildDoorWaypoints(target, door, entry, village.entries));
  const detoured = detourGraphEdgesAroundEntries(
    env,
    [
      {
        id: 'door_tmp',
        fromId: 'st',
        toId: 'door',
        rank: 'alley',
        width: 2.4,
        points: rawMid,
        surface: 0,
        isStepped: false,
      },
    ],
    village.entries,
    true,
    true,
  );
  const midPts = detoured[0]?.points ?? rawMid;
  const path = { targetAlias: entry.placement.alias, rank: 'alley', width: 2.4 } as const;
  const pts = stampStreetStrip(
    midPts,
    path.width,
    laneSurfaceOf(village, path),
    env,
    buildingsMask,
    entry.placement.padElevation,
  );
  gradeLaneOneBlockSteps(pts, env, buildingsMask);
  const compiled: WorldCompiledLane = {
    id: `lane:${village.name}:${entry.placement.alias}`,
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
      kind: p.parcelKind === 'farmland_plot' ? 'farm' : 'parcel',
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
  buildingsMask: Uint8Array,
  roadCoreLock?: Uint8Array,
): void => {
  for (let pass = 0; pass < 4; pass += 1) {
    for (const lane of lanes) gradeLaneOneBlockSteps(lane.points, env, buildingsMask, roadCoreLock);
  }
};

/** Re-asserts plaza & street surfaces after external world roads are routed. */
export const reassertVillagePlazaSurface = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  roads: readonly WorldCompiledRoad[] = [],
): void => {
  const roadCoreLock = buildRoadCoreLock(roads, env);
  const mask = buildVillageFootprintMask(village, env);
  const authoredRoadway =
    village.regime === 'modern_urban' ? undefined : keepRoadway(env, village, lanes);
  bakePlazaSurface(village, env, mask, roadCoreLock);
  const roadway = authoredRoadway ?? keepRoadway(env, village, lanes);
  for (const lane of lanes) {
    const entry = lane.targetAlias
      ? village.entries.find((e) => e.placement.alias === lane.targetAlias)
      : undefined;
    stampStreetStrip(
      lane.points.map(([x, , z]) => [x, z] as const),
      lane.width,
      laneSurfaceOf(village, lane),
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
  for (const entry of village.entries) bakeEntryForecourt(entry, env, mask, village.regime);
  authoredRoadway?.restore(roadCoreLock);
};

/** Bakes hierarchical street graph edges & short door connections directly onto terrain buffers. */
export const compileVillageLanes = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
): {
  readonly lanes: readonly WorldCompiledLane[];
  readonly masks: readonly WorldVillageExclusionMask[];
} => {
  const buildingsMask = buildVillageFootprintMask(village, env);
  bakePlazaSurface(village, env, buildingsMask);
  const lanes: WorldCompiledLane[] = village.streetGraph.edges.map((edge) =>
    buildStreetLane(edge, village, env, buildingsMask),
  );
  for (const entry of village.entries) {
    lanes.push(buildDoorConnectorLane(village, entry, env, buildingsMask));
  }
  gradeAllLanesSimultaneously(lanes, env, buildingsMask);
  sealPlacementPads(village, env);
  repaveStreetOrder(village, lanes, env, buildingsMask);
  return { lanes, masks: collectExclusionMasks(village, lanes) };
};
