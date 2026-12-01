import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldProduct,
} from '../../../../compiler/world/contract';
import { clamp01 } from '../../../../compiler/world/noise';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { sampleAtlasTexel, type TerrainAtlasTile } from './worldAtlas';

const BIOME_TILES: Readonly<Record<WorldBiomeId, TerrainAtlasTile>> = {
  ocean_floor: 'riverbed_pebble',
  beach_sand: 'beach_sand',
  temperate_grass: 'grass_top',
  temperate_forest: 'moss',
  alpine_rock: 'alpine_rock',
  snow_peak: 'snow_top',
  tundra: 'tundra_lichen',
  desert_sand: 'terracotta',
  savanna: 'tundra_lichen',
  tropical_rainforest: 'grass_top',
  volcanic_basalt: 'volcanic_ash',
  riverbed: 'riverbed_pebble',
};

interface PerspectiveCam {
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

export interface WorldCameraOptions {
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom?: number;
  readonly transparent?: boolean;
}

interface PerspectiveHit {
  readonly rawH: number;
  readonly sy: number;
  readonly stepDrop: number;
  readonly isWater: boolean;
  readonly wx: number;
  readonly wz: number;
  readonly topTile: TerrainAtlasTile;
  readonly lipTile: TerrainAtlasTile | null;
  readonly topRgb: readonly [number, number, number];
  readonly riserRgb: readonly [number, number, number];
  readonly topShade: number;
}

const parseHexChannel = (part: string, fallback: number): number => {
  const val = parseInt(part, 16);
  return Number.isNaN(val) ? fallback : val;
};

const parseHexRgb = (hex: string): readonly [number, number, number] => {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  return [
    parseHexChannel(clean.slice(0, 2), 180),
    parseHexChannel(clean.slice(2, 4), 195),
    parseHexChannel(clean.slice(4, 6), 210),
  ];
};

const putPx = (
  rgba: Uint8Array,
  w: number,
  h: number,
  px: number,
  py: number,
  rgb: readonly [number, number, number],
): void => {
  if (px < 0 || py < 0 || px >= w || py >= h) return;
  const i = (py * w + px) * 4;
  rgba[i] = Math.max(0, Math.min(255, Math.round(rgb[0])));
  rgba[i + 1] = Math.max(0, Math.min(255, Math.round(rgb[1])));
  rgba[i + 2] = Math.max(0, Math.min(255, Math.round(rgb[2])));
  rgba[i + 3] = 255;
};

const buildCustomCamera = (
  product: WorldProduct,
  camPos: readonly [number, number, number],
  lookAt: readonly [number, number, number],
  zoom = 1,
): PerspectiveCam => {
  const [fx, fy, fz] = [lookAt[0] - camPos[0], lookAt[1] - camPos[1], lookAt[2] - camPos[2]];
  const fLen = Math.hypot(fx, fy, fz) || 1;
  const fwd = [fx / fLen, fy / fLen, fz / fLen] as const;
  const rLen = Math.hypot(-fwd[2], fwd[0]) || 1;
  const atmo = product.source.atmosphere;
  const elevRad = (Math.max(1, Math.min(89, atmo.sunElevationDeg)) * Math.PI) / 180;
  const azimRad = (atmo.sunAzimuthDeg * Math.PI) / 180;
  const cosEl = Math.cos(elevRad);
  const camRadius = Math.hypot(camPos[0], camPos[2]);
  const span = product.heightfield.size;
  return {
    camX: camPos[0],
    camY: camPos[1],
    camZ: camPos[2],
    fwd,
    right: [-fwd[2] / rLen, 0, fwd[0] / rLen],
    sunDir: [Math.sin(azimRad) * cosEl, Math.sin(elevRad), Math.cos(azimRad) * cosEl],
    fogRgb: parseHexRgb(atmo.fogColor),
    fogDen: Math.max(0, atmo.fogDensity * 1.65) * Math.min(1, zoom),
    distStart: Math.max(4, camRadius - span * 1.5),
    maxDist: Math.max(span * 1.9, camRadius + span * 1.5),
  };
};

const skyCloudFactor = (
  px: number,
  py: number,
  width: number,
  height: number,
  cov: number,
): number => {
  if (py >= height * 0.34) return 0;
  const z = 1 / Math.max(0.08, 0.36 - py / height);
  const u = ((px - width * 0.5) / height) * z * 1.4;
  const n =
    0.5 * Math.sin(u * 1.7 + z * 0.65) +
    0.3 * Math.cos(u * 3.1 - z * 1.1) +
    0.2 * Math.sin((u + z) * 5.2);
  const fade = clamp01(1 - py / (height * 0.34));
  return clamp01((n + cov * 1.4 - 0.52) * 1.8) * fade * 0.52;
};

const fillSkyGradient = (
  product: WorldProduct,
  cam: PerspectiveCam,
  rgba: Uint8Array,
  width: number,
  height: number,
): void => {
  const clouds = product.source.atmosphere.clouds;
  for (let py = 0; py < height; py += 1) {
    const t = clamp01(py / (height * 0.65));
    for (let px = 0; px < width; px += 1) {
      const u = ((px / (width - 1)) * 2 - 1) * 0.85 * (width / height);
      const v = (0.5 - py / height) * 0.85;
      const d = clamp01(Math.hypot(u * 0.45, v - cam.sunDir[1] * 0.6));
      const halo = Math.pow(1 - d, 4) * 0.55;
      let r = 92 * (1 - t) + cam.fogRgb[0] * t + halo * 255;
      let g = 132 * (1 - t) + cam.fogRgb[1] * t + halo * 195;
      let b = 186 * (1 - t) + cam.fogRgb[2] * t + halo * 110;
      if (clouds) {
        const cw = skyCloudFactor(px, py, width, height, clouds.coverage);
        r = r * (1 - cw) + 252 * cw;
        g = g * (1 - cw) + 236 * cw;
        b = b * (1 - cw) + 216 * cw;
      }
      putPx(rgba, width, height, px, py, [r, g, b]);
    }
  }
};

const shadeWaterSurface = (waterH: number, rawH: number): readonly [number, number, number] => {
  const depth = Math.max(0, waterH - rawH);
  if (depth <= 1.2) return [198, 236, 244];
  if (depth <= 4) return [46, 168, 178];
  return [20, 62, 122];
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

const sampleCottageOrBridge = (
  product: WorldProduct,
  wx: number,
  wz: number,
  baseH: number,
): {
  readonly h: number;
  readonly col: readonly [number, number, number] | null;
} => {
  const house = samplePlacementCottage(product, wx, wz, baseH);
  if (house.col) return house;
  for (const b of product.bridges) {
    const [dx, dz] = [wx - b.position[0], wz - b.position[2]];
    const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
    const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
    if (along > b.span * 0.5 || across > b.width * 0.5) continue;
    const arch = Math.cos((along / (b.span * 0.5)) * Math.PI * 0.5) * 1.4;
    const rail = across >= b.width * 0.5 - 0.55 ? 0.9 : 0;
    return {
      h: Math.max(baseH, b.position[1] + 0.8 + arch + rail),
      col: [154, 148, 144],
    };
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
  return { h: baseH, col: null };
};

const drawColumnBand = (
  product: WorldProduct,
  cam: PerspectiveCam,
  rgba: Uint8Array,
  width: number,
  height: number,
  px: number,
  hit: PerspectiveHit,
  yBot: number,
  dist: number,
): void => {
  const mist = product.source.atmosphere.valleyMist;
  const mistBand = mist && hit.rawH < mist.altitude ? mist.density * 0.42 : 0;
  const fogT = Math.min(0.95, 1 - Math.exp(-dist * cam.fogDen) + mistBand);
  const split = hit.isWater
    ? yBot
    : Math.min(yBot, hit.sy + Math.max(1, Math.round(hit.stepDrop * 1.4)));
  const topTex = sampleAtlasTexel(hit.topTile, hit.wx * 0.14, hit.wz * 0.14);
  for (let y = hit.sy; y < split; y += 1) {
    const shade = hit.topShade * (0.86 + topTex.normalZ * 0.5);
    putPx(rgba, width, height, px, y, [
      hit.topRgb[0] * shade * (1 - fogT) + cam.fogRgb[0] * fogT,
      hit.topRgb[1] * shade * (1 - fogT) + cam.fogRgb[1] * fogT,
      hit.topRgb[2] * shade * (1 - fogT) + cam.fogRgb[2] * fogT,
    ]);
  }
  const riserTile: TerrainAtlasTile =
    hit.stepDrop >= 2 ? 'dark_basalt' : (hit.lipTile ?? 'alpine_rock');
  for (let y = split; y < yBot; y += 1) {
    const tile = y - split <= 2 && hit.lipTile ? hit.lipTile : riserTile;
    const tex = sampleAtlasTexel(tile, (hit.wx + hit.wz) * 0.15, (y - split) * 0.14);
    const strata = ((y + hit.rawH) & 3) === 0 ? 0.72 : 0.9;
    const rgb = tile === riserTile && hit.stepDrop < 2 ? hit.riserRgb : tex.rgb;
    putPx(rgba, width, height, px, y, [
      rgb[0] * strata * (1 - fogT) + cam.fogRgb[0] * fogT,
      rgb[1] * strata * (1 - fogT) + cam.fogRgb[1] * fogT,
      rgb[2] * strata * (1 - fogT) + cam.fogRgb[2] * fogT,
    ]);
  }
};

const sampleHorizonOcean = (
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
  return {
    rawH: seaLevel,
    sy,
    stepDrop: 0,
    isWater: true,
    wx,
    wz,
    topTile: 'riverbed_pebble',
    lipTile: null,
    topRgb: [20, 62, 122],
    riserRgb: [20, 62, 122],
    topShade: 0.92,
  };
};

const resolveRaySurface = (
  product: WorldProduct,
  idx: number,
  wx: number,
  wz: number,
  rawH: number,
  waterH: number,
  isWater: boolean,
  explicitCol: readonly [number, number, number] | null,
): {
  readonly topTile: TerrainAtlasTile;
  readonly lipTile: TerrainAtlasTile | null;
  readonly topRgb: readonly [number, number, number];
} => {
  const hf = product.heightfield;
  const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? 'temperate_grass';
  const topTile: TerrainAtlasTile = hf.roadMask[idx]! > 0.45 ? 'cobble_road' : BIOME_TILES[biome];
  const lipTile: TerrainAtlasTile | null =
    topTile === 'snow_top'
      ? 'snow_lip'
      : topTile === 'grass_top' || topTile === 'moss'
        ? 'grass_lip'
        : null;
  if (explicitCol) return { topTile, lipTile, topRgb: explicitCol };
  if (isWater) return { topTile, lipTile, topRgb: shadeWaterSurface(waterH, rawH) };
  if (hf.cavePortalMask[idx] === 1) return { topTile, lipTile, topRgb: [24, 24, 30] };
  return {
    topTile,
    lipTile,
    topRgb: sampleAtlasTexel(topTile, wx * 0.14, wz * 0.14).rgb,
  };
};

const sampleTerrainRay = (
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
    return sampleHorizonOcean(hf.seaLevel, cam, wx, wz, dist, fwdHoriz, height);
  }
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  const [rawH, waterH] = [hf.heights[idx]!, hf.waterLevel[idx]!];
  const isWater = waterH > -1e5 && waterH >= rawH + 0.05;
  const feat = sampleCottageOrBridge(product, wx, wz, isWater ? waterH : rawH);
  const relY = feat.h - cam.camY;
  const projFwd = dist * fwdHoriz + relY * cam.fwd[1];
  if (projFwd <= 1) return null;
  const projUp = (-dist * fwdHoriz * cam.fwd[1] + relY * fwdHoriz) / (projFwd * 0.85);
  const sy = Math.max(0, Math.min(height - 1, Math.round((0.5 - projUp * 0.5) * height)));
  const surf = resolveRaySurface(product, idx, wx, wz, rawH, waterH, isWater, feat.col);
  const sunDot = clamp01(
    hf.normals[idx * 3]! * cam.sunDir[0] +
      hf.normals[idx * 3 + 1]! * cam.sunDir[1] +
      hf.normals[idx * 3 + 2]! * cam.sunDir[2],
  );
  return {
    rawH,
    sy,
    stepDrop: feat.h - prevColH,
    isWater,
    wx,
    wz,
    topTile: surf.topTile,
    lipTile: surf.lipTile,
    topRgb: surf.topRgb,
    riserRgb: feat.col ?? [54, 52, 62],
    topShade: isWater ? 0.94 : (0.58 + sunDot * 0.52) * (0.68 + hf.skylight[idx]! * 0.36),
  };
};

/** Renders a 3D perspective voxel-column view with true 128x128 PBR atlas sampling. */
export const renderWorldCameraPng = (
  product: WorldProduct,
  camPos: readonly [number, number, number],
  lookAt: readonly [number, number, number],
  width = 640,
  height = 400,
  opts?: WorldCameraOptions,
): Uint8Array => {
  const rgba = new Uint8Array(width * height * 4);
  const zoom = Math.max(0.1, opts?.zoom ?? 1);
  const cam = buildCustomCamera(product, camPos, lookAt, zoom);
  if (!opts?.transparent) fillSkyGradient(product, cam, rgba, width, height);
  const fwdHoriz = Math.hypot(cam.fwd[0], cam.fwd[2]);
  const step = Math.max(0.42, (cam.maxDist - cam.distStart) / 950);
  for (let px = 0; px < width; px += 1) {
    const u = ((px / (width - 1)) * 2 - 1) * 0.85 * (width / height);
    const [rayDx, rayDz] = [cam.fwd[0] + cam.right[0] * u, cam.fwd[2] + cam.right[2] * u];
    const horizLen = Math.hypot(rayDx, rayDz) || 1;
    let [yBot, prevColH] = [height, product.heightfield.oceanFloor];
    for (let dist = cam.distStart; dist < cam.maxDist && yBot > 0; dist += step) {
      const hit = sampleTerrainRay(
        product,
        cam,
        cam.camX + (rayDx / horizLen) * dist,
        cam.camZ + (rayDz / horizLen) * dist,
        dist,
        fwdHoriz,
        height,
        prevColH,
      );
      if (!hit) continue;
      prevColH = hit.rawH;
      if (hit.sy >= yBot) continue;
      drawColumnBand(product, cam, rgba, width, height, px, hit, yBot, dist);
      yBot = hit.sy;
    }
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba));
};
