import { districtRoles } from '../../../../../library/sdk/language/world';
import type { WorldSourceUnit } from '../../../project/world/contract';
import { findBridgeDeckAt, indexBridgeDecks } from '../roadCore';
import type {
  SettlementTheme,
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledFortification,
  WorldCompiledLane,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldCompiledPlinth,
  WorldCompiledQuay,
  WorldCompiledRetainingWall,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldCompiledStaircase,
  WorldStructureRef,
} from '../contract';
import {
  distToPlacementBox,
  groundLayer,
  isMasonry,
  isOpenVoxel,
  isPointInPlacement,
  placementBounds,
  placementCorners,
} from '../footprint';
import { sampleRoadTunnelFloorAt } from '../roads';
import { gridWorldCoord, measureRoadTerrainSlope, sampleVoxelColumnElevation } from '../terrain';
import { distToPolyline2d, gridBoundsRange } from '../walkability';
import type { VillageTerrainEnv, Xz } from './contract';
import {
  type BuildingMask,
  clampAboveNeighborWater,
  distToSegment2d,
  facingToward,
  type GateAnchor,
  isPointDryAndInBounds,
  isWetCell,
  type PlannedPlacementEntry,
  type PlannedVillage,
  sampleBaseHeight,
  snapCardinalDir,
  type StreetGraphPlan,
} from './contract';
import { plazaGradeWeight, quinticFade, type StreetLevel, streetLevels } from './streets';

const sampleCornerPerimeterFloor = (
  p: WorldCompiledPlacement,
  lxSign: -1 | 1,
  lzSign: -1 | 1,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): number => {
  const rad = (p.facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const hw = p.footprint[0] * 0.5;
  const hd = p.footprint[1] * 0.5;
  let minH = p.padElevation;
  const sampleAt = (lx: number, lz: number) => {
    const wx = p.position[0] + c * lx + s * lz;
    const wz = p.position[2] - s * lx + c * lz;
    minH = Math.min(minH, sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, wx, wz));
  };
  for (const pad of [0.5, 1.0, 1.5]) {
    sampleAt(lxSign * (hw + pad), lzSign * (hd + pad));
    sampleAt(lxSign * hw * 0.5, lzSign * (hd + pad));
    sampleAt(lxSign * (hw + pad), lzSign * hd * 0.5);
  }
  return Math.min(p.padElevation - 0.75, minH - 0.6);
};

const compileSinglePlinth = (
  p: WorldCompiledPlacement,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): WorldCompiledPlinth => {
  const topY = p.padElevation;
  const c0 = sampleCornerPerimeterFloor(p, -1, -1, heights, gridSize, size, chunkSize);
  const c1 = sampleCornerPerimeterFloor(p, 1, -1, heights, gridSize, size, chunkSize);
  const c2 = sampleCornerPerimeterFloor(p, 1, 1, heights, gridSize, size, chunkSize);
  const c3 = sampleCornerPerimeterFloor(p, -1, 1, heights, gridSize, size, chunkSize);
  const cornerBottoms: readonly [number, number, number, number] = [c0, c1, c2, c3];
  const subVols = p.subterraneanVolumes;
  const basementFloorY =
    subVols && subVols.length > 0 ? Math.min(...subVols.map((v) => v.minY)) : undefined;
  return {
    alias: p.alias,
    center: [p.position[0], p.position[2]],
    facingDeg: p.facingDeg,
    footprint: p.footprint,
    topY,
    bottomY:
      basementFloorY !== undefined
        ? Math.min(c0, c1, c2, c3, basementFloorY)
        : Math.min(c0, c1, c2, c3),
    cornerBottoms,
    ...(basementFloorY !== undefined ? { hasBasement: true, basementFloorY } : {}),
  };
};

