import type { WorldProduct } from '../../../../compiler/world/contract';
import { resolveAnyTileLayer } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import {
  addSubVoxelWorld,
  getLayerLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import { FALLBACK_STRATA, STRATA_INDICES } from './worldRisers';

const DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const colTopAt = (vol: ChunkVoxelVolume, cx: number, cz: number): number =>
  vol.colTops[(cz + 1) * vol.stride + (cx + 1)]!;

const isWetAt = (vol: ChunkVoxelVolume, cx: number, cz: number): boolean =>
  vol.wetCol[(cz + 1) * vol.stride + (cx + 1)]! === 1;

const tryStampCliffOverhang = (
  vol: ChunkVoxelVolume,
  cx: number,
  cz: number,
  topY: number,
  rockLayer: number,
  seed: number,
): void => {
  const wx = vol.originX + cx;
  const wz = vol.originZ + cz;
  for (let di = 0; di < 4; di += 1) {
    const [dx, dz] = DIRS[di]!;
    const [nx, nz] = [cx + dx, cz + dz];
    const nbTop = colTopAt(vol, nx, nz);
    if (topY - nbTop < 3 || isWetAt(vol, nx, nz)) continue;
    if ((worldBlockHash(wx, topY, wz, seed ^ (di * 0x9e37)) & 7) !== 0) continue;
    const lipBase = Math.max(nbTop + 2, topY - 2);
    for (let wy = lipBase; wy <= topY; wy += 1) {
      const ly = wy - vol.minY;
      if (getLayerLocal(vol, nx, ly, nz) < 0) setVoxelLocal(vol, nx, ly, nz, rockLayer);
    }
    vol.overhangColliders.push({
      min: [vol.originX + nx, lipBase, vol.originZ + nz],
      max: [vol.originX + nx + 1, topY + 1, vol.originZ + nz + 1],
      kind: 'overhang',
    });
    return;
  }
};

const stampCaveSegment = (
  vol: ChunkVoxelVolume,
  seg: WorldProduct['caves'][number]['segments'][number],
  si: number,
  mossLayer: number,
  lanternLayer: number,
): void => {
  const spanM = vol.n * vol.stepM;
  const [sx, sz] = [Math.round(seg.center[0]), Math.round(seg.center[2])];
  if (
    sx < vol.originX ||
    sx >= vol.originX + spanM ||
    sz < vol.originZ ||
    sz >= vol.originZ + spanM
  ) {
    return;
  }
  const [ceilY, floorY] = [Math.round(seg.ceilingY), Math.floor(seg.floorY)];
  const aboveSolid = getLayerLocal(vol, sx - vol.originX, ceilY - vol.minY, sz - vol.originZ) >= 0;
  if (si % 3 === 1 && ceilY - floorY >= 5 && aboveSolid) {
    setVoxelLocal(vol, sx - vol.originX, ceilY - vol.minY - 1, sz - vol.originZ, mossLayer);
  }
  if (si % 5 === 2 && ceilY - floorY >= 5) {
    addSubVoxelWorld(vol, sx, ceilY - 1, sz, 'lantern', lanternLayer, 0, 'top');
  }
};

const stampSingleCave = (
  vol: ChunkVoxelVolume,
  cave: WorldProduct['caves'][number],
  mossLayer: number,
  lanternLayer: number,
): void => {
  for (let si = 0; si < cave.segments.length; si += 1) {
    stampCaveSegment(vol, cave.segments[si]!, si, mossLayer, lanternLayer);
  }
};

/** Stamps LOD0 cliff overhangs and cave dressing inside `vol`. */
export const stampVolumeTerrainDetails = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch: ChunkColumnScratch,
): void => {
  if (vol.stepM !== 1) return;
  for (let cz = 1; cz < vol.n - 1; cz += 1) {
    for (let cx = 1; cx < vol.n - 1; cx += 1) {
      const topY = colTopAt(vol, cx, cz);
      const strata = STRATA_INDICES[scratch.tiles[cz * vol.n + cx] ?? 1] ?? FALLBACK_STRATA;
      tryStampCliffOverhang(vol, cx, cz, topY, strata[1], scratch.seed);
    }
  }
  if (product.caves.length === 0) return;
  const [moss, lantern] = [
    resolveAnyTileLayer('arch_moss_brick'),
    resolveAnyTileLayer('arch_window_glow'),
  ];
  for (const cave of product.caves) stampSingleCave(vol, cave, moss, lantern);
};
