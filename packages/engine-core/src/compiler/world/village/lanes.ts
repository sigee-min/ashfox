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
  COBBLE_SURFACE,
  bakeEntryForecourt,
  bakeLaneCurbBorders,
  bakePlazaSurface,
  buildRoadCoreLock,
  gradeLaneOneBlockSteps,
} from './curbing';

const buildVillageFootprintMask = (village: PlannedVillage, env: VillageTerrainEnv): Uint8Array => {
  const mask = new Uint8Array(env.gridSize * env.gridSize);
  const boxes = [
    ...village.entries.map((e) => e.placement),
    ...village.synthBuildings.map((b) => ({
      position: b.position,
      facingDeg: b.facingDeg,
      footprint: b.footprint,
    })),
  ];
  for (const box of boxes) {
    const reach = Math.hypot(box.footprint[0], box.footprint[1]) * 0.5 + 1.2;
    for (let gz = 0; gz < env.gridSize; gz += 1) {
      const wz = gridWorldCoord(gz, env.gridSize, env.size);
      if (Math.abs(wz - box.position[2]) > reach) continue;
      for (let gx = 0; gx < env.gridSize; gx += 1) {
        const wx = gridWorldCoord(gx, env.gridSize, env.size);
        if (isPointInPlacement(box, wx, wz, 0.0)) mask[gz * env.gridSize + gx] = 1;
      }
    }
  }
  return mask;
};

const smoothAndClampStripElevations = (
  pts: readonly Xz[],
  env: VillageTerrainEnv,
  endY?: number,
): number[] => {
  const locked = pts.map((p) => {
    const idx = gridCellIndex(env, p[0], p[1]);
    return env.lockedPads[idx] ? Math.round(env.heights[idx]!) : null;
  });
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
  for (let i = rawH.length - 2; i >= 0; i -= 1) {
    rawH[i] = locked[i] ?? Math.max(rawH[i + 1]! - 1, Math.min(rawH[i + 1]! + 1, rawH[i]!));
  }
  for (let i = 1; i < rawH.length; i += 1) {
    rawH[i] = locked[i] ?? Math.max(rawH[i - 1]! - 1, Math.min(rawH[i - 1]! + 1, rawH[i]!));
  }
  return rawH;
};

const paintStripSample = (
  wx: number,
  wz: number,
  dist: number,
  sy: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  bestDist: Map<number, number>,
  roadCoreLock?: Uint8Array,
): void => {
  const idx = gridCellIndex(env, wx, wz);
  if (isWetCell(env, idx) || buildingsMask[idx]) return;
  if (!env.lockedPads[idx] && !roadCoreLock?.[idx] && dist < (bestDist.get(idx) ?? Infinity)) {
    bestDist.set(idx, dist);
    env.heights[idx] = clampAboveNeighborWater(env, idx, sy);
  }
  if (env.roadMask[idx]! < 0.94) {
    env.roadMask[idx] = 0.94;
    env.roadSurface[idx] = surface;
  }
};

const paintStripDisk = (
  sx: number,
  sz: number,
  sy: number,
  halfW: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  bestDist: Map<number, number>,
  roadCoreLock?: Uint8Array,
): void => {
  for (let dz = -halfW; dz <= halfW; dz += 0.6) {
    for (let dx = -halfW; dx <= halfW; dx += 0.6) {
      const dist = Math.hypot(dx, dz);
      if (dist <= halfW) {
        paintStripSample(
          sx + dx,
          sz + dz,
          dist,
          sy,
          surface,
          env,
          buildingsMask,
          bestDist,
          roadCoreLock,
        );
      }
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
  const rawH = smoothAndClampStripElevations(pts, env, endY);
  const bestDist = new Map<number, number>();
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i]!;
    const y = rawH[i]!;
    out.push([p[0], y, p[1]]);
    if (i === 0) continue;
    const prev = pts[i - 1]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(p[0] - prev[0], p[1] - prev[1]) / 0.7));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      paintStripDisk(
        prev[0] + (p[0] - prev[0]) * t,
        prev[1] + (p[1] - prev[1]) * t,
        Math.round(rawH[i - 1]! + (y - rawH[i - 1]!) * t),
        halfW,
        surface,
        env,
        buildingsMask,
        bestDist,
        roadCoreLock,
      );
    }
  }
  return out;
};

