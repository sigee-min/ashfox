import { WORLD_BIOME_IDS, type WorldProduct } from '../../../../compiler/world/contract';
import { bridgeDeckHeightAt } from '../../../../compiler/world/bridgeDeck';
import { placementLocalOffset } from '../../../../compiler/world/footprint';
import { clamp01 } from '@ashfox/internal-contracts';
import { sampleAtlasTexel, type TerrainAtlasTile } from './worldAtlas';
import { columnTopHeight, sampleVoxelColumnWater } from './worldColumns';
import { shadeWaterRgb } from './worldQaLight';
import {
  BIOME_TILE_IDX,
  classifyWaterBand,
  DEFAULT_BIOME_IDX,
  resolveTerrainOrRoadCell,
} from './worldSurfaceTable';

export interface PerspectiveCam {
  readonly camX: number;
  readonly camY: number;
  readonly camZ: number;
  readonly fwd: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly sunDir: readonly [number, number, number];
  readonly fogRgb: readonly [number, number, number];
  readonly fogDen: number;
  readonly distStart: number;
  readonly maxDist: number;
}

export interface PerspectiveHit {
  readonly rawH: number;
  readonly sy: number;
  readonly stepDrop: number;
  readonly isWater: boolean;
  readonly isVolcanic: boolean;
  readonly wx: number;
  readonly wz: number;
  readonly topTile: TerrainAtlasTile;
  readonly lipTile: TerrainAtlasTile | null;
  readonly topRgb: readonly [number, number, number];
  readonly riserRgb: readonly [number, number, number] | null;
  readonly sunDot: number;
  readonly skylight: number;
}

interface FeatureSample {
  readonly h: number;
  readonly col: readonly [number, number, number] | null;
  readonly tile?: TerrainAtlasTile;
}

const sampleOnePlacement = (
  hasVillage: boolean,
  p: WorldProduct['settlements'][number]['placements'][number],
  wx: number,
  wz: number,
  h: number,
): FeatureSample | null => {
  const [lx, lz] = placementLocalOffset(p, wx, wz);
  const [dx, dz] = [Math.abs(lx), Math.abs(lz)];
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  if (dx <= hw && dz <= hd) {
    const gable = Math.max(0, 1 - dx / Math.max(1, hw)) * 2.5;
    const stoneBase = dx >= hw - 0.8 || dz >= hd - 0.8;
    const doorFace = hasVillage && lz >= hd - 0.85 && dx <= 0.9;
    const col: readonly [number, number, number] = doorFace
      ? [116, 78, 44]
      : gable > 0.6
        ? [164, 78, 56]
        : stoneBase
          ? [136, 132, 124]
          : [198, 176, 142];
    return { h: Math.max(h, p.padElevation + 2.8 + gable), col };
  }
  if (hasVillage && dx <= hw + 0.35 && dz <= hd + 0.35) {
    return { h: Math.max(h, p.padElevation + 0.14), col: [118, 114, 108] };
  }
  return null;
};

const samplePlacementCottage = (
  product: WorldProduct,
  wx: number,
  wz: number,
  h: number,
): {
  readonly h: number;
  readonly col: readonly [number, number, number] | null;
} => {
  for (const s of product.settlements) {
    const hasVillage = s.village !== undefined;
    for (const p of s.placements) {
      const hit = sampleOnePlacement(hasVillage, p, wx, wz, h);
      if (hit) return hit;
    }
  }
  return { h, col: null };
};

const sampleQaBridgeOrPoi = (
  product: WorldProduct,
  wx: number,
  wz: number,
  baseH: number,
): FeatureSample | null => {
  for (const b of product.bridges) {
    const [dx, dz] = [wx - b.position[0], wz - b.position[2]];
    const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
    const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
    if (along > b.span * 0.5 || across > b.width * 0.5) continue;
    const rail = across >= b.width * 0.5 - 0.55 ? 0.9 : 0;
    return { h: Math.max(baseH, bridgeDeckHeightAt(b, wx, wz) + rail), col: [154, 148, 144] };
  }
  for (const poi of product.pois) {
    const dist = Math.hypot(wx - poi.position[0], wz - poi.position[2]);
    const rad = Math.max(1.8, 1.4 * poi.scale);
    if (dist > rad) continue;
    return {
      h: Math.max(baseH, poi.position[1] + 4.5 * poi.scale),
      col: dist <= rad * 0.45 ? [242, 208, 110] : [188, 166, 128],
    };
  }
  return null;
};

const sampleCottageOrBridge = (
  product: WorldProduct,
  wx: number,
  wz: number,
  baseH: number,
): FeatureSample => {
  const house = samplePlacementCottage(product, wx, wz, baseH);
  if (house.col) return house;
  const structure = sampleQaBridgeOrPoi(product, wx, wz, baseH);
  if (structure) return structure;
  return { h: baseH, col: null };
};

const sampleHorizonOcean = (
  product: WorldProduct,
  seaLevel: number,
  cam: PerspectiveCam,
  wx: number,
  wz: number,
  dist: number,
  fwdHoriz: number,
  height: number,
): PerspectiveHit | null => {
  const relY = seaLevel - cam.camY;
  const projFwd = dist * fwdHoriz + relY * cam.fwd[1];
  if (projFwd <= 1) return null;
  const projUp = (-dist * fwdHoriz * cam.fwd[1] + relY * fwdHoriz) / (projFwd * 0.85);
  const sy = Math.max(0, Math.min(height - 1, Math.round((0.5 - projUp * 0.5) * height)));
  const sunDot = clamp01(cam.sunDir[1]);
  return {
    rawH: seaLevel,
    sy,
    stepDrop: 0,
    isWater: true,
    isVolcanic: false,
    wx,
    wz,
    topTile: 'riverbed_pebble',
    lipTile: null,
    topRgb: shadeWaterRgb(product.source.atmosphere.preset, classifyWaterBand(10, false), sunDot),
    riserRgb: null,
    sunDot,
    skylight: 1,
  };
};

