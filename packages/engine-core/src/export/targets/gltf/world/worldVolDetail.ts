import { hangingEmissions } from '../../../../../../library/sdk/language/interior';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldBlockHash } from '../../../../math/blockHash';
import {
  addSubVoxelLocal,
  addSubVoxelWorld,
  getLayerLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import { columnGridIndex, ROAD_CELL_FLAG, type ChunkColumnScratch } from './worldColumns';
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

const isEmptyAt = (vol: ChunkVoxelVolume, cx: number, ly: number, cz: number): boolean =>
  ly >= 0 &&
  ly < vol.height &&
  getLayerLocal(vol, cx, ly, cz) < 0 &&
  !vol.subMap.has((cz * vol.n + cx) * vol.height + ly);

const stampUrbanCurbCell = (
  vol: ChunkVoxelVolume,
  cx: number,
  cz: number,
  tile: number,
  product: WorldProduct,
): void => {
  const hf = product.heightfield;
  const idx = columnGridIndex(hf, vol.originX + cx + 0.5, vol.originZ + cz + 0.5);
  const strip = hf.roadTiles?.[idx];
  const override =
    strip && strip.code === hf.roadSurface[idx] && vol.surface.index(strip.tile) === tile
      ? strip.verge
      : undefined;
  const verge = override ?? vol.surface.traits[tile]!.verge;
  if (verge === 'none' || isWetAt(vol, cx, cz)) return;
  const aboveLy = colTopAt(vol, cx, cz) - vol.minY;
  if (!isEmptyAt(vol, cx, aboveLy, cz)) return;

  const { height, cells } = product.curbProfile;
  const curbHeightM = cells[idx] ?? height;
  if (verge === 'curb' && !curbHeightM) return;
  addSubVoxelLocal(vol, {
    x: cx,
    y: verge === 'drain' ? aboveLy - 1 : aboveLy,
    z: cz,
    kind: verge,
    curbHeightM,
    layer: tile,
    facing: 0,
    half: 'bottom',
    connMask: 0,
  });
};

/** Stamps raised curb/sidewalk caps and recessed gutter storm-drain grates at LOD0. */
export const stampUrbanCurbProfile = (
  vol: ChunkVoxelVolume,
  scratch: ChunkColumnScratch,
  product: WorldProduct,
): void => {
  if (vol.stepM !== 1) return;
  for (let cz = 0; cz < vol.n; cz += 1) {
    for (let cx = 0; cx < vol.n; cx += 1) {
      stampUrbanCurbCell(vol, cx, cz, scratch.tiles[cz * vol.n + cx]!, product);
    }
  }
};
