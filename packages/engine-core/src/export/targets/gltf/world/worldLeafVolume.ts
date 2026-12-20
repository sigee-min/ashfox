import { worldBlockHash } from '../../../../math/blockHash';
/**
 * Chunk-aligned Z^3 cutout leaf-block volume. Leaves soft-stamp strictly into air: any solid
 * voxel or core sub-voxel already in the cell wins, so trunks, branches, walls and lamps stay
 * visible through and are never clipped by 16x16 leaf pores.
 */
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
export interface ChunkLeafVolume {
  readonly originX: number;
  readonly originZ: number;
  readonly n: number;
  readonly stride: number;
  readonly stepM: number;
  readonly stepY: number;
  readonly minY: number;
  readonly height: number;
  /** `0` = empty, `v >= 1` = `surface.leaves.slots[v - 1]`. */
  readonly cells: Uint16Array;
  /** Tree ground Y per leaf voxel (for height-attenuated canopy sway). */
  readonly baseY: Int16Array;
  count: number;
}

/** Shared region leaf volume and its fine-to-coarse cell factor. */
export interface RegionLeaves {
  readonly lv: ChunkLeafVolume;
  readonly factor: number;
}

export const createEmptyLeafVolume = (vol: ChunkVoxelVolume): ChunkLeafVolume => {
  const total = vol.stride * vol.stride * vol.height;
  return {
    originX: vol.originX,
    originZ: vol.originZ,
    n: vol.n,
    stride: vol.stride,
    stepM: vol.stepM,
    stepY: vol.stepY,
    minY: vol.minY,
    height: vol.height,
    cells: new Uint16Array(total),
    baseY: new Int16Array(total),
    count: 0,
  };
};

export const leafVoxelIndex = (lv: ChunkLeafVolume, px: number, ly: number, pz: number): number =>
  (pz * lv.stride + px) * lv.height + ly;

export const getLeafLocal = (lv: ChunkLeafVolume, cx: number, ly: number, cz: number): number => {
  const [px, pz] = [cx + 1, cz + 1];
  if (px < 0 || px >= lv.stride || pz < 0 || pz >= lv.stride || ly < 0 || ly >= lv.height) {
    return 0;
  }
  return lv.cells[leafVoxelIndex(lv, px, ly, pz)]!;
};

const coarseLeafThreshold = (factor: number): number =>
  factor >= 4 ? Math.ceil(factor * factor * 0.4) : 2;

export interface CoarseLeafCache {
  readonly bounds: readonly number[];
  readonly stride: number;
  readonly height: number;
  readonly threshold: number;
  readonly packed: Uint32Array | null;
  readonly baseY: Int16Array | null;
}

const bumpBounds = (b: number[], cx: number, cy: number, cz: number, n: number): void => {
  b[0] = Math.min(b[0]!, cx);
  b[1] = Math.max(b[1]!, cx);
  b[2] = Math.min(b[2]!, cy);
  b[3] = Math.max(b[3]!, cy);
  b[4] = Math.min(b[4]!, cz);
  b[5] = Math.max(b[5]!, cz);
  if (cx >= 0 && cx < n && cz >= 0 && cz < n) b[6] = 1;
};

const stripAxis = (
  d: number,
  nFine: number,
  factor: number,
  n: number,
): readonly [number, number, number] =>
  d < 0
    ? [Math.max(0, nFine - factor), nFine, -1]
    : d > 0
      ? [0, Math.min(nFine, factor), n]
      : [0, nFine, -2];

const scanNeighborCoarseStrip = (
  nlv: ChunkLeafVolume,
  factor: number,
  n: number,
  height: number,
  lvMinY: number,
  dx: number,
  dz: number,
  onHit: (ci: number, c: number, by: number, cx: number, cy: number, cz: number) => void,
): void => {
  const stride = n + 2;
  const [x0, x1, fixedX] = stripAxis(dx, nlv.n, factor, n);
  const [z0, z1, fixedZ] = stripAxis(dz, nlv.n, factor, n);
  const yShift = Math.round((nlv.minY - lvMinY) / nlv.stepY);
  const [y0, y1] = [Math.max(0, -yShift), Math.min(nlv.height, height * factor - yShift)];
  for (let nz = z0; nz < z1; nz += 1) {
    const cz = fixedZ === -2 ? Math.floor(nz / factor) : fixedZ;
    for (let nx = x0; nx < x1; nx += 1) {
      const cx = fixedX === -2 ? Math.floor(nx / factor) : fixedX;
      const row = leafVoxelIndex(nlv, nx + 1, 0, nz + 1);
      const col = ((cz + 1) * stride + cx + 1) * height;
      for (let ny = y0; ny < y1; ny += 1) {
        const c = nlv.cells[row + ny]!;
        if (c <= 0) continue;
        const cy = Math.floor((ny + yShift) / factor);
        onHit(col + cy, c, nlv.baseY[row + ny]!, cx, cy, cz);
      }
    }
  }
};

