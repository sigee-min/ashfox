import { findBridgeDeckAt } from '../bridgeDeck';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledRoad,
  WorldCompiledSettlement,
} from '../contract';
import { isPointInPlacement, placementCorners } from '../footprint';
import { gridWorldCoord } from '../noise';
import { sampleRoadTunnelFloorAt } from '../tunnelRoute';
import {
  clampAboveNeighborWater,
  isWetCell,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';

type LaneStepSealEnv = Pick<
  VillageTerrainEnv,
  | 'heights'
  | 'baseHeights'
  | 'riverMask'
  | 'waterLevel'
  | 'floodFloor'
  | 'gridSize'
  | 'size'
  | 'cellSize'
  | 'seaLevel'
> & { readonly caves?: readonly WorldCompiledCave[] };

const isCellLocked = (env: LaneStepSealEnv, idx: number, buildingsMask?: Uint8Array): boolean =>
  env.riverMask[idx]! > 0.25 || isWetCell(env, idx) || Boolean(buildingsMask?.[idx]);

const sampleLaneSamples = (
  points: readonly (readonly [number, number, number])[],
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.5));
    for (let s = i === 1 ? 0 : 1; s <= steps; s += 1) {
      const t = s / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t]);
    }
  }
  return out;
};

const voxelBoxBase = (env: LaneStepSealEnv, wx: number, wz: number): readonly [number, number] => {
  const half = env.size * 0.5;
  const maxC = env.gridSize - 2;
  return [
    Math.max(0, Math.min(maxC, Math.floor((wx + half) / env.cellSize))),
    Math.max(0, Math.min(maxC, Math.floor((wz + half) / env.cellSize))),
  ];
};

const readVoxelBoxAvg = (env: LaneStepSealEnv, gx0: number, gz0: number): number => {
  const r0 = gz0 * env.gridSize + gx0;
  const r1 = r0 + env.gridSize;
  const sum = env.heights[r0]! + env.heights[r0 + 1]! + env.heights[r1]! + env.heights[r1 + 1]!;
  return Math.round(sum * 0.25) || 0;
};

const nudgeVoxelCorner = (
  env: LaneStepSealEnv,
  idx: number,
  target: number,
  buildingsMask?: Uint8Array,
): boolean => {
  if (isCellLocked(env, idx, buildingsMask)) return false;
  const cur = Math.round(env.heights[idx]!);
  if (cur === target) return false;
  const next = cur < target ? cur + 1 : cur - 1;
  const clamped = clampAboveNeighborWater(env, idx, next);
  const val = clamped > next ? Math.ceil(clamped) : next;
  if (val === env.heights[idx]!) return false;
  env.heights[idx] = val;
  return true;
};

const nudgeVoxelBoxToward = (
  env: LaneStepSealEnv,
  gx0: number,
  gz0: number,
  target: number,
  buildingsMask?: Uint8Array,
): boolean => {
  let moved = false;
  for (const dz of [0, 1]) {
    for (const dx of [0, 1]) {
      const idx = (gz0 + dz) * env.gridSize + (gx0 + dx);
      if (nudgeVoxelCorner(env, idx, target, buildingsMask)) moved = true;
    }
  }
  return moved;
};

const sealLaneDirectionPass = (
  pts: readonly (readonly [number, number])[],
  fwd: boolean,
  env: LaneStepSealEnv,
  buildingsMask?: Uint8Array,
): void => {
  const [sx, sz] = pts[fwd ? 0 : pts.length - 1]!;
  let [gxPrev, gzPrev] = voxelBoxBase(env, sx, sz);
  let prevY = readVoxelBoxAvg(env, gxPrev, gzPrev);
  for (let k = 1; k < pts.length; k += 1) {
    const [bx, bz] = pts[fwd ? k : pts.length - 1 - k]!;
    const [gx, gz] = voxelBoxBase(env, bx, bz);
    if (gx === gxPrev && gz === gzPrev) continue;
    let curY = readVoxelBoxAvg(env, gx, gz);
    for (let iter = 0; iter < 6 && Math.abs(curY - prevY) > 1; iter += 1) {
      if (!nudgeVoxelBoxToward(env, gx, gz, prevY + Math.sign(curY - prevY), buildingsMask)) break;
      curY = readVoxelBoxAvg(env, gx, gz);
    }
    [gxPrev, gzPrev, prevY] = [gx, gz, curY];
  }
};

