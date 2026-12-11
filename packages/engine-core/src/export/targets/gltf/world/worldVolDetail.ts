import type { WorldProduct } from '../../../../compiler/world/contract';
import { resolveAnyTileLayer } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import {
  addSubVoxelLocal,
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

type CaveSegment = WorldProduct['caves'][number]['segments'][number];

/** True when cave segment `si` hangs a lantern under its ceiling at its rounded centre. */
export const caveSegmentHasLantern = (seg: CaveSegment, si: number): boolean =>
  si % 5 === 2 && Math.round(seg.ceilingY) - Math.floor(seg.floorY) >= 5;

const stampCaveSegment = (
  vol: ChunkVoxelVolume,
  seg: CaveSegment,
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
  if (caveSegmentHasLantern(seg, si)) {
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

const CURB_LAYER = resolveAnyTileLayer('curb_stone');
const SIDEWALK_LAYER = resolveAnyTileLayer('sidewalk_paver');
const DRAIN_LAYER = resolveAnyTileLayer('storm_drain_grate');

const isEmptyAt = (vol: ChunkVoxelVolume, cx: number, ly: number, cz: number): boolean =>
  ly >= 0 &&
  ly < vol.height &&
  getLayerLocal(vol, cx, ly, cz) < 0 &&
  !vol.subMap.has((cz * vol.n + cx) * vol.height + ly);

const URBAN_CURB_TILES = new Set([CURB_LAYER, SIDEWALK_LAYER, DRAIN_LAYER]);

const stampUrbanCurbCell = (vol: ChunkVoxelVolume, cx: number, cz: number, tile: number): void => {
  if (!URBAN_CURB_TILES.has(tile) || isWetAt(vol, cx, cz)) return;
  const aboveLy = colTopAt(vol, cx, cz) - vol.minY;
  if (!isEmptyAt(vol, cx, aboveLy, cz)) return;
  const isDrain = tile === DRAIN_LAYER;
  addSubVoxelLocal(vol, {
    x: cx,
    y: isDrain ? aboveLy - 1 : aboveLy,
    z: cz,
    kind: isDrain ? 'drain' : 'curb',
    layer: tile,
    facing: 0,
    half: 'bottom',
    connMask: 0,
  });
};

/** Stamps 0.18 m raised urban curb/sidewalk caps and recessed gutter storm-drain grates at LOD0. */
export const stampUrbanCurbProfile = (vol: ChunkVoxelVolume, scratch: ChunkColumnScratch): void => {
  if (vol.stepM !== 1) return;
  for (let cz = 0; cz < vol.n; cz += 1) {
    for (let cx = 0; cx < vol.n; cx += 1) {
      stampUrbanCurbCell(vol, cx, cz, scratch.tiles[cz * vol.n + cx]!);
    }
  }
};
