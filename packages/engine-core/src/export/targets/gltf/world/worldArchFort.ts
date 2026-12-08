import type { WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { resolveAnyTileLayer } from './worldAtlas';
import {
  clearVoxelWorld,
  setVoxelLocal,
  setVoxelWorld,
  type ChunkVoxelVolume,
} from './worldChunkVolume';

export type CardinalDeg = 0 | 90 | 180 | 270;

const toCardinalDeg = (deg: number): CardinalDeg => {
  const step = ((Math.round(deg / 90) % 4) + 4) % 4;
  return step === 1 ? 90 : step === 2 ? 180 : step === 3 ? 270 : 0;
};

const isFortPortalAir = (
  cx: number,
  cz: number,
  wx: number,
  wy: number,
  wz: number,
  y0: number,
  isGate: boolean,
  gateAlongZ: boolean,
): boolean =>
  isGate && wy <= y0 + 3 && (gateAlongZ ? Math.abs(wx - cx) <= 1 : Math.abs(wz - cz) <= 1);

const stampFortCell = (
  vol: ChunkVoxelVolume,
  cx: number,
  cz: number,
  wx: number,
  wy: number,
  wz: number,
  y0: number,
  y1: number,
  halfW: number,
  isGate: boolean,
  gateAlongZ: boolean,
  stoneLayer: number,
  darkLayer: number,
): void => {
  const edgeX = wx === cx - halfW || wx === cx + halfW;
  const edgeZ = wz === cz - halfW || wz === cz + halfW;
  const isInterior = wy > y0 && wy < y1 - 1 && !edgeX && !edgeZ;
  if (isInterior || isFortPortalAir(cx, cz, wx, wy, wz, y0, isGate, gateAlongZ)) {
    if (vol.stepM === 1 && vol.stepY === 1) clearVoxelWorld(vol, wx, wy, wz);
    return;
  }
  if (wy === y1 && (edgeX || edgeZ) && ((wx + wz) & 1) === 1) return;
  setVoxelWorld(vol, wx, wy, wz, edgeX && edgeZ ? darkLayer : stoneLayer);
};

/** Stamps a voxel fortification bastion tower or road-straddling gatehouse into `vol`. */
export const stampFortTowerOrGate = (
  vol: ChunkVoxelVolume,
  cx: number,
  cz: number,
  baseY: number,
  topY: number,
  halfW: number,
  isGate: boolean,
  facingDeg: number,
): void => {
  const spanM = vol.n * vol.stepM;
  const pad = vol.stepM + 1;
  if (
    cx + halfW < vol.originX - pad ||
    cx - halfW > vol.originX + spanM + pad ||
    cz + halfW < vol.originZ - pad ||
    cz - halfW > vol.originZ + spanM + pad
  ) {
    return;
  }
  const stoneLayer = resolveAnyTileLayer('arch_stone_brick');
  const darkLayer = resolveAnyTileLayer('arch_deepslate_brick');
  const y0 = Math.round(baseY);
  const y1 = Math.round(topY);
  const gateAlongZ = (toCardinalDeg(facingDeg) / 90) % 2 === 0;
  for (let wy = y0; wy <= y1; wy += 1) {
    for (let wz = cz - halfW; wz <= cz + halfW; wz += 1) {
      for (let wx = cx - halfW; wx <= cx + halfW; wx += 1) {
        stampFortCell(
          vol,
          cx,
          cz,
          wx,
          wy,
          wz,
          y0,
          y1,
          halfW,
          isGate,
          gateAlongZ,
          stoneLayer,
          darkLayer,
        );
      }
    }
  }
};

export const paintVolumeTopBox = (
  vol: ChunkVoxelVolume,
  bounds: WorldXzBounds,
  topY: number,
  layer: number,
): void => {
  const x0 = Math.max(0, Math.floor((bounds.minX - vol.originX) / vol.stepM));
  const x1 = Math.min(vol.n - 1, Math.floor((bounds.maxX - vol.originX) / vol.stepM));
  const z0 = Math.max(0, Math.floor((bounds.minZ - vol.originZ) / vol.stepM));
  const z1 = Math.min(vol.n - 1, Math.floor((bounds.maxZ - vol.originZ) / vol.stepM));
  const yHi = Math.min(vol.height - 1, Math.ceil((topY - vol.minY) / vol.stepY) - 1);
  if (x1 < x0 || z1 < z0 || yHi < 0) return;
  for (let czIdx = z0; czIdx <= z1; czIdx += 1) {
    for (let cxIdx = x0; cxIdx <= x1; cxIdx += 1) {
      const baseTop = Math.max(
        0,
        Math.floor((vol.colTops[(czIdx + 1) * vol.stride + (cxIdx + 1)]! - vol.minY) / vol.stepY) -
          1,
      );
      for (let ly = baseTop; ly <= yHi; ly += 1) setVoxelLocal(vol, cxIdx, ly, czIdx, layer);
    }
  }
};
