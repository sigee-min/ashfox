import { WORLD_BIOME_IDS, type WorldProduct } from '../../../../compiler/world/contract';
import { clamp01 } from '../../../../math/scalar';
import { sampleAtlasTexel, type TerrainAtlasTile } from './worldAtlas';
import { shadeWaterRgb } from './worldQaLight';
import { sampleRoadRibbonAt } from './worldRoad';
import { BIOME_TILES, resolveRoadRibbonTile } from './worldSurfaceTable';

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
    for (const p of s.placements) {
      const dx = Math.abs(wx - p.position[0]);
      const dz = Math.abs(wz - p.position[2]);
      const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
      if (dx > hw || dz > hd) continue;
      const gable = Math.max(0, 1 - dx / Math.max(1, hw)) * 2.5;
      const stoneBase = dx >= hw - 0.8 || dz >= hd - 0.8;
      return {
        h: Math.max(h, p.padElevation + 2.8 + gable),
        col: gable > 0.6 ? [164, 78, 56] : stoneBase ? [146, 142, 134] : [198, 176, 142],
      };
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
    const arch = Math.cos((along / (b.span * 0.5)) * Math.PI * 0.5) * 1.4;
    const rail = across >= b.width * 0.5 - 0.55 ? 0.9 : 0;
    return { h: Math.max(baseH, b.position[1] + 0.8 + arch + rail), col: [154, 148, 144] };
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

const sampleQaRoadRibbon = (
  product: WorldProduct,
  wx: number,
  wz: number,
  baseH: number,
): FeatureSample | null => {
  const roadHit = sampleRoadRibbonAt(product, wx, wz);
  if (!roadHit) return null;
  const tile = resolveRoadRibbonTile(roadHit.isTrail ? 'trail' : 'road', roadHit.isCurb);
  const tex = sampleAtlasTexel(tile, wx * 0.24, wz * 0.24).rgb;
  const gain = roadHit.isCurb ? 1.05 : 1.15;
  return {
    h: Math.max(baseH, roadHit.y),
    col: [
      tex[0] * roadHit.rgb[0] * gain,
      tex[1] * roadHit.rgb[1] * gain,
      tex[2] * roadHit.rgb[2] * gain,
    ],
    tile,
  };
};

const sampleCottageOrBridge = (
  product: WorldProduct,
  wx: number,
  wz: number,
  baseH: number,
  isWater: boolean,
): FeatureSample => {
  const house = samplePlacementCottage(product, wx, wz, baseH);
  if (house.col) return house;
  const structure = sampleQaBridgeOrPoi(product, wx, wz, baseH);
  if (structure) return structure;
  if (!isWater) {
    const road = sampleQaRoadRibbon(product, wx, wz, baseH);
    if (road) return road;
  }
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
    topRgb: shadeWaterRgb(product.source.atmosphere.preset, seaLevel, seaLevel - 10, sunDot),
    riserRgb: null,
    sunDot,
    skylight: 1,
  };
};

const resolveRoadColumnTile = (
  rMask: number,
  roadSurf: number,
  wetBank: boolean,
  biomeTile: TerrainAtlasTile,
): TerrainAtlasTile => {
  if (rMask >= 0.9) return 'cobble_road';
  if (rMask >= 0.38) return roadSurf === 1 ? 'beach_sand' : 'riverbed_pebble';
  return wetBank ? 'riverbed_pebble' : biomeTile;
};

const resolveLipTile = (topTile: TerrainAtlasTile, wetBank: boolean): TerrainAtlasTile | null => {
  if (wetBank) return 'riverbed_pebble';
  if (topTile === 'snow_top') return 'snow_lip';
  return topTile === 'grass_top' || topTile === 'moss' ? 'grass_lip' : null;
};

const resolveRaySurface = (
  product: WorldProduct,
  idx: number,
  wx: number,
  wz: number,
  rawH: number,
  waterH: number,
  isWater: boolean,
  sunDot: number,
  explicitCol: readonly [number, number, number] | null,
  tileOverride?: TerrainAtlasTile,
): {
  readonly topTile: TerrainAtlasTile;
  readonly lipTile: TerrainAtlasTile | null;
  readonly topRgb: readonly [number, number, number];
  readonly isVolcanic: boolean;
} => {
  const hf = product.heightfield;
  const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? 'temperate_grass';
  const wetBank = !isWater && hf.riverMask[idx]! > 0.14;
  const topTile =
    tileOverride ??
    resolveRoadColumnTile(hf.roadMask[idx]!, hf.roadSurface[idx]!, wetBank, BIOME_TILES[biome]);
  const lipTile = resolveLipTile(topTile, wetBank);
  const isVolcanic = biome === 'volcanic_basalt';
  if (explicitCol) return { topTile, lipTile, topRgb: explicitCol, isVolcanic };
  if (isWater) {
    const topRgb = shadeWaterRgb(
      product.source.atmosphere.preset,
      waterH,
      rawH,
      sunDot,
      hf.riverMask[idx]!,
    );
    return { topTile, lipTile, topRgb, isVolcanic };
  }
  if (hf.cavePortalMask[idx] === 1) return { topTile, lipTile, topRgb: [24, 24, 30], isVolcanic };
  const texRgb = sampleAtlasTexel(topTile, wx * 0.14, wz * 0.14).rgb;
  if (!wetBank) return { topTile, lipTile, topRgb: texRgb, isVolcanic };
  const wet = clamp01(hf.riverMask[idx]! * 0.9) * 0.38;
  const topRgb: readonly [number, number, number] = [
    texRgb[0] * (1 - wet) + 56 * wet,
    texRgb[1] * (1 - wet) + 64 * wet,
    texRgb[2] * (1 - wet) + 68 * wet,
  ];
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
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  const [rawH, waterH] = [hf.heights[idx]!, hf.waterLevel[idx]!];
  const isWater = waterH > -1e5 && waterH >= rawH + 0.05;
  const feat = sampleCottageOrBridge(product, wx, wz, isWater ? waterH : rawH, isWater);
  const relY = feat.h - cam.camY;
  const projFwd = dist * fwdHoriz + relY * cam.fwd[1];
  if (projFwd <= 1) return null;
  const projUp = (-dist * fwdHoriz * cam.fwd[1] + relY * fwdHoriz) / (projFwd * 0.85);
  const sy = Math.max(0, Math.min(height - 1, Math.round((0.5 - projUp * 0.5) * height)));
  const sunDot = sampleCellSunDot(hf.normals, idx, cam.sunDir);
  const surf = resolveRaySurface(
    product,
    idx,
    wx,
    wz,
    rawH,
    waterH,
    isWater,
    sunDot,
    feat.col,
    feat.tile,
  );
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