const buildStreetLane = (
  edge: StreetEdge,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): WorldCompiledLane => {
  const pts = stampStreetStrip(edge.points, edge.width, edge.surface, env, buildingsMask);
  gradeLaneOneBlockSteps(pts, env);
  const compiled: WorldCompiledLane = {
    id: edge.id,
    rank: edge.rank,
    isStepped: edge.isStepped,
    width: edge.width,
    points: pts,
  };
  bakeLaneCurbBorders(compiled, env, buildingsMask);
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

const nearestStreetPoint = (
  village: PlannedVillage,
  door: Xz,
  box: PlannedVillage['entries'][number]['placement'],
): Xz => {
  let best = village.plazaCenter;
  let bestScore = Infinity;
  for (const edge of village.streetGraph.edges) {
    for (const pt of edge.points) {
      const penalty = lineIntersectsBox(door, pt, box) ? 500 : 0;
      const d = Math.hypot(door[0] - pt[0], door[1] - pt[1]) + penalty;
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
  env: VillageTerrainEnv,
): readonly Xz[] => {
  const waypoints: Xz[] = [target];
  if (lineIntersectsBox(target, door, entry.placement)) {
    const rad = (entry.placement.facingDeg * Math.PI) / 180;
    const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
    const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
    const hw = entry.placement.footprint[0] * 0.5 + 2.5;
    const hd = entry.placement.footprint[1] * 0.5 + 2.5;
    const side =
      (target[0] - entry.placement.position[0]) * rx +
        (target[1] - entry.placement.position[2]) * rz >=
      0
        ? 1
        : -1;
    waypoints.push([
      entry.placement.position[0] + rx * side * hw + fx * hd,
      entry.placement.position[2] + rz * side * hw + fz * hd,
    ]);
  }
  const rad = (entry.placement.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  const doorOut: Xz = [door[0] + fx * 1.6, door[1] + fz * 1.6];
  if (Math.hypot(doorOut[0] - target[0], doorOut[1] - target[1]) > 1.2) {
    waypoints.push(doorOut);
  }
  waypoints.push(door);
  if (waypoints.length <= 3) {
    const startH = Math.round(
      sampleGridBilinear(env.heights, env.gridSize, env.size, target[0], target[1]),
    );
    const dh = Math.abs(entry.placement.padElevation - startH);
    const [dx, dz] = [door[0] - target[0], door[1] - target[1]];
    const dist = Math.hypot(dx, dz);
    if (dh >= 1 && dist < (dh + 2) * env.cellSize + 2.0 && dist > 0.2) {
      const lateral = Math.max(2.5, (dh + 2) * env.cellSize + 2.0 - dist);
      waypoints.splice(1, 0, [
        (target[0] + door[0]) * 0.5 + (-dz / dist) * lateral,
        (target[1] + door[1]) * 0.5 + (dx / dist) * lateral,
      ]);
    }
  }
  return waypoints;
};

const sampleDoorLaneMidPoints = (waypoints: readonly Xz[]): readonly Xz[] => {
  const midPts: Xz[] = [];
  for (let w = 1; w < waypoints.length; w += 1) {
    const [wa, wb] = [waypoints[w - 1]!, waypoints[w]!];
    const steps = Math.max(1, Math.ceil(Math.hypot(wb[0] - wa[0], wb[1] - wa[1]) / 1.5));
    for (let i = w === 1 ? 0 : 1; i <= steps; i += 1) {
      const t = i / steps;
      midPts.push([wa[0] + (wb[0] - wa[0]) * t, wa[1] + (wb[1] - wa[1]) * t]);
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
  const midPts = sampleDoorLaneMidPoints(buildDoorWaypoints(target, door, entry, env));
  const pts = stampStreetStrip(
    midPts,
    2.4,
    COBBLE_SURFACE,
    env,
    buildingsMask,
    entry.placement.padElevation,
  );
  gradeLaneOneBlockSteps(pts, env);
  const compiled: WorldCompiledLane = {
    id: `lane:${village.name}:${entry.placement.alias}`,
    targetAlias: entry.placement.alias,
    rank: 'alley',
    width: 2.4,
    points: pts,
  };
  bakeLaneCurbBorders(compiled, env, buildingsMask);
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
  roadCoreLock?: Uint8Array,
): void => {
  for (let pass = 0; pass < 2; pass += 1) {
    for (const lane of lanes) gradeLaneOneBlockSteps(lane.points, env, roadCoreLock);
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
  bakePlazaSurface(village, env, mask, roadCoreLock);
  for (const lane of lanes) {
    const entry = lane.targetAlias
      ? village.entries.find((e) => e.placement.alias === lane.targetAlias)
      : undefined;
    stampStreetStrip(
      lane.points.map(([x, , z]) => [x, z] as const),
      lane.width,
      lane.rank === 'avenue' ? 2 : COBBLE_SURFACE,
      env,
      mask,
      entry?.placement.padElevation,
      roadCoreLock,
    );
  }
  gradeAllLanesSimultaneously(lanes, env, roadCoreLock);
  for (const lane of lanes) bakeLaneCurbBorders(lane, env, mask);
  for (const entry of village.entries) bakeEntryForecourt(entry, env, mask);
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
    buildStreetLane(edge, env, buildingsMask),
  );
  for (const entry of village.entries) {
    lanes.push(buildDoorConnectorLane(village, entry, env, buildingsMask));
  }
  gradeAllLanesSimultaneously(lanes, env);
  return { lanes, masks: collectExclusionMasks(village, lanes) };
};