const fillCoarseHalo = (
  coarse: boolean,
  neighborLeaves: readonly (ChunkLeafVolume | null)[] | undefined,
  factor: number,
  n: number,
  height: number,
  lvMinY: number,
  b: number[],
  onHit: (ci: number, c: number, by: number, cx: number, cy: number, cz: number) => void,
): void => {
  if (!coarse || !neighborLeaves || b[1]! < b[0]! || !b[6]) return;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dz === 0) continue;
      const nlv = neighborLeaves[(dz + 1) * 3 + dx + 1];
      if (nlv && nlv.count > 0) {
        scanNeighborCoarseStrip(nlv, factor, n, height, lvMinY, dx, dz, onHit);
      }
    }
  }
};

const scanWindow = (
  lv: ChunkLeafVolume,
  n: number,
  step: number,
  coarse: boolean,
  neighborLeaves: readonly (ChunkLeafVolume | null)[] | undefined,
): readonly [number, number] =>
  coarse && neighborLeaves !== undefined
    ? [1, Math.min(lv.stride, n * step + 1)]
    : [0, Math.min(lv.stride, (n + 1) * step + 1)];

/**
 * Single-pass coarse leaf bounds + optional occupancy/code/max-baseY cache for `(n, height)`
 * with 1-cell halo. When `neighborLeaves` is supplied for a coarse build, populates the halo
 * ring from each adjacent chunk's `factor`-wide interior boundary strip (including diagonals).
 * Returns `null` when no interior coarse cell meets the threshold.
 */
export const buildCoarseLeafCache = (
  lv: ChunkLeafVolume,
  factor: number,
  n: number,
  height: number,
  neighborLeaves?: readonly (ChunkLeafVolume | null)[],
): CoarseLeafCache | null => {
  const coarse = factor > 1;
  const threshold = coarse ? coarseLeafThreshold(factor) : 1;
  if (lv.count < threshold) return null;
  const [stride, step] = [n + 2, coarse ? factor : 1];
  const packed = coarse ? new Uint32Array(stride * stride * height) : null;
  const baseY = coarse ? new Int16Array(stride * stride * height) : null;
  const [pStart, pzEnd] = scanWindow(lv, n, step, coarse, neighborLeaves);
  const [yEnd, b] = [Math.min(lv.height, height * step), [n + 1, -2, height, -1, n + 1, -2, 0]];
  let rem = lv.count;
  const hit = (ci: number, c: number, by: number, cx: number, cy: number, cz: number): void => {
    if (!packed) return bumpBounds(b, cx, cy, cz, n);
    const prev = packed[ci]!;
    if (prev === 0) {
      packed[ci] = 0x10000 | c;
      baseY![ci] = by;
      return;
    }
    baseY![ci] = Math.max(baseY![ci]!, by);
    const hits = prev >>> 16;
    if (hits >= threshold) return;
    const next = hits + 1;
    packed[ci] = (next << 16) | (prev & 0xffff);
    if (next === threshold) bumpBounds(b, cx, cy, cz, n);
  };
  scan: for (let pz = pStart; pz < pzEnd; pz += 1) {
    const pcz = Math.floor((pz + step - 1) / step);
    for (let px = pStart; px < pzEnd; px += 1) {
      const pcx = Math.floor((px + step - 1) / step);
      const [row, col] = [(pz * lv.stride + px) * lv.height, (pcz * stride + pcx) * height];
      for (let y = 0; y < yEnd; y += 1) {
        const c = lv.cells[row + y]!;
        if (c <= 0) continue;
        const cy = Math.floor(y / step);
        hit(col + cy, c, lv.baseY[row + y]!, pcx - 1, cy, pcz - 1);
        if ((rem -= 1) === 0) break scan;
      }
    }
  }
  fillCoarseHalo(coarse, neighborLeaves, factor, n, height, lv.minY, b, hit);
  return b[1]! < b[0]! || !b[6] ? null : { bounds: b, stride, height, threshold, packed, baseY };
};

