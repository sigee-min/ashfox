import type { WorldProduct } from '../../../../compiler/world/contract';
import { resolveAnyTileLayer } from './worldAtlas';
import {
  clearVoxelWorld,
  setVoxelLocal,
  setVoxelWorld,
  type ChunkVoxelVolume,
} from './worldChunkVolume';

export type CardinalDeg = 0 | 90 | 180 | 270;

export const toCardinalDeg = (deg: number): CardinalDeg => {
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

const paintVolumeTopBox = (
  vol: ChunkVoxelVolume,
  cx: number,
  cz: number,
  hw: number,
  hd: number,
  topY: number,
  layer: number,
): void => {
  const x0 = Math.max(0, Math.floor((cx - hw - vol.originX) / vol.stepM));
  const x1 = Math.min(vol.n - 1, Math.floor((cx + hw - vol.originX) / vol.stepM));
  const z0 = Math.max(0, Math.floor((cz - hd - vol.originZ) / vol.stepM));
  const z1 = Math.min(vol.n - 1, Math.floor((cz + hd - vol.originZ) / vol.stepM));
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

const rotatedHalfExtents = (
  fp: readonly [number, number],
  facingDeg: number,
): readonly [number, number] => {
  const rot90 = (toCardinalDeg(facingDeg) / 90) % 2 === 1;
  return [(rot90 ? fp[1] : fp[0]) * 0.5, (rot90 ? fp[0] : fp[1]) * 0.5];
};

const stampSettlementHorizonMass = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  s: WorldProduct['settlements'][number],
  stoneLayer: number,
): void => {
  for (const p of s.placements) {
    const h = product.structures?.[p.structure]?.size[1] ?? 10;
    const [hw, hd] = rotatedHalfExtents(p.footprint, p.facingDeg);
    paintVolumeTopBox(vol, p.position[0], p.position[2], hw, hd, p.position[1] + h, stoneLayer);
  }
  for (const t of s.village?.fortification?.towers ?? []) {
    paintVolumeTopBox(vol, t.pos[0], t.pos[1], t.radius, t.radius, t.topY, stoneLayer);
  }
  for (const g of s.village?.fortification?.gatehouses ?? []) {
    const half = g.portalWidth * 0.5;
    paintVolumeTopBox(vol, g.pos[0], g.pos[1], half, half, g.topY, stoneLayer);
  }
};

/** Horizon helper: stamps placed structure, bridge, and fortification skylines into coarse `vol`. */
export const stampHorizonVolumeSkylines = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  const stoneLayer = resolveAnyTileLayer('arch_stone_brick');
  for (const b of product.civilBlocks ?? []) {
    if (b.kind === 'bridge' || b.kind === 'gatehouse') {
      paintVolumeTopBox(
        vol,
        b.x + 0.5,
        b.z + 0.5,
        vol.stepM * 0.5,
        vol.stepM * 0.5,
        b.y + 1,
        resolveAnyTileLayer(b.tile),
      );
    }
  }
  for (const s of product.settlements) stampSettlementHorizonMass(vol, product, s, stoneLayer);
};