/** Computes per-building stone foundation plinth / retaining skirt depths against quantized terrain. */
export const compileVillagePlinths = (
  placements: readonly WorldCompiledPlacement[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): readonly WorldCompiledPlinth[] =>
  placements.map((p) => compileSinglePlinth(p, heights, gridSize, size, chunkSize));
type Grid = NonNullable<WorldStructureRef['grid']>;

/** Headroom a person or a stack of barrels needs over open ground. */
const HEADROOM = 3;

/** Porches and eaves deeper than this belong to the building, not to the street. */
const MAX_RECESS = 3;

const isOpenColumn = (grid: Grid, x: number, y: number, z: number): boolean => {
  for (let h = 0; h < HEADROOM; h += 1) if (!isOpenVoxel(grid, x, y + h, z)) return false;
  return true;
};

/** Outward heading of a wall in the building's own frame; the front looks along +Z. */
export type WallSide = 'front' | 'right' | 'back' | 'left';

/** A straight length of outer wall with open ground at its foot, in the structure frame. */
export interface WallRun {
  readonly side: WallSide;
  /** Distance of the wall face from the building's centre, along the outward heading. */
  readonly faceM: number;
  /** Extent along the wall; `x` for front and back walls, `z` for the two sides. */
  readonly from: number;
  readonly to: number;
  /** Solid to two metres: nothing tall stands in front of a window. */
  readonly blind: boolean;
}

interface SideFrame {
  readonly side: WallSide;
  readonly out: Xz;
}

const SIDES: readonly SideFrame[] = [
  { side: 'front', out: [0, 1] },
  { side: 'right', out: [1, 0] },
  { side: 'back', out: [0, -1] },
  { side: 'left', out: [-1, 0] },
];

export const wallOutward = (side: WallSide): Xz => SIDES.find((s) => s.side === side)!.out;

interface WallCell {
  readonly face: number;
  readonly blind: boolean;
}

/** First wall block met walking in from outside along one lane of cells. */
const wallCell = (
  ref: WorldStructureRef,
  grid: Grid,
  [nx, nz]: Xz,
  along: number,
): WallCell | null => {
  const depth = nx !== 0 ? grid.size[0] : grid.size[2];
  const y = groundLayer(grid);
  for (let i = 0; i <= MAX_RECESS; i += 1) {
    const at = nx + nz > 0 ? depth - 1 - i : i;
    const [x, z] = nx !== 0 ? [at, along] : [along, at];
    if (isOpenColumn(grid, x, y, z)) continue;
    if (!isMasonry(ref, grid, x, y, z)) return null;
    return { face: depth * 0.5 - i, blind: isMasonry(ref, grid, x, y + 1, z) };
  }
  return null;
};

const sideRuns = (ref: WorldStructureRef, grid: Grid, { side, out }: SideFrame): WallRun[] => {
  const length = out[0] !== 0 ? grid.size[2] : grid.size[0];
  const runs: WallRun[] = [];
  for (let along = 0; along < length; along += 1) {
    const cell = wallCell(ref, grid, out, along);
    if (!cell) continue;
    const from = along - length * 0.5;
    const last = runs[runs.length - 1];
    if (last && last.to === from && last.faceM === cell.face && last.blind === cell.blind) {
      runs[runs.length - 1] = { ...last, to: from + 1 };
    } else {
      runs.push({
        side,
        faceM: cell.face,
        from,
        to: from + 1,
        blind: cell.blind,
      });
    }
  }
  return runs;
};

/** The outer walls of a building as it was really built, or its footprint if it has no voxels. */
export const wallRuns = (
  ref: WorldStructureRef | undefined,
  footprint: WorldCompiledPlacement['footprint'],
): readonly WallRun[] => {
  const grid = ref?.grid;
  if (grid) return SIDES.flatMap((s) => sideRuns(ref, grid, s));
  return SIDES.map(({ side, out }) => {
    const [half, faceM] = out[0] !== 0 ? [footprint[1], footprint[0]] : footprint;
    return {
      side,
      faceM: faceM * 0.5,
      from: -half * 0.5,
      to: half * 0.5,
      blind: true,
    };
  });
};

interface TerraceBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

interface PadBox {
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
  readonly padElevation: number;
}

const collectPadBoxes = (village: PlannedVillage): readonly PadBox[] => {
  const boxes: PadBox[] = village.entries.map((e) => e.placement);
  for (const e of village.entries) {
    boxes.push({
      position: [e.doorThreshold[0], e.placement.padElevation, e.doorThreshold[1]],
      facingDeg: e.placement.facingDeg,
      footprint: [Math.min(4, Math.max(2, e.placement.footprint[0] * 0.5)), 3],
      padElevation: e.placement.padElevation,
    });
  }
  for (const t of village.fortification?.towers ?? []) {
    boxes.push({
      position: [t.pos[0], t.baseY, t.pos[1]],
      facingDeg: 0,
      footprint: [t.radius * 2, t.radius * 2],
      padElevation: t.baseY,
    });
  }
  for (const f of village.farmPlots) {
    boxes.push({
      position: [f.center[0], f.elevation, f.center[1]],
      facingDeg: f.facingDeg,
      footprint: f.size,
      padElevation: f.elevation,
    });
  }
  return boxes;
};

const villageTerraceBounds = (
  village: PlannedVillage,
  boxes: readonly PadBox[],
  env: VillageTerrainEnv,
  outerPad: number,
): TerraceBounds => {
  const reachR = village.radius + village.gradeWidth + 4;
  let minX = village.plazaCenter[0] - Math.max(village.plazaRadius + outerPad, reachR);
  let maxX = village.plazaCenter[0] + Math.max(village.plazaRadius + outerPad, reachR);
  let minZ = village.plazaCenter[1] - Math.max(village.plazaRadius + outerPad, reachR);
  let maxZ = village.plazaCenter[1] + Math.max(village.plazaRadius + outerPad, reachR);
  for (const b of boxes) {
    const reach = Math.hypot(b.footprint[0], b.footprint[1]) * 0.5 + outerPad;
    minX = Math.min(minX, b.position[0] - reach);
    maxX = Math.max(maxX, b.position[0] + reach);
    minZ = Math.min(minZ, b.position[2] - reach);
    maxZ = Math.max(maxZ, b.position[2] + reach);
  }
  const half = env.size * 0.5;
  const toGrid = (w: number) =>
    Math.max(0, Math.min(env.gridSize - 1, Math.round((w + half) / env.cellSize)));
  return {
    minX: toGrid(minX),
    maxX: toGrid(maxX),
    minZ: toGrid(minZ),
    maxZ: toGrid(maxZ),
  };
};

const lockedBuildingElevation = (
  boxes: readonly PadBox[],
  entryCount: number,
  wx: number,
  wz: number,
  apron: number,
): number | null => {
  for (let i = 0; i < entryCount / 2; i += 1) {
    if (distToPlacementBox(boxes[i]!, wx, wz) <= 0) return boxes[i]!.padElevation;
  }
  for (let i = 0; i < entryCount; i += 1) {
    const b = boxes[i]!;
    if (distToPlacementBox(b, wx, wz) <= apron) return b.padElevation;
  }
  let bestElev: number | null = null;
  let bestDist = Infinity;
  for (let i = entryCount; i < boxes.length; i += 1) {
    const b = boxes[i]!;
    const d = distToPlacementBox(b, wx, wz);
    if (d <= apron && d < bestDist) {
      bestDist = d;
      bestElev = b.padElevation;
      if (d <= 0.05) return bestElev;
    }
  }
  return bestElev;
};

const blendContourHeight = (
  village: PlannedVillage,
  boxes: readonly PadBox[],
  wx: number,
  wz: number,
  baseH: number,
  apron: number,
  outer: number,
): number | null => {
  let [wSum, hSum, maxW] = [0, 0, 0];
  for (const b of boxes) {
    const d = distToPlacementBox(b, wx, wz);
    if (d >= outer) continue;
    const w = quinticFade(outer, apron, d);
    wSum += w;
    hSum += w * b.padElevation;
    maxW = Math.max(maxW, w);
  }
  const plazaW = plazaGradeWeight(village, [wx, wz]);
  wSum += plazaW;
  hSum += plazaW * village.plazaElevation;
  maxW = Math.max(maxW, plazaW);
  if (maxW <= 1e-4 || wSum <= 1e-4) return null;
  return Math.round(baseH * (1 - maxW) + (hSum / wSum) * maxW);
};

const applyTerraceCell = (
  village: PlannedVillage,
  boxes: readonly PadBox[],
  env: VillageTerrainEnv,
  idx: number,
  wx: number,
  wz: number,
  apron: number,
  padApron: number,
  outer: number,
  entryLimit: number,
): void => {
  if (isWetCell(env, idx)) return;
  const locked = lockedBuildingElevation(boxes, entryLimit, wx, wz, apron);
  if (locked !== null) {
    env.heights[idx] = clampAboveNeighborWater(env, idx, locked);
    for (let i = 0; i < entryLimit; i += 1) {
      if (distToPlacementBox(boxes[i]!, wx, wz) <= padApron) {
        env.lockedPads[idx] = 1;
        break;
      }
    }
    return;
  }
  if (env.lockedPads[idx] || env.roadMask[idx]! >= 0.25 || (env.cavePortalMask?.[idx] ?? 0) !== 0)
    return;
  const contoured = blendContourHeight(village, boxes, wx, wz, env.baseHeights[idx]!, apron, outer);
  if (contoured !== null) env.heights[idx] = clampAboveNeighborWater(env, idx, contoured);
};

const stampGateApronDisks = (
  gates: PlannedVillage['streetGraph']['gates'],
  env: VillageTerrainEnv,
): void => {
  for (const g of gates) {
    const rad = Math.max(3.5, g.roadWidth * 0.65);
    const rc = Math.ceil((rad + 5) / env.cellSize);
    const cx = Math.max(
      0,
      Math.min(env.gridSize - 1, Math.round((g.pos[0] + env.size * 0.5) / env.cellSize)),
    );
    const cz = Math.max(
      0,
      Math.min(env.gridSize - 1, Math.round((g.pos[1] + env.size * 0.5) / env.cellSize)),
    );
    for (let gz = Math.max(0, cz - rc); gz <= Math.min(env.gridSize - 1, cz + rc); gz += 1) {
      const wz = gridWorldCoord(gz, env.gridSize, env.size);
      for (let gx = Math.max(0, cx - rc); gx <= Math.min(env.gridSize - 1, cx + rc); gx += 1) {
        const idx = gz * env.gridSize + gx;
        if (env.lockedPads[idx] || isWetCell(env, idx)) continue;
        if (
          Math.hypot(gridWorldCoord(gx, env.gridSize, env.size) - g.pos[0], wz - g.pos[1]) <= rad
        ) {
          env.heights[idx] = clampAboveNeighborWater(env, idx, g.y);
          env.lockedPads[idx] = 1;
        }
      }
    }
  }
};

/** Applies Dirichlet building/forecourt pads + Lipschitz-bounded harmonic membrane grading. */
export const applyVillageTerraces = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  source?: WorldSourceUnit,
): void => {
  const boxes = collectPadBoxes(village);
  const apron = Math.max(1.65, env.cellSize * 1.55);
  const padApron = Math.max(1.5, env.cellSize * 1.45);
  const outer =
    apron +
    (village.tier === 'walled_city' || village.tier === 'metropolis' ? 2.5 : village.blendWidth);
  const bounds = villageTerraceBounds(village, boxes, env, outer + 2);
  const placedAndForecourts = village.entries.length * 2;
  for (let gz = bounds.minZ; gz <= bounds.maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = bounds.minX; gx <= bounds.maxX; gx += 1) {
      applyTerraceCell(
        village,
        boxes,
        env,
        row + gx,
        gridWorldCoord(gx, env.gridSize, env.size),
        wz,
        apron,
        padApron,
        outer,
        placedAndForecourts,
      );
    }
  }
  stampGateApronDisks(village.streetGraph.gates, env);
  solveHarmonicSettlementMembrane(village, env, bounds, source);
};
type SealPadBox = Pick<
  WorldCompiledPlacement,
  'position' | 'facingDeg' | 'footprint' | 'padElevation'
