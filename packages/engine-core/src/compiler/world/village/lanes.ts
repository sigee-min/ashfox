import { routeAndGradePath } from '../astar';
import type { WorldCompiledLane, WorldVillageExclusionMask } from '../contract';
import { isPointInPlacement } from '../footprint';
import { gridWorldCoord } from '../noise';
import {
  gridCellIndex,
  isWetCell,
  type PlannedVillage,
  type VillageTerrainEnv,
  type Xz,
} from './contract';

const STONE_SURFACE = 2;
const COBBLE_SURFACE = 0;

const isNearAnyDoor = (wx: number, wz: number, entries: PlannedVillage['entries']): boolean => {
  for (const e of entries) {
    if (Math.hypot(wx - e.doorThreshold[0], wz - e.doorThreshold[1]) <= 1.8) return true;
  }
  return false;
};

const isCellBlockedByVillageEntry = (
  wx: number,
  wz: number,
  entry: PlannedVillage['entries'][number],
  entries: PlannedVillage['entries'],
  margin: number,
): boolean => {
  if (isPointInPlacement(entry.placement, wx, wz, 0)) return true;
  return !isNearAnyDoor(wx, wz, entries) && isPointInPlacement(entry.placement, wx, wz, margin);
};

const buildVillageFootprintMask = (village: PlannedVillage, env: VillageTerrainEnv): Uint8Array => {
  const mask = new Uint8Array(env.gridSize * env.gridSize);
  const margin = Math.max(0.75, env.cellSize * 0.5);
  for (const e of village.entries) {
    const reach = Math.hypot(e.placement.footprint[0], e.placement.footprint[1]) * 0.5 + margin + 1;
    for (let gz = 0; gz < env.gridSize; gz += 1) {
      const wz = gridWorldCoord(gz, env.gridSize, env.size);
      if (Math.abs(wz - e.placement.position[2]) > reach) continue;
      for (let gx = 0; gx < env.gridSize; gx += 1) {
        const wx = gridWorldCoord(gx, env.gridSize, env.size);
        if (isCellBlockedByVillageEntry(wx, wz, e, village.entries, margin)) {
          mask[gz * env.gridSize + gx] = 1;
        }
      }
    }
  }
  return mask;
};

const stampPlazaCell = (
  idx: number,
  dist: number,
  village: PlannedVillage,
  env: VillageTerrainEnv,
): void => {
  if (isWetCell(env, idx)) return;
  const hasCenter = village.center !== 'none';
  const inner = hasCenter ? village.plazaRadius * 0.86 : village.plazaRadius * 0.65;
  const outer = hasCenter ? village.plazaRadius + 1.4 : village.plazaRadius + 0.8;
  if (dist <= inner) {
    if (env.roadMask[idx]! < 1) {
      env.roadMask[idx] = 1;
      env.roadSurface[idx] = STONE_SURFACE;
    }
    return;
  }
  const apronMask = hasCenter ? 0.78 : 0.6;
  if (dist <= outer && env.roadMask[idx]! < apronMask) {
    env.roadMask[idx] = apronMask;
    env.roadSurface[idx] = COBBLE_SURFACE;
  }
};

const bakePlazaSurface = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const rad = village.plazaRadius + 1.5;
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
      stampPlazaCell(
        idx,
        Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]),
        village,
        env,
      );
    }
  }
};

const stampForecourtCell = (
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  wx: number,
  wz: number,
  stone: boolean,
): void => {
  const idx = gridCellIndex(env, wx, wz);
  if (buildingsMask[idx] || isWetCell(env, idx)) return;
  const maskVal = stone ? 0.92 : 0.8;
  if (env.roadMask[idx]! < maskVal) {
    env.roadMask[idx] = maskVal;
    env.roadSurface[idx] = stone ? STONE_SURFACE : COBBLE_SURFACE;
  }
};

