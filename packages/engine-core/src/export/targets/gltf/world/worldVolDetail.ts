import { hangingEmissions } from '../../../../../../library/sdk/language/interior';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldBlockHash } from '../../../../math/blockHash';
import {
  addSubVoxelWorld,
  getLayerLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import { ROAD_CELL_FLAG, type ChunkColumnScratch } from './worldColumns';
import { columnStrata } from './worldRisers';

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

type CaveSegment = WorldProduct['caves'][number]['segments'][number];

/** True when cave segment `si` hangs a lantern under its ceiling at its rounded centre. */
export const caveSegmentHasLantern = (seg: CaveSegment, si: number): boolean =>
  si % 5 === 2 && Math.round(seg.ceilingY) - Math.floor(seg.floorY) >= 5;

const stampCaveSegment = (
  vol: ChunkVoxelVolume,
  seg: CaveSegment,
  si: number,
  lining: number,
  lanternLayer: number,
  lightBoxes: WorldProduct['caves'][number]['section']['light_boxes'],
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
    setVoxelLocal(vol, sx - vol.originX, ceilY - vol.minY - 1, sz - vol.originZ, lining);
  }
  if (caveSegmentHasLantern(seg, si)) {
    addSubVoxelWorld(
      vol,
      sx,
      ceilY - 1,
      sz,
      hangingEmissions.lantern,
      lanternLayer,
      0,
      'top',
      0,
      lightBoxes,
    );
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
      const cellIdx = cz * vol.n + cx;
      if ((scratch.flags[cellIdx]! & ROAD_CELL_FLAG) !== 0) continue;
      const topY = colTopAt(vol, cx, cz);
      const [, deep] = columnStrata(vol.surface, scratch.tiles[cellIdx]!, scratch.biomes[cellIdx]);
      tryStampCliffOverhang(vol, cx, cz, topY, deep, scratch.seed);
    }
  }
  for (const { segments, section } of product.caves) {
    const lining = vol.surface.index(section.lining);
    const lamp = vol.surface.index(section.light_surface);
    segments.forEach((seg, si) =>
      stampCaveSegment(vol, seg, si, lining, lamp, section.light_boxes),
    );
  }
};

/** Replaced by clipped 1/16m street-border geometry in `worldStreetEdge.ts`. */
export const stampUrbanCurbProfile = (
  _vol: ChunkVoxelVolume,
  _scratch: ChunkColumnScratch,
  _product: WorldProduct,
): void => {};