>;

type PadDatum = Pick<WorldCompiledPlacement, 'padElevation'>;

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

const isCellLocked = (
  env: LaneStepSealEnv,
  idx: number,
  isProtected?: (idx: number) => boolean,
): boolean =>
  env.riverMask[idx]! > 0.25 ||
  env.heights[idx]! <= env.seaLevel ||
  env.waterLevel[idx]! >= env.heights[idx]! + 0.05 ||
  Boolean(isProtected?.(idx));

const sampleLaneSamples = (
  points: readonly (readonly [number, number, number])[],
  stepSize = 0.5,
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const ds = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const steps = Math.max(1, Math.ceil(ds / stepSize));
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
  isProtected?: (idx: number) => boolean,
): boolean => {
  if (isCellLocked(env, idx, isProtected)) return false;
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
  isProtected?: (idx: number) => boolean,
): boolean => {
  let moved = false;
  for (const dz of [0, 1]) {
    for (const dx of [0, 1]) {
      const idx = (gz0 + dz) * env.gridSize + (gx0 + dx);
      if (nudgeVoxelCorner(env, idx, target, isProtected)) moved = true;
    }
  }
  return moved;
};

const relaxVoxelPair = (
  env: LaneStepSealEnv,
  gxPrev: number,
  gzPrev: number,
  gx: number,
  gz: number,
  isProtected?: (idx: number) => boolean,
): boolean => {
  let moved = false;
  for (let iter = 0; iter < 8; iter += 1) {
    const prevY = readVoxelBoxAvg(env, gxPrev, gzPrev);
    const curY = readVoxelBoxAvg(env, gx, gz);
    if (Math.abs(curY - prevY) <= 1) break;
    const mid = Math.round((prevY + curY) * 0.5);
    const a = nudgeVoxelBoxToward(env, gx, gz, mid, isProtected);
    const b = nudgeVoxelBoxToward(env, gxPrev, gzPrev, mid, isProtected);
    if (!a && !b) break;
    moved = true;
  }
  return moved;
};

const sealLaneDirectionPass = (
  pts: readonly (readonly [number, number])[],
  fwd: boolean,
  env: LaneStepSealEnv,
  isProtected?: (idx: number) => boolean,
): boolean => {
  let moved = false;
  const [sx, sz] = pts[fwd ? 0 : pts.length - 1]!;
  let [gxPrev, gzPrev] = voxelBoxBase(env, sx, sz);
  for (let k = 1; k < pts.length; k += 1) {
    const [bx, bz] = pts[fwd ? k : pts.length - 1 - k]!;
    const [gx, gz] = voxelBoxBase(env, bx, bz);
    if (gx === gxPrev && gz === gzPrev) continue;
    if (relaxVoxelPair(env, gxPrev, gzPrev, gx, gz, isProtected)) moved = true;
    [gxPrev, gzPrev] = [gx, gz];
  }
  return moved;
};

/** Ensures every 0.5m lane sample's 2x2 voxel column elevation steps by at most 1m. */
export const prepareVoxelSteps = (
  points: readonly (readonly [number, number, number])[],
  env: LaneStepSealEnv,
  isProtected?: (idx: number) => boolean,
) => {
  const pts = sampleLaneSamples(points, 0.5);
  const coarse = sampleLaneSamples(points, 1.0);
  return (): boolean => {
    if (pts.length < 2) return false;
    for (let pass = 0; pass < 10; pass++) {
      const fineMoved = sealLaneDirectionPass(pts, pass % 2 === 0, env, isProtected);
      const coarseMoved = sealLaneDirectionPass(coarse, pass % 2 === 0, env, isProtected);
      if (!fineMoved && !coarseMoved) return pass > 0;
    }
    return true;
  };
};

type PadGrid = Pick<VillageTerrainEnv, 'size' | 'cellSize' | 'gridSize'>;

type VillagePads = { readonly entries: readonly { readonly placement: WorldCompiledPlacement }[] };

const visitPadCells = (
  box: SealPadBox,
  env: PadGrid,
  margin: number,
  visit: (idx: number) => void,
): void => {
  const [width, depth] = box.footprint;
  const bounds = placementBounds({ ...box, footprint: [width + 2 * margin, depth + 2 * margin] });
  const [x0, x1, z0, z1] = gridBoundsRange(env, bounds);
  for (let gz = z0; gz <= z1; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    for (let gx = x0; gx <= x1; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      if (isPointInPlacement(box, wx, wz, margin)) visit(gz * env.gridSize + gx);
    }
  }
};

const visitCornerVertices = (box: SealPadBox, env: PadGrid, visit: (idx: number) => void): void => {
  const half = env.size * 0.5;
  for (const [cx, cz] of placementCorners(box)) {
    const fx = (cx + half) / env.cellSize;
    const fz = (cz + half) / env.cellSize;
    for (const gx of [Math.floor(fx), Math.ceil(fx)]) {
      if (gx < 0 || gx >= env.gridSize) continue;
      for (const gz of [Math.floor(fz), Math.ceil(fz)]) {
        if (gz >= 0 && gz < env.gridSize) visit(gz * env.gridSize + gx);
      }
    }
  }
};

const stampDoorThresholdPad = (
  p: Pick<WorldCompiledPlacement, 'doorThreshold' | 'padElevation'>,
  env: Pick<
    VillageTerrainEnv,
    | 'heights'
    | 'baseHeights'
    | 'riverMask'
    | 'waterLevel'
    | 'gridSize'
    | 'size'
    | 'cellSize'
    | 'seaLevel'
  >,
  lockMask?: Uint8Array,
): void => {
  const door = p.doorThreshold;
  if (!door) return;
  const half = env.size * 0.5;
  const gx0: number = Math.floor((door[0] + half) / env.cellSize);
  const gz0: number = Math.floor((door[1] + half) / env.cellSize);
  for (const dz of [0, 1] as const) {
    for (const dx of [0, 1] as const) {
      const gx: number = gx0 + dx;
      const gz: number = gz0 + dz;
      if (gx < 0 || gx >= env.gridSize || gz < 0 || gz >= env.gridSize) continue;
      const idx = gz * env.gridSize + gx;
      if (env.riverMask[idx]! > 0.25 || isWetCell(env, idx) || lockMask?.[idx]) continue;
      env.heights[idx] = p.padElevation;
      if (lockMask) lockMask[idx] = 1;
    }
  }
};

