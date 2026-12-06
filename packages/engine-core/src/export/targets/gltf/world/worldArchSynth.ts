import type { WorldCompiledSynthBuilding, WorldProduct } from '../../../../compiler/world/contract';
import { resolveAnyTileLayer } from './worldAtlas';
import {
  addSubVoxelWorld,
  clearVoxelWorld,
  getLayerWorld,
  setVoxelLocal,
  setVoxelWorld,
  type ChunkVoxelVolume,
} from './worldChunkVolume';

export type CardinalDeg = 0 | 90 | 180 | 270;

export const toCardinalDeg = (deg: number): CardinalDeg => {
  const step = ((Math.round(deg / 90) % 4) + 4) % 4;
  return step === 1 ? 90 : step === 2 ? 180 : step === 3 ? 270 : 0;
};

const synthRoofLayer = (b: WorldCompiledSynthBuilding): number => {
  if (b.districtRole === 'civic_plaza' || b.archetype === 'civic_keep') {
    return resolveAnyTileLayer('arch_roof_slate');
  }
  if (b.roofTint[0] > b.roofTint[2] + 0.1) return resolveAnyTileLayer('arch_roof_clay');
  return resolveAnyTileLayer(
    b.archetype === 'rural_homestead' ? 'arch_roof_thatch' : 'arch_roof_slate',
  );
};

const synthWallLayer = (b: WorldCompiledSynthBuilding): number => {
  if (b.archetype === 'civic_keep' || b.districtRole === 'civic_plaza') {
    return resolveAnyTileLayer('arch_stone_brick');
  }
  return resolveAnyTileLayer(b.wallTint[0] > 0.72 ? 'arch_plaster_warm' : 'arch_plaster_clean');
};

interface BuildingBox {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly midX: number;
  readonly midZ: number;
  readonly baseY: number;
  readonly eavesY: number;
  readonly facing: CardinalDeg;
  readonly wallLayer: number;
  readonly timberLayer: number;
  readonly cobbleLayer: number;
  readonly winLayer: number;
  readonly doorLayer: number;
}

const isBuildingFrontDoor = (box: BuildingBox, wx: number, wz: number): boolean => {
  if (box.facing === 0) return wz === box.minZ && wx === box.midX;
  if (box.facing === 180) return wz === box.maxZ && wx === box.midX;
  if (box.facing === 90) return wx === box.maxX && wz === box.midZ;
  return wx === box.minX && wz === box.midZ;
};

const isBuildingWindow = (box: BuildingBox, wx: number, wy: number, wz: number): boolean => {
  if (wy !== box.baseY + 2) return false;
  const onX = wx === box.minX || wx === box.maxX;
  const onZ = wz === box.minZ || wz === box.maxZ;
  if (onX === onZ) return false;
  return onZ ? Math.abs(wx - box.midX) === 2 : Math.abs(wz - box.midZ) === 2;
};

const stampWallShellMaterial = (
  vol: ChunkVoxelVolume,
  box: BuildingBox,
  wx: number,
  wy: number,
  wz: number,
  cornerOrPlate: boolean,
): void => {
  const layer =
    wy === box.baseY ? box.cobbleLayer : cornerOrPlate ? box.timberLayer : box.wallLayer;
  setVoxelWorld(vol, wx, wy, wz, layer);
};

const emitArchOrSub = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  kind: 'door' | 'pane' | 'slab' | 'stair',
  layer: number,
  facing: CardinalDeg,
  half: 'bottom' | 'top',
  promoteSub: boolean,
): void => {
  if (promoteSub) {
    setVoxelWorld(vol, wx, wy, wz, layer);
    return;
  }
  if ((vol.stepM === 1 && vol.stepY === 1) || getLayerWorld(vol, wx, wy, wz) < 44) {
    addSubVoxelWorld(vol, wx, wy, wz, kind, layer, facing, half);
  }
};

const stampWallCell = (
  vol: ChunkVoxelVolume,
  box: BuildingBox,
  wx: number,
  wy: number,
  wz: number,
  promoteSub: boolean,
): void => {
  const onX = wx === box.minX || wx === box.maxX;
  const onZ = wz === box.minZ || wz === box.maxZ;
  if (!onX && !onZ) {
    if (wy === box.baseY) setVoxelWorld(vol, wx, wy, wz, box.cobbleLayer);
    else if (vol.stepM === 1 && vol.stepY === 1) clearVoxelWorld(vol, wx, wy, wz);
    return;
  }
  if (isBuildingFrontDoor(box, wx, wz) && wy >= box.baseY + 1 && wy <= box.baseY + 2) {
    const half = wy === box.baseY + 2 ? 'top' : 'bottom';
    emitArchOrSub(vol, wx, wy, wz, 'door', box.doorLayer, box.facing, half, promoteSub);
    return;
  }
  if (isBuildingWindow(box, wx, wy, wz)) {
    emitArchOrSub(vol, wx, wy, wz, 'pane', box.winLayer, box.facing, 'bottom', promoteSub);
    return;
  }
  stampWallShellMaterial(vol, box, wx, wy, wz, (onX && onZ) || wy === box.eavesY);
};

const stampSynthBuildingWalls = (
  vol: ChunkVoxelVolume,
  box: BuildingBox,
  promoteSub: boolean,
): void => {
  for (let wy = box.baseY; wy <= box.eavesY; wy += 1) {
    for (let wz = box.minZ; wz <= box.maxZ; wz += 1) {
      for (let wx = box.minX; wx <= box.maxX; wx += 1) {
        stampWallCell(vol, box, wx, wy, wz, promoteSub);
      }
    }
  }
};

