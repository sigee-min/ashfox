import { collectBasin, type LakeGrid, type LakeWorkspace } from './hydroLakes';
import {
  WATER_FLUSH_OFFSET as FLUSH_OFFSET,
  DRY_WATER_LEVEL,
  hasStandingWater,
} from './waterSurface';
import type { WorldTerrainEdge } from '../../project/world/contract';

export interface RiverStep {
  readonly cx: number;
  readonly cz: number;
  readonly idx: number;
  readonly wx: number;
  readonly wz: number;
  readonly radiusM: number;
  readonly carveDepth: number;
  readonly bankCap: number;
  readonly preH: number;
}

export interface WaterRegion extends LakeGrid {
  readonly oceanMask: Uint8Array;
  readonly riverMask: Float32Array;
}

interface RiverPoolContext extends WaterRegion {
  readonly preCarveHeights: Float32Array;
  readonly seaLevel: number;
  readonly edge: WorldTerrainEdge;
}

const snapFlushPool = (level: number): number =>
  Math.floor(level - FLUSH_OFFSET + 1e-4) + FLUSH_OFFSET;

/** Computes minimum bank ceiling across neighboring uncarved rim cells for one river step. */
export const measureStepBankCap = (
  ctx: RiverPoolContext,
  cx: number,
  cz: number,
  maxDist: number,
): number => {
  const radCells = Math.max(1, Math.ceil(maxDist / ctx.cellSize)) + 1;
  const [minZ, maxZ] = [Math.max(1, cz - radCells), Math.min(ctx.gridSize - 2, cz + radCells)];
  const [minX, maxX] = [Math.max(1, cx - radCells), Math.min(ctx.gridSize - 2, cx + radCells)];
  let minCap = Infinity;
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const [dz, rowBase] = [nz - cz, nz * ctx.gridSize];
    for (let nx = minX; nx <= maxX; nx += 1) {
      const distM = Math.hypot(nx - cx, dz) * ctx.cellSize;
      if (distM <= maxDist || distM > maxDist + ctx.cellSize * 1.35) continue;
      const ni = rowBase + nx;
      if (ctx.lockedPads[ni] || ctx.lakeMask[ni] || ctx.oceanMask[ni]) continue;
      const cap = Math.round(ctx.preCarveHeights[ni]!) - 0.12;
      if (cap < minCap) minCap = cap;
    }
  }
  return minCap;
};

/** Constructs a monotonic Pool-and-Drop longitudinal profile with plunge pools at cascade drops (>0.6m). */
export const buildPoolAndDropProfile = (
  steps: readonly RiverStep[],
  ctx: RiverPoolContext,
): { readonly pools: readonly number[]; readonly plunges: readonly boolean[] } => {
  const minPool = ctx.edge === 'ocean' ? ctx.seaLevel + FLUSH_OFFSET : DRY_WATER_LEVEL;
  const pools: number[] = [];
  const plunges: boolean[] = [];
  if (steps.length === 0) return { pools, plunges };
  const targetLevel = (s: RiverStep) => {
    const desired = snapFlushPool(s.preH - Math.min(0.85, 0.25 + s.carveDepth * 0.16) + 0.35);
    return Math.max(minPool, Math.min(snapFlushPool(s.bankCap), desired));
  };
  let curPool = targetLevel(steps[0]!);
  for (let k = 0; k < steps.length; k += 1) {
    const s = steps[k]!;
    const target = targetLevel(s);
    let isPlunge = false;
    if (target <= curPool - 0.95 || curPool > s.bankCap + 0.05) {
      const nextPool = Math.max(minPool, Math.min(curPool, target));
      if (curPool - nextPool > 0.6) isPlunge = true;
      curPool = nextPool;
    }
    pools.push(curPool);
    plunges.push(isPlunge);
  }
  return { pools, plunges };
};

const minDryBankCap = (idx: number, ctx: WaterRegion): number => {
  const { heights, waterLevel, riverMask, lakeMask, oceanMask, gridSize } = ctx;
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  let cap = Infinity;
  const check = (ni: number) => {
    const dry = !lakeMask[ni] && !oceanMask[ni] && riverMask[ni]! < 0.22;
    if (dry && !hasStandingWater(waterLevel[ni]!, Math.round(heights[ni]!))) {
      cap = Math.min(cap, Math.round(heights[ni]!) - 0.12);
    }
  };
  for (const d of [-1, 1]) {
    if (x + d >= 0 && x + d < gridSize) check(idx + d);
    if (z + d >= 0 && z + d < gridSize) check(idx + d * gridSize);
  }
  return cap;
};

const CAP_TILE_SHIFT = 4;
const CAP_TILE_SIZE = 1 << CAP_TILE_SHIFT;
const CAP_TILE_MASK = CAP_TILE_SIZE - 1;
const CAP_TILE_LEN = CAP_TILE_SIZE * CAP_TILE_SIZE;

interface SparseCaps {
  readonly gridSize: number;
  readonly tilesPerAxis: number;
  readonly tiles: (Float32Array | undefined)[];
  readonly rowUsed: Uint8Array;
  hasAny: boolean;
}

const createSparseCaps = (gridSize: number): SparseCaps => {
  const tilesPerAxis = (gridSize + CAP_TILE_MASK) >> CAP_TILE_SHIFT;
  return {
    gridSize,
    tilesPerAxis,
    tiles: new Array<Float32Array | undefined>(tilesPerAxis * tilesPerAxis),
    rowUsed: new Uint8Array(gridSize),
    hasAny: false,
  };
};