/** Re-seals building pad grid vertices (within 0.25m footprint margin) after lane grading. */
export const sealPlacementPads = (village: VillagePads, env: VillageTerrainEnv): void => {
  for (const e of village.entries) stampDoorThresholdPad(e.placement, env);
  for (const e of village.entries) {
    const stamp = (idx: number) => {
      if (env.riverMask[idx]! > 0.25 || isWetCell(env, idx)) return;
      env.heights[idx] = e.placement.padElevation;
    };
    visitPadCells(e.placement, env, 0.25, stamp);
    visitCornerVertices(e.placement, env, (idx) => {
      if (env.roadMask[idx]! >= 0.72) return;
      stamp(idx);
    });
  }
};

const sealMaskedCell = (
  mask: Uint8Array,
  env: LaneStepSealEnv,
  idx: number,
  pad: PadDatum,
): void => {
  if (mask[idx] || env.riverMask[idx]! > 0.25 || isWetCell(env, idx)) return;
  env.heights[idx] = pad.padElevation;
  mask[idx] = 1;
};

const stampCompiledBuildingMask = (
  s: WorldCompiledSettlement,
  env: LaneStepSealEnv,
  mask: Uint8Array,
): void => {
  for (const p of s.placements)
    visitPadCells(p, env, 0.2, (idx) => sealMaskedCell(mask, env, idx, p));
  for (const p of s.placements)
    visitCornerVertices(p, env, (idx) => sealMaskedCell(mask, env, idx, p));
  for (const p of s.placements) stampDoorThresholdPad(p, env, mask);
};

// Lane passes need one village. Boulevards stamp all villages into one sparse union.
export const buildBuildingMask = (villages: Iterable<VillagePads>, env: PadGrid): BuildingMask => {
  const mask: Record<number, number> = {};
  const mark = (idx: number) => {
    mask[idx] = 1;
  };
  for (const village of villages) {
    for (const { placement } of village.entries) {
      visitPadCells(placement, env, 0.2, mark);
      visitCornerVertices(placement, env, mark);
    }
  }
  return mask;
};