const forecourtExclusionMask = (
  entry: PlannedVillage['entries'][number],
): WorldVillageExclusionMask => {
  const p = entry.placement;
  const rad = (p.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  const halfLat = Math.min(2.4, Math.max(1.4, p.footprint[0] * 0.3));
  const depthStart = p.footprint[1] * 0.5 + 0.4;
  const depthEnd = p.footprint[1] * 0.5 + 3.2;
  const midD = (depthStart + depthEnd) * 0.5;
  return {
    kind: 'lane',
    center: [p.position[0] + fx * midD, p.position[2] + fz * midD],
    halfSize: [halfLat + 0.8, (depthEnd - depthStart) * 0.5 + 0.8],
    rotationDeg: p.facingDeg,
  };
};

const bakeEntryForecourt = (
  entry: PlannedVillage['entries'][number],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const p = entry.placement;
  const rad = (p.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
  const halfLat = Math.min(2.4, Math.max(1.4, p.footprint[0] * 0.3));
  const depthStart = p.footprint[1] * 0.5 + 0.4;
  const depthEnd = p.footprint[1] * 0.5 + 3.2;
  const step = Math.max(0.5, env.cellSize * 0.5);
  for (let d = depthStart; d <= depthEnd; d += step) {
    for (let l = -halfLat; l <= halfLat; l += step) {
      const wx = p.position[0] + fx * d + rx * l;
      const wz = p.position[2] + fz * d + rz * l;
      stampForecourtCell(env, buildingsMask, wx, wz, d <= depthStart + 1.6);
    }
  }
};

export const reassertVillagePlazaSurface = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
): void => {
  const mask = buildVillageFootprintMask(village, env);
  bakePlazaSurface(village, env, mask);
  for (const lane of lanes) {
    if (lane.targetAlias) gradeLaneOneBlockSteps(lane.points, env);
  }
  for (const entry of village.entries) bakeEntryForecourt(entry, env, mask);
};

const laneStartForPlan = (village: PlannedVillage, door: Xz): Xz => {
  if (village.plan !== 'main_street' && village.plan !== 'crossroads') return village.plazaCenter;
  const rad = (village.mainAxisDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  const dx = door[0] - village.plazaCenter[0];
  const dz = door[1] - village.plazaCenter[1];
  const projA = dx * fx + dz * fz;
  const ptA: Xz = [village.plazaCenter[0] + fx * projA, village.plazaCenter[1] + fz * projA];
  if (village.plan === 'main_street') return ptA;
  const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
  const projB = dx * rx + dz * rz;
  const ptB: Xz = [village.plazaCenter[0] + rx * projB, village.plazaCenter[1] + rz * projB];
  return Math.hypot(door[0] - ptA[0], door[1] - ptA[1]) <=
    Math.hypot(door[0] - ptB[0], door[1] - ptB[1])
    ? ptA
    : ptB;
};

const clampLaneNeighbors = (env: VillageTerrainEnv, idx: number, locked: Uint8Array): void => {
  if (locked[idx] || isWetCell(env, idx)) return;
  const gx = idx % env.gridSize;
  const gz = (idx - gx) / env.gridSize;
  const cur = Math.round(env.heights[idx]!);
  let lo = Infinity;
  let hi = -Infinity;
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const nx = gx + dx;
    const nz = gz + dz;
    if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
    const nIdx = nz * env.gridSize + nx;
    if (env.roadMask[nIdx]! < 0.35 && !locked[nIdx]) continue;
    const nh = Math.round(env.heights[nIdx]!);
    lo = Math.min(lo, nh);
    hi = Math.max(hi, nh);
  }
  if (lo > hi) {
    env.heights[idx] = cur;
    return;
  }
  env.heights[idx] =
    hi - lo > 2 ? Math.round((lo + hi) * 0.5) : Math.max(hi - 1, Math.min(lo + 1, cur));
};

const collectLaneCells = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
): number[] => {
  const ordered: number[] = [];
  const seen = new Set<number>();
  for (const [px, , pz] of points) {
    const center = gridCellIndex(env, px, pz);
    const gx = center % env.gridSize;
    const gz = (center - gx) / env.gridSize;
    for (let dz = -2; dz <= 2; dz += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        const [nx, nz] = [gx + dx, gz + dz];
        if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
        const idx = nz * env.gridSize + nx;
        if (!seen.has(idx)) {
          seen.add(idx);
          ordered.push(idx);
        }
      }
    }
  }
  return ordered;
};

const gradeLaneOneBlockSteps = (
  points: readonly (readonly [number, number, number])[],
  env: VillageTerrainEnv,
  locked: Uint8Array = env.lockedPads,
): void => {
  const ordered = collectLaneCells(points, env);
  for (const idx of ordered) {
    if (!locked[idx] && !isWetCell(env, idx)) {
      env.heights[idx] = Math.round(env.heights[idx]!);
    }
  }
  const passes = Math.max(24, points.length * 2);
  for (let pass = 0; pass < passes; pass += 1) {
    const fwd = pass % 2 === 0;
    for (let k = 0; k < ordered.length; k += 1) {
      clampLaneNeighbors(env, ordered[fwd ? k : ordered.length - 1 - k]!, locked);
    }
  }
};