const setSparseCap = (caps: SparseCaps, x: number, z: number, value: number): void => {
  const tileIdx = (z >> CAP_TILE_SHIFT) * caps.tilesPerAxis + (x >> CAP_TILE_SHIFT);
  let tile = caps.tiles[tileIdx];
  if (!tile) {
    tile = new Float32Array(CAP_TILE_LEN).fill(Infinity);
    caps.tiles[tileIdx] = tile;
    caps.hasAny = true;
  }
  tile[((z & CAP_TILE_MASK) << CAP_TILE_SHIFT) | (x & CAP_TILE_MASK)] = value;
  caps.rowUsed[z] = 1;
};

const getSparseCap = (caps: SparseCaps, x: number, z: number): number => {
  const tile = caps.tiles[(z >> CAP_TILE_SHIFT) * caps.tilesPerAxis + (x >> CAP_TILE_SHIFT)];
  return tile ? tile[((z & CAP_TILE_MASK) << CAP_TILE_SHIFT) | (x & CAP_TILE_MASK)]! : Infinity;
};

const forEachSparseCap = (
  caps: SparseCaps,
  visit: (idx: number, x: number, z: number, tile: Float32Array, off: number) => void,
): void => {
  const { gridSize, tilesPerAxis, tiles, rowUsed } = caps;
  for (let z = 0; z < gridSize; z += 1) {
    if (!rowUsed[z]) continue;
    const tzBase = (z >> CAP_TILE_SHIFT) * tilesPerAxis;
    const rowBase = z * gridSize;
    const rzOff = (z & CAP_TILE_MASK) << CAP_TILE_SHIFT;
    for (let tx = 0; tx < tilesPerAxis; tx += 1) {
      const tile = tiles[tzBase + tx];
      if (!tile) continue;
      const x0 = tx << CAP_TILE_SHIFT;
      const xEnd = Math.min(CAP_TILE_SIZE, gridSize - x0);
      for (let lx = 0; lx < xEnd; lx += 1) visit(rowBase + x0 + lx, x0 + lx, z, tile, rzOff | lx);
    }
  }
};

const relaxCellCap = (
  caps: SparseCaps,
  i: number,
  x: number,
  z: number,
  tile: Float32Array,
  off: number,
  inRegion: (i: number) => boolean,
  canShare: (a: number, b: number) => boolean,
): void => {
  const { gridSize } = caps;
  let cur = tile[off]!;
  const pull = (ni: number, nx: number, nz: number) => {
    if (inRegion(ni) && canShare(i, ni)) {
      const nb = getSparseCap(caps, nx, nz);
      if (nb < cur) cur = nb;
    }
  };
  if (x > 0) pull(i - 1, x - 1, z);
  if (x + 1 < gridSize) pull(i + 1, x + 1, z);
  if (z > 0) pull(i - gridSize, x, z - 1);
  if (z + 1 < gridSize) pull(i + gridSize, x, z + 1);
  tile[off] = cur;
};

const lowerBed = (ctx: WaterRegion, i: number): void => {
  const { waterLevel, heights } = ctx;
  if (!hasStandingWater(waterLevel[i]!, Math.round(heights[i]!))) {
    heights[i] = Math.min(heights[i]!, waterLevel[i]! - FLUSH_OFFSET);
  }
};

export const containRivers = (ctx: WaterRegion): void => {
  const { waterLevel, lockedPads, gridSize, riverMask, lakeMask, oceanMask } = ctx;
  const inRegion = (i: number) => riverMask[i]! >= 0.22 && !lakeMask[i] && !oceanMask[i];
  const samePool = (a: number, b: number) => Math.abs(waterLevel[a]! - waterLevel[b]!) < 0.08;
  const caps = createSparseCaps(gridSize);
  for (let z = 0; z < gridSize; z += 1) {
    const rowBase = z * gridSize;
    for (let x = 0; x < gridSize; x += 1) {
      const i = rowBase + x;
      if (inRegion(i)) setSparseCap(caps, x, z, lockedPads[i] ? Infinity : minDryBankCap(i, ctx));
    }
  }
  if (!caps.hasAny) return;
  for (let pass = 0; pass < 4; pass += 1) {
    forEachSparseCap(caps, (i, x, z, tile, off) => {
      if (inRegion(i)) relaxCellCap(caps, i, x, z, tile, off, inRegion, samePool);
    });
  }
  forEachSparseCap(caps, (i, _x, _z, tile, off) => {
    if (!inRegion(i) || lockedPads[i]) return;
    const cap = tile[off]!;
    if (waterLevel[i]! > cap) waterLevel[i] = snapFlushPool(cap);
    lowerBed(ctx, i);
  });
};

export const containLakes = (ctx: WaterRegion, work: LakeWorkspace): void => {
  const { lakeMask, lockedPads, gridSize, waterLevel } = ctx;
  const { cells, visited } = work;
  visited.fill(0);
  const accepts = (i: number) => !!lakeMask[i] && !lockedPads[i];
  for (let i = 0; i < lakeMask.length; i++) {
    if (visited[i] || !accepts(i)) continue;
    const end = collectBasin(work, 0, i, gridSize, accepts);
    let cap = Infinity,
      level = Infinity;
    for (let k = 0; k < end; k++) {
      const j = cells[k]!;
      cap = Math.min(cap, minDryBankCap(j, ctx));
      // A terminus pond can join a previously extracted basin.
      level = Math.min(level, waterLevel[j]!);
    }
    cap = Math.fround(cap);
    if (level > cap) level = snapFlushPool(cap);
    for (let k = 0; k < end; k++) {
      const j = cells[k]!;
      waterLevel[j] = level;
      lowerBed(ctx, j);
    }
  }
};
