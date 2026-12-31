/** Canopy distance from exposed leaf faces. */
import { VOXEL_GI_DIRS6 } from './constants';

export const CANOPY_MAX_DEPTH = 3;
export const CANOPY_DEPTH_AO_STEP = 0.2;
export const CANOPY_MIN_INTERIOR_AO = 0.4;

export interface CanopyVolumeField {
  readonly strideX: number;
  readonly height: number;
  readonly strideZ: number;
  /** Bounded BFS depth from genuine exterior air exposure (`-1` for non-leaf, capped at `CANOPY_MAX_DEPTH`). */
  readonly depth: Int16Array;
  /** Monotonic interior distance AO per padded cell derived from `depth`. */
  readonly interiorAo: Float32Array;
}

const decodeCell = (
  cur: number,
  strideX: number,
  height: number,
): readonly [number, number, number] => {
  const py = cur % height;
  const col = (cur - py) / height;
  const px = col % strideX;
  return [px, py, (col - px) / strideX];
};

const isCellExposed = (
  strideX: number,
  height: number,
  strideZ: number,
  px: number,
  py: number,
  pz: number,
  isLeaf: (px: number, py: number, pz: number) => boolean,
  isSolid: (px: number, py: number, pz: number) => boolean,
  haloSafe: boolean,
  isKnown?: (px: number, py: number, pz: number) => boolean,
): boolean =>
  VOXEL_GI_DIRS6.some(([dx, dy, dz]) => {
    const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
    if (nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ) {
      return !haloSafe;
    }
    if (isKnown && !isKnown(nx, ny, nz)) return false;
    return !isLeaf(nx, ny, nz) && !isSolid(nx, ny, nz);
  });

const seedDistanceQueue = (
  strideX: number,
  height: number,
  strideZ: number,
  isLeaf: (px: number, py: number, pz: number) => boolean,
  isSolid: (px: number, py: number, pz: number) => boolean,
  leafMask: Uint8Array,
  dist: Int16Array,
  queue: Int32Array,
  haloSafe: boolean,
  isKnown?: (px: number, py: number, pz: number) => boolean,
): number => {
  const idxOf = (px: number, py: number, pz: number): number => (pz * strideX + px) * height + py;
  let dTail = 0;
  for (let pz = 0; pz < strideZ; pz += 1) {
    for (let px = 0; px < strideX; px += 1) {
      for (let py = 0; py < height; py += 1) {
        if ((isKnown && !isKnown(px, py, pz)) || !isLeaf(px, py, pz)) continue;
        const idx = idxOf(px, py, pz);
        leafMask[idx] = 1;
        if (
          isCellExposed(strideX, height, strideZ, px, py, pz, isLeaf, isSolid, haloSafe, isKnown)
        ) {
          dist[idx] = 0;
          queue[dTail++] = idx;
        }
      }
    }
  }
  return dTail;
};

const propagateLeafDistances = (
  strideX: number,
  height: number,
  strideZ: number,
  leafMask: Uint8Array,
  dist: Int16Array,
  queue: Int32Array,
  initialTail: number,
): void => {
  const idxOf = (px: number, py: number, pz: number): number => (pz * strideX + px) * height + py;
  let dTail = initialTail;
  for (let dHead = 0; dHead < dTail; dHead += 1) {
    const cur = queue[dHead]!;
    const [px, py, pz] = decodeCell(cur, strideX, height);
    const nextDist = dist[cur]! + 1;
    for (const [dx, dy, dz] of VOXEL_GI_DIRS6) {
      const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
      if (nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ) continue;
      const nIdx = idxOf(nx, ny, nz);
      if (leafMask[nIdx] && dist[nIdx]! < 0) {
        dist[nIdx] = nextDist;
        queue[dTail++] = nIdx;
      }
    }
  }
};

/** Interior distance occlusion ignores clipped halo boundaries when haloSafe is set. */
export const computeCanopyVolumeField = (
  strideX: number,
  height: number,
  strideZ: number,
  isLeaf: (px: number, py: number, pz: number) => boolean,
  isSolid: (px: number, py: number, pz: number) => boolean,
  haloSafe = false,
  isKnown?: (px: number, py: number, pz: number) => boolean,
): CanopyVolumeField => {
  const total = strideX * height * strideZ;
  const interiorAo = new Float32Array(total).fill(1);
  const leafMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  const depth = new Int16Array(total).fill(-1);
  const dTail = seedDistanceQueue(
    strideX,
    height,
    strideZ,
    isLeaf,
    isSolid,
    leafMask,
    depth,
    queue,
    haloSafe,
    isKnown,
  );
  propagateLeafDistances(strideX, height, strideZ, leafMask, depth, queue, dTail);
  for (let idx = 0; idx < total; idx++) {
    if (!leafMask[idx]) continue;
    const bounded = depth[idx]! < 0 ? CANOPY_MAX_DEPTH : Math.min(depth[idx]!, CANOPY_MAX_DEPTH);
    depth[idx] = bounded;
    interiorAo[idx] = Math.max(CANOPY_MIN_INTERIOR_AO, 1 - bounded * CANOPY_DEPTH_AO_STEP);
  }
  return { strideX, height, strideZ, depth, interiorAo };
};
