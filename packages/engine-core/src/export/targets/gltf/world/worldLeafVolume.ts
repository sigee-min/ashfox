/**
 * Chunk-aligned Z^3 cutout leaf-block volume. Leaves soft-stamp strictly into air: any solid
 * voxel or core sub-voxel already in the cell wins, so trunks, branches, walls and lamps stay
 * visible through and are never clipped by 16x16 leaf pores.
 */
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { LEAF_SPECIES_IDS, type LeafBlockSpecies } from './worldLeafTex';

export interface ChunkLeafVolume {
  readonly originX: number;
  readonly originZ: number;
  readonly n: number;
  readonly stride: number;
  readonly stepM: number;
  readonly stepY: number;
  readonly minY: number;
  readonly height: number;
  /** `0` = empty, `v >= 1` = `LEAF_SPECIES_IDS[v - 1]`. */
  readonly cells: Uint8Array;
  /** Tree ground Y per leaf voxel (for height-attenuated canopy sway). */
  readonly baseY: Int16Array;
  count: number;
}

const LEAF_CODE: Readonly<Record<LeafBlockSpecies, number>> = Object.fromEntries(
  LEAF_SPECIES_IDS.map((sp, i) => [sp, i + 1]),
) as Readonly<Record<LeafBlockSpecies, number>>;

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
    cells: new Uint8Array(total),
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

/** Soft-stamps one leaf voxel of `species` at world `(wx, wy, wz)` into air only. */
export const setLeafWorld = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  wx: number,
  wy: number,
  wz: number,
  species: LeafBlockSpecies,
  groundY: number,
): void => {
  const cx = Math.floor((wx - lv.originX) / lv.stepM);
  const cz = Math.floor((wz - lv.originZ) / lv.stepM);
  const ly = Math.floor((wy - lv.minY) / lv.stepY);
  const [px, pz] = [cx + 1, cz + 1];
  if (px < 0 || px >= lv.stride || pz < 0 || pz >= lv.stride || ly < 0 || ly >= lv.height) return;
  if (isCellOccupiedLocal(vol, cx, ly, cz)) return;
  const idx = leafVoxelIndex(lv, px, ly, pz);
  if (lv.cells[idx] === 0) lv.count += 1;
  lv.cells[idx] = LEAF_CODE[species];
  lv.baseY[idx] = groundY;
};