/**
 * Samples the canonical leaf code at local coarse cell `(cx, ly, cz)` (including 1-cell halo
 * `cx, cz` in `[-1, lv.n / factor]`), returning `0` when empty or below the coarse occupancy
 * threshold. When `outBaseY` is provided and the result is nonzero, writes the tree ground Y
 * into `outBaseY[0]`.
 */
export const sampleCoarseLeaf = (
  lv: ChunkLeafVolume,
  cx: number,
  ly: number,
  cz: number,
  factor: number,
  outBaseY?: Int16Array,
): number => {
  if (factor <= 1) {
    const code = getLeafLocal(lv, cx, ly, cz);
    if (code > 0 && outBaseY) outBaseY[0] = lv.baseY[leafVoxelIndex(lv, cx + 1, ly, cz + 1)]!;
    return code;
  }
  const z0 = Math.max(-1, cz * factor);
  const z1 = Math.min(lv.n + 1, cz * factor + factor);
  const x0 = Math.max(-1, cx * factor);
  const x1 = Math.min(lv.n + 1, cx * factor + factor);
  const y0 = Math.max(0, ly * factor);
  const y1 = Math.min(lv.height, ly * factor + factor);
  const threshold = coarseLeafThreshold(factor);
  let count = 0;
  let pick = 0;
  let pickBase = 0;
  for (let lz = z0; lz < z1; lz += 1) {
    for (let lx = x0; lx < x1; lx += 1) {
      for (let y = y0; y < y1; y += 1) {
        const c = getLeafLocal(lv, lx, y, lz);
        if (c <= 0) continue;
        if (pick === 0) {
          pick = c;
          if (outBaseY) pickBase = lv.baseY[leafVoxelIndex(lv, lx + 1, y, lz + 1)]!;
        }
        if ((count += 1) >= threshold) {
          if (outBaseY) outBaseY[0] = pickBase;
          return pick;
        }
      }
    }
  }
  return 0;
};

/**
 * True when a core or one-block halo cell of `vol` holds a sub-voxel (slab, stair, lamp, fence,
 * door, ...). Halo cells read the neighbour-owned `haloSubKinds`, so both chunks sharing a
 * border make the same stamping decision there.
 */
export const hasSubVoxelLocal = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
): boolean => {
  if (cx >= 0 && cx < vol.n && cz >= 0 && cz < vol.n) {
    return vol.subMap.has((cz * vol.n + cx) * vol.height + ly);
  }
  const [px, pz] = [cx + 1, cz + 1];
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride) return false;
  return vol.haloSubKinds.has((pz * vol.stride + px) * vol.height + ly);
};

const isCellOccupiedLocal = (vol: ChunkVoxelVolume, cx: number, ly: number, cz: number): boolean =>
  getLayerLocal(vol, cx, ly, cz) >= 0 || hasSubVoxelLocal(vol, cx, ly, cz);

/** Soft-stamps one leaf voxel of a bound surface at world `(wx, wy, wz)` into air only. */
export const setLeafWorld = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  wx: number,
  wy: number,
  wz: number,
  code: number,
  groundY: number,
): void => {
  const cx = Math.floor((wx - lv.originX) / lv.stepM);
  const cz = Math.floor((wz - lv.originZ) / lv.stepM);
  const ly = Math.floor((wy - lv.minY) / lv.stepY);
  const [px, pz] = [cx + 1, cz + 1];
  if (px < 0 || px >= lv.stride || pz < 0 || pz >= lv.stride || ly < 0 || ly >= lv.height) return;
  if (isCellOccupiedLocal(vol, cx, ly, cz)) return;
  const idx = leafVoxelIndex(lv, px, ly, pz);
  const hadLeaf = lv.cells[idx] !== 0;
  if (!hadLeaf) lv.count += 1;
  const slot = vol.surface.leaves.slots[code - 1]!;
  const { variants, seed } = vol.surface.traits[slot]!;
  lv.cells[idx] = variants === 1 ? code : code + (worldBlockHash(wx, wy, wz, seed) % variants);
  lv.baseY[idx] = hadLeaf ? Math.max(lv.baseY[idx]!, groundY) : groundY;
};