export const buildVillageFootprintMask = (village: VillagePads, env: PadGrid): BuildingMask =>
  buildBuildingMask([village], env);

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
      isCellLocked(env, gz * env.gridSize + gx) ||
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
  const rCells = Math.ceil(3.2 / env.cellSize);
  const cx = Math.max(0, Math.min(env.gridSize - 1, Math.round((bx + half) / env.cellSize)));
  const cz = Math.max(0, Math.min(env.gridSize - 1, Math.round((bz + half) / env.cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(env.gridSize - 1, cz + rCells); gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    for (
      let gx = Math.max(0, cx - rCells);
      gx <= Math.min(env.gridSize - 1, cx + rCells);
      gx += 1
    ) {
      if (Math.hypot(gridWorldCoord(gx, env.gridSize, env.size) - bx, wz - bz) <= 3.2) {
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

const addBoxVertices = (
  env: LaneStepSealEnv,
  gx0: number,
  gz0: number,
  seen: Set<number>,
  ordered: number[],
): void => {
  for (const dz of [0, 1] as const) {
    for (const dx of [0, 1] as const) {
      const idx = (gz0 + dz) * env.gridSize + (gx0 + dx);
      if (!seen.has(idx)) {
        seen.add(idx);
        ordered.push(idx);
      }
    }
  }
};

const collectSettlementLaneVertices = (
  settlements: readonly WorldCompiledSettlement[],
  env: LaneStepSealEnv,
): { readonly ordered: number[]; readonly inSet: Set<number> } => {
  const seen = new Set<number>();
  const ordered: number[] = [];
  for (const s of settlements) {
    for (const lane of s.village?.lanes ?? []) {
      for (const [bx, bz] of sampleLaneSamples(lane.points)) {
        const [gx, gz] = voxelBoxBase(env, bx, bz);
        addBoxVertices(env, gx, gz, seen, ordered);
      }
    }
  }
  return { ordered, inSet: seen };
};

/** Seals 1m voxel step transitions along all village lanes and dry overland roads after terrain quantization. */
const sealSettlementLaneSteps = (
  settlements: readonly WorldCompiledSettlement[],
  env: LaneStepSealEnv,
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
): void => {
  const mask = new Uint8Array(env.gridSize * env.gridSize);
  for (const s of settlements) stampCompiledBuildingMask(s, env, mask);
  lockBridgeAbutments(bridges, env, mask);
  const { ordered, inSet } = collectSettlementLaneVertices(settlements, env);
  solveLaneLipschitzHeights(ordered, inSet, env, mask);
  for (const idx of inSet) mask[idx] = 1;
  const isMasked = (idx: number): boolean => Boolean(mask[idx]);
  for (const road of roads) {
    if (road.routeKind === 'ferry') continue;
    for (const span of collectDryRoadSpans(road.points, bridges, env)) {
      prepareVoxelSteps(span, env, isMasked)();
    }
  }
};

export const sealAndMeasureRoads = (
  settlements: readonly WorldCompiledSettlement[],
  env: LaneStepSealEnv & {
    readonly caves: readonly WorldCompiledCave[];
  },
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
) => {
  sealSettlementLaneSteps(settlements, env, roads, bridges);
  const { heights, riverMask, gridSize, size, caves } = env;
  const deckAt = indexBridgeDecks(bridges);
  const skipDeck = (x: number, z: number) => Boolean(deckAt(x, z));
  const sampleTunnel = (x: number, z: number) => sampleRoadTunnelFloorAt(caves, x, z);
  return roads.map((road) => ({
    ...road,
    actualMaxSlope:
      road.routeKind === 'ferry'
        ? 0
        : measureRoadTerrainSlope(
            road.points,
            road.maxSlopeLimit,
            heights,
            riverMask,
            gridSize,
            size,
            skipDeck,
            sampleTunnel,
          ),
  }));
};
/** Finished ground level at a spot; every groundwork below is cut to it. */
type GroundLevelAt = (x: number, z: number) => number;

/** Lower drops are an ordinary step down; only a taller one needs masonry to hold it. */
const MIN_WALL_DROP_M = 2;

/** A wall stands back this far from a street so a door path never meets masonry. */
const LANE_CLEAR_M = 0.5;

const wallCells = (w: WorldCompiledRetainingWall): readonly Xz[] => {
  const steps = Math.max(1, Math.round(Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1])));
  return Array.from({ length: steps + 1 }, (_, i): Xz => {
    const t = i / steps;
    return [
      Math.round(w.start[0] + (w.end[0] - w.start[0]) * t),
      Math.round(w.start[1] + (w.end[1] - w.start[1]) * t),
    ];
  });
};

/** Lowest ground the wall looks down on at one cell. */
const wallFoot = (w: WorldCompiledRetainingWall, [x, z]: Xz, levelAt: GroundLevelAt): number => {
  const alongX = Math.abs(w.end[0] - w.start[0]) >= Math.abs(w.end[1] - w.start[1]);
  const [ox, oz] = alongX ? [0, 1] : [1, 0];
  return Math.min(...[-2, -1, 0, 1, 2].map((d) => levelAt(x + ox * d, z + oz * d)));
};

const isOnLane = (lanes: readonly WorldCompiledLane[], [x, z]: Xz): boolean =>
  lanes.some((l) => distToPolyline2d(x + 0.5, z + 0.5, l.points) < l.width * 0.5 + LANE_CLEAR_M);

const fitWall = (
  w: WorldCompiledRetainingWall,
  lanes: readonly WorldCompiledLane[],
  levelAt: GroundLevelAt,
): readonly WorldCompiledRetainingWall[] => {
  const runs: { start: Xz; end: Xz; bottomY: number }[] = [];
  let open = false;
  for (const cell of wallCells(w)) {
    const foot = wallFoot(w, cell, levelAt);
    const holds = w.topY - foot >= MIN_WALL_DROP_M && !isOnLane(lanes, cell);
    if (holds && open) {
      const run = runs[runs.length - 1]!;
      run.end = cell;
      run.bottomY = Math.min(run.bottomY, foot - 1);
    } else if (holds) {
      runs.push({ start: cell, end: cell, bottomY: foot - 1 });
    }
    open = holds;
  }
  return runs.map((run, i) => ({
    ...w,
    ...run,
    id: i === 0 ? w.id : `${w.id}_${i}`,
  }));
};

/**
 * Keeps a planned lot wall only where the finished ground drops away from the lot, and opens it
 * wherever a street or door path passes.
 */
export const fitRetainingWalls = (
  walls: readonly WorldCompiledRetainingWall[],
  lanes: readonly WorldCompiledLane[],
  levelAt: GroundLevelAt,
): readonly WorldCompiledRetainingWall[] => walls.flatMap((w) => fitWall(w, lanes, levelAt));

const isCardinalStep = (a: readonly number[], b: readonly number[]): boolean =>
  (a[0] === b[0]) !== (a[2] === b[2]);

const laneStairs = (
  lane: WorldCompiledLane,
  levelAt: GroundLevelAt,
): readonly WorldCompiledStaircase[] =>
  lane.points.slice(1).flatMap((b, i) => {
    const a = lane.points[i]!;
    const [ha, hb] = [levelAt(a[0], a[2]), levelAt(b[0], b[2])];
    if (ha === hb || !isCardinalStep(a, b)) return [];
    return [
      {
        id: `stair_${lane.id}_${i + 1}`,
        start: [a[0], ha, a[2]] as const,
        end: [b[0], hb, b[2]] as const,
        width: Math.max(2, Math.round(lane.width)),
        stepCount: Math.abs(hb - ha) * 2,
      },
    ];
  });

/** Stone flights on stepped streets, one wherever the finished paving changes level. */
export const traceStaircases = (
  lanes: readonly WorldCompiledLane[],
  levelAt: GroundLevelAt,
): readonly WorldCompiledStaircase[] =>
  lanes.filter((l) => l.isStepped).flatMap((l) => laneStairs(l, levelAt));
const clampWallPt = (env: VillageTerrainEnv, p: Xz): Xz => {
  const lim = Math.floor(env.size * 0.5 - 4);
  return [
    Math.round(Math.max(-lim, Math.min(lim, p[0]))),
    Math.round(Math.max(-lim, Math.min(lim, p[1]))),
  ];
};

const sampleWallElev = (env: VillageTerrainEnv, p: Xz): number =>
  Math.round(Math.max(env.seaLevel + 2, sampleBaseHeight(env, p[0], p[1])));

const buildParcelRetainingWalls = (
  env: VillageTerrainEnv,
  parcels: readonly WorldCompiledParcel[],
): WorldCompiledRetainingWall[] => {
  const walls: WorldCompiledRetainingWall[] = [];
  for (const parcel of parcels) {
    if (parcel.parcelKind === 'farmland_plot') continue;
    const pts = parcel.boundary;
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      const mx = (a[0] + b[0]) * 0.5;
      const mz = (a[1] + b[1]) * 0.5;
      const dx = mx - parcel.center[0];
      const dz = mz - parcel.center[1];
      const len = Math.max(1e-4, Math.hypot(dx, dz));
      const outX = mx + (dx / len) * 2.2;
      const outZ = mz + (dz / len) * 2.2;
      const outH = Math.round(sampleBaseHeight(env, outX, outZ));
      if (parcel.elevation - outH < 2) continue;
      walls.push({
        id: `ret_${parcel.id}_${i}`,
        start: [Math.round(a[0]), Math.round(a[1])],
        end: [Math.round(b[0]), Math.round(b[1])],
        topY: Math.round(parcel.elevation),
        bottomY: Math.round(outH - 1),
        thickness: 1,
        style: parcel.districtRole === districtRoles.shore ? 'quay' : 'masonry',
      });
    }
  }
  return walls;
};

const expandPerimeterOutsideParcels = (
  env: VillageTerrainEnv,
  center: Xz,
  perimeter: readonly Xz[],
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[] = [],
): readonly Xz[] => {
  let maxUrbanReach = 18;
  for (const p of parcels) {
    if (p.districtRole === districtRoles.fields) continue;
    const r =
      Math.hypot(p.center[0] - center[0], p.center[1] - center[1]) +
      Math.max(p.width, p.depth) * 0.55 +
      4;
    if (r > maxUrbanReach) maxUrbanReach = r;
  }
  for (const e of entries) {
    const r =
      Math.hypot(e.placement.position[0] - center[0], e.placement.position[2] - center[1]) +
      Math.hypot(e.placement.footprint[0], e.placement.footprint[1]) * 0.55 +
      4;
    if (r > maxUrbanReach) maxUrbanReach = r;
  }
  return perimeter.map((pt) => {
    const dx = pt[0] - center[0];
    const dz = pt[1] - center[1];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    const targetR = Math.max(len, maxUrbanReach);
    const cand = clampWallPt(env, [
      center[0] + (dx / len) * targetR,
      center[1] + (dz / len) * targetR,
    ]);
    return isPointDryAndInBounds(env, cand[0], cand[1], 3) ? cand : pt;
  });
};

const splitEdgeAtGates = (
  a: Xz,
  b: Xz,
  gates: readonly GateAnchor[],
): readonly (readonly [Xz, Xz])[] => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 2) return [];
  const [tx, tz] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  const cuts: { readonly t0: number; readonly t1: number }[] = [];
  for (const g of gates) {
    const portalHalf = Math.max(g.roadWidth * 0.5 + 1.5, 3.6);
    if (distToSegment2d(g.pos, a, b) > portalHalf + 3.0) continue;
    const proj = (g.pos[0] - a[0]) * tx + (g.pos[1] - a[1]) * tz;
    const t0 = Math.max(0, (proj - portalHalf) / len);
    const t1 = Math.min(1, (proj + portalHalf) / len);
    if (t1 > t0 + 0.01) cuts.push({ t0, t1 });
  }
  cuts.sort((u, v) => u.t0 - v.t0);
  const segs: [Xz, Xz][] = [];
  let cur = 0;
  for (const c of cuts) {
    if (c.t0 > cur + 0.02) {
      segs.push([
        [a[0] + tx * len * cur, a[1] + tz * len * cur],
        [a[0] + tx * len * c.t0, a[1] + tz * len * c.t0],
      ]);
    }
    cur = Math.max(cur, c.t1);
  }
  if (cur < 0.98) {
    segs.push([[a[0] + tx * len * cur, a[1] + tz * len * cur], b]);
  }
  return segs;
};