const roofSlopeFacing = (
  ridgeAlongX: boolean,
  wx: number,
  xLo: number,
  wz: number,
  zLo: number,
): CardinalDeg => (ridgeAlongX ? (wz === zLo ? 180 : 0) : wx === xLo ? 90 : 270);

const stampRoofCell = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  xLo: number,
  xHi: number,
  zLo: number,
  zHi: number,
  ridgeAlongX: boolean,
  isTop: boolean,
  roofLayer: number,
  promoteSub: boolean,
): void => {
  const isRidgeLine = ridgeAlongX ? wz === zLo : wx === xLo;
  if (isTop && isRidgeLine) {
    emitArchOrSub(vol, wx, wy, wz, 'slab', roofLayer, 0, 'bottom', promoteSub);
    return;
  }
  if (wx === xLo || wx === xHi || wz === zLo || wz === zHi) {
    const slope = roofSlopeFacing(ridgeAlongX, wx, xLo, wz, zLo);
    emitArchOrSub(vol, wx, wy, wz, 'stair', roofLayer, slope, 'bottom', promoteSub);
    return;
  }
  setVoxelWorld(vol, wx, wy, wz, roofLayer);
};

const stampRoofTier = (
  vol: ChunkVoxelVolume,
  xLo: number,
  xHi: number,
  zLo: number,
  zHi: number,
  wy: number,
  ridgeAlongX: boolean,
  isTop: boolean,
  roofLayer: number,
  promoteSub: boolean,
): void => {
  for (let wz = zLo; wz <= zHi; wz += 1) {
    for (let wx = xLo; wx <= xHi; wx += 1) {
      stampRoofCell(vol, wx, wy, wz, xLo, xHi, zLo, zHi, ridgeAlongX, isTop, roofLayer, promoteSub);
    }
  }
};

const stampSynthBuildingRoof = (
  vol: ChunkVoxelVolume,
  b: WorldCompiledSynthBuilding,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  eavesY: number,
  promoteSub: boolean,
): void => {
  const roofLayer = synthRoofLayer(b);
  const ridgeAlongX = maxX - minX >= maxZ - minZ;
  const halfSpan = Math.floor((ridgeAlongX ? maxZ - minZ + 1 : maxX - minX + 1) * 0.5);
  const steps = Math.max(1, Math.min(halfSpan, Math.ceil(b.heightM * 0.4)));
  for (let s = 0; s <= steps; s += 1) {
    const xLo = ridgeAlongX ? minX - 1 : minX - 1 + s;
    const xHi = ridgeAlongX ? maxX + 1 : maxX + 1 - s;
    const zLo = ridgeAlongX ? minZ - 1 + s : minZ - 1;
    const zHi = ridgeAlongX ? maxZ + 1 - s : maxZ + 1;
    stampRoofTier(
      vol,
      xLo,
      xHi,
      zLo,
      zHi,
      eavesY + 1 + s,
      ridgeAlongX,
      s === steps,
      roofLayer,
      promoteSub,
    );
  }
  if (!b.hasChimney) return;
  const brick = resolveAnyTileLayer('arch_chimney_brick');
  for (let wy = eavesY + 1; wy <= eavesY + steps + 2; wy += 1)
    setVoxelWorld(vol, maxX - 1, wy, minZ + 1, brick);
};

export const stampSynthBuilding = (
  vol: ChunkVoxelVolume,
  b: WorldCompiledSynthBuilding,
  promoteSub = false,
): void => {
  const rot90 = (toCardinalDeg(b.facingDeg) / 90) % 2 === 1;
  const rw = Math.max(4, Math.round(rot90 ? b.footprint[1] : b.footprint[0]));
  const rd = Math.max(4, Math.round(rot90 ? b.footprint[0] : b.footprint[1]));
  const minX = Math.floor(b.position[0] - rw * 0.5);
  const maxX = minX + rw - 1;
  const minZ = Math.floor(b.position[2] - rd * 0.5);
  const maxZ = minZ + rd - 1;
  const spanM = vol.n * vol.stepM;
  const pad = vol.stepM + 2;
  if (
    maxX < vol.originX - pad ||
    minX > vol.originX + spanM + pad ||
    maxZ < vol.originZ - pad ||
    minZ > vol.originZ + spanM + pad
  ) {
    return;
  }
  const baseY = Math.round(b.baseY);
  const eavesY = baseY + Math.max(3, Math.round(b.floors * 3));
  stampSynthBuildingWalls(
    vol,
    {
      minX,
      maxX,
      minZ,
      maxZ,
      midX: Math.floor((minX + maxX) * 0.5),
      midZ: Math.floor((minZ + maxZ) * 0.5),
      baseY,
      eavesY,
      facing: toCardinalDeg(b.facingDeg),
      wallLayer: synthWallLayer(b),
      timberLayer: resolveAnyTileLayer('arch_timber_frame'),
      cobbleLayer: resolveAnyTileLayer('arch_cobblestone'),
      winLayer: resolveAnyTileLayer('arch_window_glow'),
      doorLayer: resolveAnyTileLayer('arch_door_oak'),
    },
    promoteSub,
  );
  stampSynthBuildingRoof(vol, b, minX, maxX, minZ, maxZ, eavesY, promoteSub);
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
  for (const sb of s.village?.synthBuildings ?? []) {
    const [hw, hd] = rotatedHalfExtents(sb.footprint, sb.facingDeg);
    paintVolumeTopBox(
      vol,
      sb.position[0],
      sb.position[2],
      hw,
      hd,
      sb.baseY + sb.heightM,
      synthRoofLayer(sb),
    );
  }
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

/** Horizon helper: stamps architectural/bridge skyline mass directly into coarse `vol`. */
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