const resolveLipTile = (topTile: TerrainAtlasTile, wetBank: boolean): TerrainAtlasTile | null => {
  if (wetBank) return 'riverbed_pebble';
  if (topTile === 'snow_top') return 'snow_lip';
  return topTile === 'grass_top' || topTile === 'moss' ? 'grass_lip' : null;
};

const shadeTerrainCellRgb = (
  topTile: TerrainAtlasTile,
  wx: number,
  wz: number,
  wetBank: boolean,
  riverMaskVal: number,
): readonly [number, number, number] => {
  const texRgb = sampleAtlasTexel(topTile, wx * 0.14, wz * 0.14).rgb;
  if (!wetBank) return texRgb;
  const wet = clamp01(riverMaskVal * 0.9) * 0.38;
  return [
    texRgb[0] * (1 - wet) + 56 * wet,
    texRgb[1] * (1 - wet) + 64 * wet,
    texRgb[2] * (1 - wet) + 68 * wet,
  ];
};

const resolveRaySurface = (
  product: WorldProduct,
  idx: number,
  wx: number,
  wz: number,
  waterBand: number,
  sunDot: number,
  explicitCol: readonly [number, number, number] | null,
): {
  readonly topTile: TerrainAtlasTile;
  readonly lipTile: TerrainAtlasTile | null;
  readonly topRgb: readonly [number, number, number];
  readonly isVolcanic: boolean;
} => {
  const hf = product.heightfield;
  const isWater = waterBand >= 0;
  const rawBiome = hf.biomes[idx]!;
  const biomeIdx = rawBiome < BIOME_TILE_IDX.length ? rawBiome : DEFAULT_BIOME_IDX;
  const biome = WORLD_BIOME_IDS[biomeIdx] ?? 'temperate_grass';
  const cell = resolveTerrainOrRoadCell(biomeIdx, hf.roadMask[idx]!, hf.roadSurface[idx]!, {
    wx,
    wz,
    // The mesh hashes the block column through its centre: match it so roads draw the same tile.
    y: columnTopHeight(hf, idx, Math.floor(wx) + 0.5, Math.floor(wz) + 0.5) - 1,
    seed: product.source.terrain.seed,
  });
  const wetBank = !isWater && !cell.isRoad && hf.riverMask[idx]! > 0.14;
  const topTile: TerrainAtlasTile = wetBank ? 'riverbed_pebble' : cell.tile;
  const lipTile = resolveLipTile(topTile, wetBank);
  const isVolcanic = biome === 'volcanic_basalt';
  if (explicitCol) return { topTile, lipTile, topRgb: explicitCol, isVolcanic };
  if (isWater) {
    const topRgb = shadeWaterRgb(product.source.atmosphere.preset, waterBand, sunDot);
    return { topTile, lipTile, topRgb, isVolcanic };
  }
  if (hf.cavePortalMask[idx] === 1) return { topTile, lipTile, topRgb: [24, 24, 30], isVolcanic };
  const topRgb = shadeTerrainCellRgb(topTile, wx, wz, wetBank, hf.riverMask[idx]!);
  return { topTile, lipTile, topRgb, isVolcanic };
};

const sampleCellSunDot = (
  normals: Float32Array,
  idx: number,
  sunDir: readonly [number, number, number],
): number => {
  const nOff = idx * 3;
  return clamp01(
    normals[nOff]! * sunDir[0] + normals[nOff + 1]! * sunDir[1] + normals[nOff + 2]! * sunDir[2],
  );
};

/** Samples terrain, water, bridges, settlements, and road ribbons along one perspective column ray. */
export const sampleTerrainRay = (
  product: WorldProduct,
  cam: PerspectiveCam,
  wx: number,
  wz: number,
  dist: number,
  fwdHoriz: number,
  height: number,
  prevColH: number,
): PerspectiveHit | null => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  if (wx < -half || wx > half || wz < -half || wz > half) {
    return product.source.terrain.edge === 'landlocked'
      ? null
      : sampleHorizonOcean(product, hf.seaLevel, cam, wx, wz, dist, fwdHoriz, height);
  }
  const column = sampleVoxelColumnWater(product, wx, wz);
  const idx = column.idx;
  const rawH = hf.heights[idx]!;
  const waterH = column.waterLevel;
  const waterBand = column.band;
  const isWater = waterBand >= 0;
  const feat = sampleCottageOrBridge(product, wx, wz, isWater ? waterH : rawH);
  const relY = feat.h - cam.camY;
  const projFwd = dist * fwdHoriz + relY * cam.fwd[1];
  if (projFwd <= 1) return null;
  const projUp = (-dist * fwdHoriz * cam.fwd[1] + relY * fwdHoriz) / (projFwd * 0.85);
  const sy = Math.max(0, Math.min(height - 1, Math.round((0.5 - projUp * 0.5) * height)));
  const sunDot = sampleCellSunDot(hf.normals, idx, cam.sunDir);
  const surf = resolveRaySurface(product, idx, wx, wz, waterBand, sunDot, feat.col);
  return {
    rawH,
    sy,
    stepDrop: feat.h - prevColH,
    isWater,
    isVolcanic: surf.isVolcanic,
    wx,
    wz,
    topTile: surf.topTile,
    lipTile: surf.lipTile,
    topRgb: surf.topRgb,
    riserRgb: feat.col,
    sunDot,
    skylight: hf.skylight[idx]!,
  };
};