const appendCut = (perimeter: Xz[], point: Xz, corner: Xz) => {
  if (Math.hypot(point[0] - corner[0], point[1] - corner[1]) > 1e-6) perimeter.push(point);
};

const buildCurtainAndTowers = (
  env: VillageTerrainEnv,
  ring: readonly Xz[],
  gates: readonly GateAnchor[],
): Pick<WorldCompiledFortification, 'wallSegments' | 'towers' | 'perimeter'> => {
  const perimeter: Xz[] = [];
  const wallSegments: WorldCompiledFortification['wallSegments'][number][] = [];
  const towers: WorldCompiledFortification['towers'][number][] = [];
  ring.forEach((pt, i) => {
    perimeter.push(pt);
    const baseY = sampleWallElev(env, pt);
    if (!gates.some((g) => Math.hypot(g.pos[0] - pt[0], g.pos[1] - pt[1]) < 6)) {
      towers.push({
        id: `tower_corner_${i}`,
        pos: pt,
        baseY,
        topY: baseY + 10.5,
        radius: 2.6,
        kind: 'corner',
      });
    }
    const next = ring[(i + 1) % ring.length]!;
    const spans = splitEdgeAtGates(pt, next, gates);
    spans.forEach(([sa, sb], si) => {
      const len = Math.hypot(sb[0] - sa[0], sb[1] - sa[1]);
      if (len < 3) return;
      appendCut(perimeter, sa, pt);
      appendCut(perimeter, sb, next);
      const subs = Math.max(1, Math.ceil(len / 6.0));
      for (let k = 0; k < subs; k += 1) {
        const [t0, t1] = [k / subs, (k + 1) / subs];
        const p0: Xz = [sa[0] + (sb[0] - sa[0]) * t0, sa[1] + (sb[1] - sa[1]) * t0];
        const p1: Xz = [sa[0] + (sb[0] - sa[0]) * t1, sa[1] + (sb[1] - sa[1]) * t1];
        const baseSegY = Math.min(sampleWallElev(env, p0), sampleWallElev(env, p1)) - 1;
        const topSegY = Math.max(sampleWallElev(env, p0), sampleWallElev(env, p1)) + 6.5;
        wallSegments.push({
          id: `curtain_${i}_${si}_${k}`,
          start: p0,
          end: p1,
          baseY: baseSegY,
          topY: topSegY,
          thickness: 2.2,
        });
      }
      if (len >= 28) {
        const mid: Xz = [(sa[0] + sb[0]) * 0.5, (sa[1] + sb[1]) * 0.5];
        const midY = sampleWallElev(env, mid);
        towers.push({
          id: `tower_mid_${i}_${si}`,
          pos: mid,
          baseY: midY,
          topY: midY + 10.0,
          radius: 2.3,
          kind: 'interval',
        });
      }
    });
  });
  return { perimeter, wallSegments, towers };
};

const intersectPerimeterRay = (center: Xz, dir: Xz, ring: readonly Xz[]): Xz | null => {
  let bestT = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const [ex, ez] = [b[0] - a[0], b[1] - a[1]];
    const denom = dir[0] * ez - dir[1] * ex;
    if (Math.abs(denom) < 1e-6) continue;
    const [px, pz] = [a[0] - center[0], a[1] - center[1]];
    const t = (px * ez - pz * ex) / denom;
    const u = (px * dir[1] - pz * dir[0]) / denom;
    if (t > 0 && u >= -1e-4 && u <= 1 + 1e-4 && t < bestT) bestT = t;
  }
  return Number.isFinite(bestT) ? [center[0] + dir[0] * bestT, center[1] + dir[1] * bestT] : null;
};

const pushPairTowers = (
  prefix: string,
  pos: Xz,
  rx: number,
  rz: number,
  flank: number,
  offX: number,
  offZ: number,
  baseY: number,
  topY: number,
  radius: number,
  towers: WorldCompiledFortification['towers'][number][],
): void => {
  towers.push(
    {
      id: `${prefix}_l`,
      pos: [pos[0] - rx * flank + offX, pos[1] - rz * flank + offZ],
      baseY,
      topY,
      radius,
      kind: 'gate_flank',
    },
    {
      id: `${prefix}_r`,
      pos: [pos[0] + rx * flank + offX, pos[1] + rz * flank + offZ],
      baseY,
      topY,
      radius,
      kind: 'gate_flank',
    },
  );
};

const appendGatehouseEntry = (
  env: VillageTerrainEnv,
  center: Xz,
  g: StreetGraphPlan['gates'][number],
  theme: SettlementTheme,
  gatehouses: WorldCompiledFortification['gatehouses'][number][],
  towers: WorldCompiledFortification['towers'][number][],
): void => {
  const baseY = sampleWallElev(env, g.pos);
  const portalWidth = Math.max(g.roadWidth + 1.5, 6.0);
  gatehouses.push({
    id: g.id,
    roadName: g.roadName,
    pos: g.pos,
    facingDeg: facingToward(center, g.pos),
    portalWidth,
    baseY,
    topY: baseY + 11.0,
  });
  const [rx, rz] = [-g.dir[1], g.dir[0]];
  const flank = portalWidth * 0.5 + 1.8;
  pushPairTowers(`${g.id}_flank`, g.pos, rx, rz, flank, 0, 0, baseY, baseY + 11.5, 2.2, towers);
  if (theme?.features.gate_towers) {
    pushPairTowers(
      `${g.id}_barb`,
      g.pos,
      rx,
      rz,
      flank,
      g.dir[0] * 4.2,
      g.dir[1] * 4.2,
      baseY,
      baseY + 10.5,
      1.9,
      towers,
    );
  }
};

const buildFortification = (
  env: VillageTerrainEnv,
  center: Xz,
  graph: StreetGraphPlan,
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[] = [],
  theme: SettlementTheme,
): WorldCompiledFortification => {
  const ring = expandPerimeterOutsideParcels(env, center, graph.perimeter, parcels, entries);
  const gates = graph.gates.map((g) => {
    const dx = g.pos[0] - center[0];
    const dz = g.pos[1] - center[1];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    const dir: Xz = [dx / len, dz / len];
    return {
      ...g,
      pos: clampWallPt(env, intersectPerimeterRay(center, dir, ring) ?? g.pos),
    };
  });
  const { perimeter, wallSegments, towers: baseTowers } = buildCurtainAndTowers(env, ring, gates);
  const towers = [...baseTowers];
  const gatehouses: WorldCompiledFortification['gatehouses'][number][] = [];
  for (const g of gates) appendGatehouseEntry(env, center, g, theme, gatehouses, towers);
  return { perimeter, wallSegments, towers, gatehouses };
};