/** Ensures every 0.5m lane sample's 2x2 voxel column elevation steps by at most 1m. */
export const enforceVoxelStepAlongLane = (
  points: readonly (readonly [number, number, number])[],
  env: LaneStepSealEnv,
  buildingsMask?: Uint8Array,
): void => {
  const pts = sampleLaneSamples(points);
  if (pts.length < 2) return;
  for (let pass = 0; pass < 8; pass += 1) {
    sealLaneDirectionPass(pts, pass % 2 === 0, env, buildingsMask);
  }
};

const stampCellHeight = (env: VillageTerrainEnv, gx: number, gz: number, y: number): void => {
  if (gx < 0 || gx >= env.gridSize || gz < 0 || gz >= env.gridSize) return;
  const idx = gz * env.gridSize + gx;
  if (env.riverMask[idx]! > 0.25 || isWetCell(env, idx) || env.roadMask[idx]! >= 0.72) return;
  env.heights[idx] = y;
};

const stampCornerVertices = (
  box: {
    readonly position: readonly [number, number, number];
    readonly facingDeg: number;
    readonly footprint: readonly [number, number];
  },
  env: VillageTerrainEnv,
): void => {
  const half = env.size * 0.5;
  for (const [cx, cz] of placementCorners(box)) {
    const [fx, fz] = [(cx + half) / env.cellSize, (cz + half) / env.cellSize];
    for (const gx of [Math.floor(fx), Math.ceil(fx)]) {
      for (const gz of [Math.floor(fz), Math.ceil(fz)]) {
        stampCellHeight(env, gx, gz, box.position[1]);
      }
    }
  }
};

const stampBoxPad = (
  box: {
    readonly position: readonly [number, number, number];
    readonly facingDeg: number;
    readonly footprint: readonly [number, number];
  },
  env: VillageTerrainEnv,
): void => {
  const reach = Math.hypot(box.footprint[0], box.footprint[1]) * 0.5 + 1.2;
  for (let gz = 0; gz < env.gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    if (Math.abs(wz - box.position[2]) > reach) continue;
    for (let gx = 0; gx < env.gridSize; gx += 1) {
      const idx = gz * env.gridSize + gx;
      if (env.riverMask[idx]! > 0.25 || isWetCell(env, idx)) continue;
      if (isPointInPlacement(box, gridWorldCoord(gx, env.gridSize, env.size), wz, 0.25)) {
        env.heights[idx] = box.position[1];
      }
    }
  }
};

/** Re-seals building pad grid vertices (within 0.25m footprint margin) after lane grading. */
export const sealPlacementPads = (village: PlannedVillage, env: VillageTerrainEnv): void => {
  for (const e of village.entries) {
    stampBoxPad(e.placement, env);
    stampCornerVertices(e.placement, env);
  }
  for (const b of village.synthBuildings) {
    stampBoxPad({ position: b.position, facingDeg: b.facingDeg, footprint: b.footprint }, env);
  }
};

const stampCompiledBuildingMask = (
  s: WorldCompiledSettlement,
  env: LaneStepSealEnv,
  mask: Uint8Array,
): void => {
  const boxes = [
    ...s.placements,
    ...(s.village?.synthBuildings ?? []).map((b) => ({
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
        if (isPointInPlacement(box, wx, wz, 0.2)) mask[gz * env.gridSize + gx] = 1;
      }
    }
  }
  for (const p of s.placements) markCornerVertices(mask, p, env);
};

const markCornerVertices = (
  mask: Uint8Array,
  box: {
    readonly position: readonly [number, number, number];
    readonly facingDeg: number;
    readonly footprint: readonly [number, number];
  },
  env: Pick<VillageTerrainEnv, 'size' | 'cellSize' | 'gridSize'>,
): void => {
  const half = env.size * 0.5;
  for (const [cx, cz] of placementCorners(box)) {
    const fx = (cx + half) / env.cellSize;
    const fz = (cz + half) / env.cellSize;
    for (const gx of [Math.floor(fx), Math.ceil(fx)]) {
      if (gx < 0 || gx >= env.gridSize) continue;
      for (const gz of [Math.floor(fz), Math.ceil(fz)]) {
        if (gz >= 0 && gz < env.gridSize) mask[gz * env.gridSize + gx] = 1;
      }
    }
  }
};

/** Marks terrain grid cells overlapping placed or synthesized buildings in a village. */
export const buildVillageFootprintMask = (
  village: PlannedVillage,
  env: Pick<VillageTerrainEnv, 'size' | 'cellSize' | 'gridSize'>,
): Uint8Array => {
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
        if (isPointInPlacement(box, wx, wz, 0.2)) mask[gz * env.gridSize + gx] = 1;
      }
    }
    markCornerVertices(mask, box, env);
  }
  return mask;
};