const buildAxisSpine = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  axisRad: number,
  id: string,
): WorldCompiledLane => {
  const [fx, fz] = [Math.sin(axisRad), Math.cos(axisRad)];
  const reach = Math.max(12, village.radius - 6);
  const clampW = (x: number) => Math.max(-env.size * 0.48, Math.min(env.size * 0.48, x));
  const a: Xz = [
    clampW(village.plazaCenter[0] - fx * reach),
    clampW(village.plazaCenter[1] - fz * reach),
  ];
  const b: Xz = [
    clampW(village.plazaCenter[0] + fx * reach),
    clampW(village.plazaCenter[1] + fz * reach),
  ];
  const routed = routeAndGradePath({
    name: id,
    kind: 'road',
    waypoints: [a, village.plazaCenter, b],
    width: 3.5,
    maxSlope: 0.3,
    gradeTerrain: true,
    seaLevel: env.seaLevel,
    heights: env.heights,
    roadMask: env.roadMask,
    roadSurface: env.roadSurface,
    surfaceIndex: COBBLE_SURFACE,
    riverMask: env.riverMask,
    waterLevel: env.waterLevel,
    bridges: [],
    lockedPads: env.lockedPads,
    buildings: buildingsMask,
    gridSize: env.gridSize,
    size: env.size,
    cellSize: env.cellSize,
  });
  gradeLaneOneBlockSteps(routed.points, env);
  return { id, width: 3.5, points: routed.points };
};

const laneSegmentMask = (
  points: readonly (readonly [number, number, number])[],
  width: number,
): WorldVillageExclusionMask[] => {
  const masks: WorldVillageExclusionMask[] = [];
  for (let i = 1; i < points.length; i += 2) {
    const a = points[i - 1]!;
    const b = points[Math.min(points.length - 1, i + 1)]!;
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) continue;
    masks.push({
      kind: 'lane',
      center: [(a[0] + b[0]) * 0.5, (a[2] + b[2]) * 0.5],
      halfSize: [width * 0.5 + 1.5, len * 0.5 + 1.5],
      rotationDeg: ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360,
    });
  }
  return masks;
};

const buildDoorLane = (
  village: PlannedVillage,
  entry: PlannedVillage['entries'][number],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): WorldCompiledLane => {
  const start = laneStartForPlan(village, entry.doorThreshold);
  const id = `lane:${village.name}:${entry.placement.alias}`;
  const doorIdx = gridCellIndex(env, entry.doorThreshold[0], entry.doorThreshold[1]);
  if (!env.lockedPads[doorIdx] && !isWetCell(env, doorIdx)) {
    env.heights[doorIdx] = entry.placement.padElevation;
  }
  const waypoints =
    Math.hypot(start[0] - village.plazaCenter[0], start[1] - village.plazaCenter[1]) >= 2
      ? [village.plazaCenter, start, entry.doorThreshold]
      : [village.plazaCenter, entry.doorThreshold];
  const routed = routeAndGradePath({
    name: id,
    kind: 'road',
    waypoints,
    width: 2.5,
    maxSlope: 0.36,
    gradeTerrain: true,
    seaLevel: env.seaLevel,
    heights: env.heights,
    roadMask: env.roadMask,
    roadSurface: env.roadSurface,
    surfaceIndex: COBBLE_SURFACE,
    riverMask: env.riverMask,
    waterLevel: env.waterLevel,
    bridges: [],
    lockedPads: env.lockedPads,
    buildings: buildingsMask,
    gridSize: env.gridSize,
    size: env.size,
    cellSize: env.cellSize,
  });
  gradeLaneOneBlockSteps(routed.points, env);
  return { id, targetAlias: entry.placement.alias, width: 2.5, points: routed.points };
};

/** Bakes plaza & internal lanes into terrain `roadMask`/`roadSurface` with <= 1 block step grading. */
export const compileVillageLanes = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
): {
  readonly lanes: readonly WorldCompiledLane[];
  readonly masks: readonly WorldVillageExclusionMask[];
} => {
  const buildingsMask = buildVillageFootprintMask(village, env);
  bakePlazaSurface(village, env, buildingsMask);
  const lanes: WorldCompiledLane[] = [];
  const masks: WorldVillageExclusionMask[] = [
    {
      kind: 'plaza',
      center: village.plazaCenter,
      halfSize: [village.plazaRadius + 2, village.plazaRadius + 2],
      rotationDeg: 0,
    },
  ];
  const axisRad = (village.mainAxisDeg * Math.PI) / 180;
  const hasSpine =
    village.plan === 'main_street' ||
    village.plan === 'crossroads' ||
    (village.plan === 'plaza_ring' && village.entries.length >= 2);
  if (hasSpine) {
    const main = buildAxisSpine(village, env, buildingsMask, axisRad, `spine:${village.name}:a`);
    lanes.push(main);
    masks.push(...laneSegmentMask(main.points, main.width));
    if (village.plan === 'crossroads') {
      const cross = buildAxisSpine(
        village,
        env,
        buildingsMask,
        axisRad + Math.PI / 2,
        `spine:${village.name}:b`,
      );
      lanes.push(cross);
      masks.push(...laneSegmentMask(cross.points, cross.width));
    }
  }
  village.entries.forEach((entry) => {
    const lane = buildDoorLane(village, entry, env, buildingsMask);
    lanes.push(lane);
    masks.push(...laneSegmentMask(lane.points, lane.width));
  });
  for (const entry of village.entries) {
    masks.push(forecourtExclusionMask(entry));
  }
  return { lanes, masks };
};