const buildQuays = (
  env: VillageTerrainEnv,
  center: Xz,
  waterEdges: readonly (readonly [Xz, Xz])[],
  plazaElev: number,
): readonly WorldCompiledQuay[] =>
  waterEdges.slice(0, 6).map(([a, b], idx) => {
    const sa: Xz = [Math.round(a[0]), Math.round(a[1])];
    const sb: Xz = [Math.round(b[0]), Math.round(b[1])];
    const mid: Xz = [(sa[0] + sb[0]) * 0.5, (sa[1] + sb[1]) * 0.5];
    const [dx, dz] = [mid[0] - center[0], mid[1] - center[1]];
    const topY = Math.max(
      env.seaLevel + 2,
      Math.min(plazaElev, Math.round(sampleBaseHeight(env, mid[0], mid[1])) + 1),
    );
    return {
      id: `quay_${idx}`,
      start: sa,
      end: sb,
      topY,
      bottomY: Math.round(env.seaLevel - 2),
      ...(idx < 2 ? { pierDir: snapCardinalDir(dx, dz), pierLength: 9 } : {}),
    };
  });

/** Compiles stepped masonry retaining walls, defensive curtain walls/gatehouses, and harbor quays. */
export const compileSettlementInfrastructure = (
  env: VillageTerrainEnv,
  center: Xz,
  plazaElev: number,
  fortified: boolean,
  theme: SettlementTheme,
  graph: StreetGraphPlan,
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[] = [],
): {
  readonly retainingWalls: readonly WorldCompiledRetainingWall[];
  readonly fortification?: WorldCompiledFortification;
  readonly quays: readonly WorldCompiledQuay[];
} => {
  const retainingWalls = buildParcelRetainingWalls(env, parcels);
  const quays = buildQuays(env, center, graph.waterEdgePoints, plazaElev);
  const fortification = fortified
    ? buildFortification(env, center, graph, parcels, entries, theme)
    : undefined;
  return {
    retainingWalls,
    ...(fortification ? { fortification } : {}),
    quays,
  };
};

interface HarmonicPatch {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly w: number;
  readonly h: number;
  readonly dirichlet: Uint8Array;
  readonly fixed: Uint8Array;
  readonly field: Float32Array;
}

const isProtectedFeaturePoint = (
  source: WorldSourceUnit | undefined,
  wx: number,
  wz: number,
): boolean => {
  if (!source) return false;
  for (const c of source.caves) {
    if (Math.hypot(wx - c.entrance[0], wz - c.entrance[2]) <= c.radius + 6) return true;
  }
  for (const l of source.landmarks) {
    if (Math.hypot(wx - l.at[0], wz - l.at[2]) <= 8) return true;
  }
  for (const z of source.zones) {
    const b = z.bounds;
    if (wx >= b.minX - 2 && wx <= b.maxX + 2 && wz >= b.minZ - 2 && wz <= b.maxZ + 2) return true;
  }
  return false;
};

/** Level of the nearest street whose paving covers the spot. */
const sampleStreetTarget = (
  streets: readonly StreetLevel[],
  wx: number,
  wz: number,
): number | null => {
  let [bestD, bestY]: [number, number | null] = [Infinity, null];
  for (const s of streets) {
    const d = Math.hypot(wx - s.at[0], wz - s.at[1]);
    if (d > s.halfWidth || d >= bestD) continue;
    [bestD, bestY] = [d, s.y];
  }
  return bestY;
};

/** Fields stay the level beds the terrace pass cut for them. */
const isFieldCell = (village: PlannedVillage, wx: number, wz: number): boolean =>
  village.farmPlots.some((f) =>
    isPointInPlacement(
      { position: [f.center[0], 0, f.center[1]], facingDeg: f.facingDeg, footprint: f.size },
      wx,
      wz,
      1,
    ),
  );

const seedHarmonicCell = (
  patch: HarmonicPatch,
  lx: number,
  lz: number,
  gx: number,
  gz: number,
  village: PlannedVillage,
  env: VillageTerrainEnv,
  streets: readonly StreetLevel[],
  source: WorldSourceUnit | undefined,
): void => {
  const pIdx = lz * patch.w + lx;
  const gIdx = gz * env.gridSize + gx;
  const wx = gridWorldCoord(gx, env.gridSize, env.size);
  const wz = gridWorldCoord(gz, env.gridSize, env.size);
  const dist = Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]);
  const outer = village.radius + village.gradeWidth;
  if (
    isWetCell(env, gIdx) ||
    env.lockedPads[gIdx] ||
    dist > outer ||
    isFieldCell(village, wx, wz) ||
    isProtectedFeaturePoint(source, wx, wz)
  ) {
    patch.dirichlet[pIdx] = 1;
    patch.fixed[pIdx] = 1;
    patch.field[pIdx] = env.heights[gIdx]!;
    return;
  }
  if (dist <= Math.max(2.5, village.plazaRadius * 0.65)) {
    patch.dirichlet[pIdx] = 1;
    patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, village.plazaElevation);
    return;
  }
  const stY = sampleStreetTarget(streets, wx, wz);
  if (stY !== null) {
    patch.dirichlet[pIdx] = 1;
    patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, Math.round(stY));
    return;
  }
  patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, env.heights[gIdx]!);
};

const lipschitzClampCell = (
  patch: HarmonicPatch,
  lx: number,
  lz: number,
  candidate: number,
  maxUp: number,
  maxDown: number,
): number => {
  let lo = -Infinity;
  let hi = Infinity;
  const w = patch.w;
  const pIdx = lz * w + lx;
  for (const nIdx of [pIdx - 1, pIdx + 1, pIdx - w, pIdx + w]) {
    const nh = patch.field[nIdx]!;
    lo = Math.max(lo, nh - maxDown);
    hi = Math.min(hi, nh + maxUp);
  }
  if (lo > hi) return (lo + hi) * 0.5;
  return Math.max(lo, Math.min(hi, candidate));
};

const relaxPatchPass = (
  patch: HarmonicPatch,
  village: PlannedVillage,
  env: VillageTerrainEnv,
  yardSlope: number,
): void => {
  const pioneer = village.explicitElevation !== undefined || village.radius >= 28;
  const cutStep = (pioneer ? 1.0 : 1.43) * env.cellSize;
  const fillStep = (pioneer ? 1.0 : 0.58) * env.cellSize;
  const yardStep = yardSlope * env.cellSize;
  for (let lz = 1; lz < patch.h - 1; lz += 1) {
    const wz = gridWorldCoord(patch.minZ + lz, env.gridSize, env.size);
    for (let lx = 1; lx < patch.w - 1; lx += 1) {
      const pIdx = lz * patch.w + lx;
      if (patch.dirichlet[pIdx]) continue;
      const wx = gridWorldCoord(patch.minX + lx, env.gridSize, env.size);
      const dist = Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]);
      const avg =
        (patch.field[pIdx - 1]! +
          patch.field[pIdx + 1]! +
          patch.field[pIdx - patch.w]! +
          patch.field[pIdx + patch.w]!) *
        0.25;
      const clamped =
        dist <= village.radius
          ? lipschitzClampCell(patch, lx, lz, avg, yardStep, yardStep)
          : lipschitzClampCell(patch, lx, lz, avg, cutStep, fillStep);
      const gIdx = (patch.minZ + lz) * env.gridSize + (patch.minX + lx);
      patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, clamped);
    }
  }
};