const collectDryRoadSpans = (
  points: readonly (readonly [number, number, number])[],
  bridges: readonly WorldCompiledBridge[],
  env: LaneStepSealEnv,
): (readonly (readonly [number, number, number])[])[] => {
  const spans: (readonly [number, number, number])[][] = [];
  let cur: (readonly [number, number, number])[] = [];
  for (const p of points) {
    const gx = Math.max(
      0,
      Math.min(env.gridSize - 1, Math.round((p[0] + env.size * 0.5) / env.cellSize)),
    );
    const gz = Math.max(
      0,
      Math.min(env.gridSize - 1, Math.round((p[2] + env.size * 0.5) / env.cellSize)),
    );
    const wetOrDeck =
      isWetCell(env, gz * env.gridSize + gx) ||
      Boolean(findBridgeDeckAt(bridges, p[0], p[2])) ||
      Boolean(env.caves?.length && sampleRoadTunnelFloorAt(env.caves, p[0], p[2]) !== null);
    if (wetOrDeck) {
      if (cur.length >= 2) spans.push(cur);
      cur = [];
    } else {
      cur.push(p);
    }
  }
  if (cur.length >= 2) spans.push(cur);
  return spans;
};

const lockAbutmentDisk = (bx: number, bz: number, env: LaneStepSealEnv, mask: Uint8Array): void => {
  const half = env.size * 0.5;
  const rCells = Math.ceil(2.2 / env.cellSize);
  const cx = Math.max(0, Math.min(env.gridSize - 1, Math.round((bx + half) / env.cellSize)));
  const cz = Math.max(0, Math.min(env.gridSize - 1, Math.round((bz + half) / env.cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(env.gridSize - 1, cz + rCells); gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    for (
      let gx = Math.max(0, cx - rCells);
      gx <= Math.min(env.gridSize - 1, cx + rCells);
      gx += 1
    ) {
      if (Math.hypot(gridWorldCoord(gx, env.gridSize, env.size) - bx, wz - bz) <= 2.2) {
        mask[gz * env.gridSize + gx] = 1;
      }
    }
  }
};

const lockBridgeAbutments = (
  bridges: readonly WorldCompiledBridge[],
  env: LaneStepSealEnv,
  mask: Uint8Array,
): void => {
  for (const b of bridges) {
    for (const sign of [-1, 1] as const) {
      lockAbutmentDisk(
        b.position[0] + sign * b.direction[0] * b.span * 0.5,
        b.position[2] + sign * b.direction[1] * b.span * 0.5,
        env,
        mask,
      );
    }
  }
};

/** Seals 1m voxel step transitions along all village lanes and dry overland roads after terrain quantization. */
export const sealSettlementLaneSteps = (
  settlements: readonly WorldCompiledSettlement[],
  env: LaneStepSealEnv,
  roads: readonly WorldCompiledRoad[] = [],
  bridges: readonly WorldCompiledBridge[] = [],
): void => {
  const mask = new Uint8Array(env.gridSize * env.gridSize);
  for (const s of settlements) stampCompiledBuildingMask(s, env, mask);
  lockBridgeAbutments(bridges, env, mask);
  for (const s of settlements) {
    for (const lane of s.village?.lanes ?? []) {
      enforceVoxelStepAlongLane(lane.points, env, mask);
    }
  }
  for (const road of roads) {
    if (road.routeKind === 'ferry') continue;
    for (const span of collectDryRoadSpans(road.points, bridges, env)) {
      enforceVoxelStepAlongLane(span, env, mask);
    }
  }
};