const commitHarmonicField = (
  patch: HarmonicPatch,
  village: PlannedVillage,
  env: VillageTerrainEnv,
): void => {
  const yardSlope =
    village.explicitElevation !== undefined || village.theme.features.fixed_grade
      ? 0.04
      : Math.max(0.12, village.theme.grade);
  for (let pass = 0; pass < 36; pass += 1) relaxPatchPass(patch, village, env, yardSlope);
  for (let lz = 1; lz < patch.h - 1; lz += 1) {
    const gz = patch.minZ + lz;
    for (let lx = 1; lx < patch.w - 1; lx += 1) {
      const pIdx = lz * patch.w + lx;
      if (patch.fixed[pIdx]) continue;
      const gIdx = gz * env.gridSize + (patch.minX + lx);
      if (!env.lockedPads[gIdx] && !isWetCell(env, gIdx)) {
        env.heights[gIdx] = clampAboveNeighborWater(env, gIdx, Math.round(patch.field[pIdx]!));
      }
    }
  }
};

/**
 * Solves a Lipschitz-bounded harmonic membrane (`nabla^2 h = 0`) across free interior & blend
 * cells while locking Dirichlet boundaries on building pads, forecourts, streets, caves, and wild rim.
 */
const solveHarmonicSettlementMembrane = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  bounds: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  },
  source?: WorldSourceUnit,
): void => {
  const w = bounds.maxX - bounds.minX + 1;
  const h = bounds.maxZ - bounds.minZ + 1;
  if (w < 3 || h < 3) return;
  const patch: HarmonicPatch = {
    minX: bounds.minX,
    maxX: bounds.maxX,
    minZ: bounds.minZ,
    maxZ: bounds.maxZ,
    w,
    h,
    dirichlet: new Uint8Array(w * h),
    fixed: new Uint8Array(w * h),
    field: new Float32Array(w * h),
  };
  const nodes = new Map(village.streetGraph.nodes.map((n) => [n.id, n]));
  const streets = village.streetGraph.edges.flatMap((e) => streetLevels(e, nodes));
  for (let lz = 0; lz < h; lz += 1) {
    const gz = bounds.minZ + lz;
    for (let lx = 0; lx < w; lx += 1) {
      seedHarmonicCell(patch, lx, lz, bounds.minX + lx, gz, village, env, streets, source);
    }
  }
  commitHarmonicField(patch, village, env);
};

/** Diagonals count: a lane that turns steps from one voxel column straight to the one beyond. */
const STEP_DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
] as const;

const isLockedOrWet = (
  env: Pick<VillageTerrainEnv, 'heights' | 'riverMask' | 'waterLevel' | 'seaLevel'>,
  idx: number,
  mask: Uint8Array,
): boolean =>
  env.riverMask[idx]! > 0.25 ||
  env.heights[idx]! <= env.seaLevel ||
  env.waterLevel[idx]! >= env.heights[idx]! + 0.05 ||
  Boolean(mask[idx]);

const visitBoundNeighbors = (
  idx: number,
  gridSize: number,
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  minF: Map<number, number>,
  maxF: Map<number, number>,
  queue: number[],
): void => {
  const gx = idx % gridSize;
  const gz = (idx - gx) / gridSize;
  const lo = minF.get(idx)! - 1;
  const hi = maxF.get(idx)! + 1;
  for (const [dx, dz] of STEP_DIRS) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
    const nIdx = nz * gridSize + nx;
    if (!inSet.has(nIdx) || fixed.has(nIdx)) continue;
    const prevLo = minF.get(nIdx) ?? -Infinity;
    const prevHi = maxF.get(nIdx) ?? Infinity;
    if (lo <= prevLo && hi >= prevHi) continue;
    minF.set(nIdx, Math.max(prevLo, lo));
    maxF.set(nIdx, Math.min(prevHi, hi));
    queue.push(nIdx);
  }
};

const bfsFixedBounds = (
  ordered: readonly number[],
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  gridSize: number,
): {
  readonly minF: Map<number, number>;
  readonly maxF: Map<number, number>;
} => {
  const minF = new Map<number, number>();
  const maxF = new Map<number, number>();
  const queue: number[] = [];
  for (const [idx, y] of fixed) {
    minF.set(idx, y);
    maxF.set(idx, y);
    queue.push(idx);
  }
  for (let head = 0; head < queue.length; head += 1) {
    visitBoundNeighbors(queue[head]!, gridSize, inSet, fixed, minF, maxF, queue);
  }
  for (const idx of ordered) {
    if (!minF.has(idx)) {
      minF.set(idx, -Infinity);
      maxF.set(idx, Infinity);
    }
  }
  return { minF, maxF };
};

const visitLipschitzNeighbors = (
  idx: number,
  gridSize: number,
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  vals: Map<number, number>,
  upper: boolean,
  queue: number[],
  inQ: Set<number>,
): void => {
  const gx = idx % gridSize;
  const gz = (idx - gx) / gridSize;
  const limit = upper ? vals.get(idx)! + 1 : vals.get(idx)! - 1;
  for (const [dx, dz] of STEP_DIRS) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
    const nIdx = nz * gridSize + nx;
    if (!inSet.has(nIdx) || fixed.has(nIdx)) continue;
    const cur = vals.get(nIdx)!;
    if (upper ? cur <= limit : cur >= limit) continue;
    vals.set(nIdx, limit);
    if (!inQ.has(nIdx)) {
      inQ.add(nIdx);
      queue.push(nIdx);
    }
  }
};

const propagateLipschitz = (
  ordered: readonly number[],
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  init: ReadonlyMap<number, number>,
  gridSize: number,
  upper: boolean,
): Map<number, number> => {
  const vals = new Map(init);
  const queue = [...ordered].sort((a, b) =>
    upper ? vals.get(a)! - vals.get(b)! : vals.get(b)! - vals.get(a)!,
  );
  const inQ = new Set<number>(queue);
  for (let head = 0; head < queue.length; head += 1) {
    const idx = queue[head]!;
    inQ.delete(idx);
    visitLipschitzNeighbors(idx, gridSize, inSet, fixed, vals, upper, queue, inQ);
  }
  return vals;
};

/** Enforces exact 1-Lipschitz (`|Δh| <= 1`) voxel column steps across all vertices of a lane set. */
const solveLaneLipschitzHeights = (
  ordered: readonly number[],
  inSet: ReadonlySet<number>,
  env: Pick<
    VillageTerrainEnv,
    'heights' | 'baseHeights' | 'riverMask' | 'waterLevel' | 'gridSize' | 'seaLevel'
  >,
  mask: Uint8Array,
): void => {
  if (ordered.length === 0) return;
  const fixed = new Map<number, number>();
  for (const idx of ordered) {
    if (isLockedOrWet(env, idx, mask)) fixed.set(idx, Math.round(env.heights[idx]!));
  }
  const { minF, maxF } = bfsFixedBounds(ordered, inSet, fixed, env.gridSize);
  const h0 = new Map<number, number>();
  for (const idx of ordered) {
    const raw = Math.round(env.heights[idx]!);
    const lo = minF.get(idx)!;
    const hi = maxF.get(idx)!;
    h0.set(idx, lo > hi ? Math.floor((lo + hi) * 0.5) : Math.max(lo, Math.min(hi, raw)));
  }
  const up = propagateLipschitz(ordered, inSet, fixed, h0, env.gridSize, true);
  const dn = propagateLipschitz(ordered, inSet, fixed, h0, env.gridSize, false);
  for (const idx of ordered) {
    if (fixed.has(idx)) continue;
    const target = Math.floor((up.get(idx)! + dn.get(idx)!) * 0.5);
    const val = clampAboveNeighborWater(env, idx, target);
    env.heights[idx] = val > target ? Math.ceil(val) : target;
  }
};
