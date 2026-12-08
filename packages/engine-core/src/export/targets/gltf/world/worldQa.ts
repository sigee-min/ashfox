import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldProduct,
} from '../../../../compiler/world/contract';
import { WORLD_LIGHT_PRESETS } from '../../../../compiler/world/atmoLook';
import type { WorldAtmospherePreset } from '../../../../project/world/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { sampleVoxelColumnWater } from './worldColumns';
import { WATER_BANDS } from './worldSurfaceTable';

const computeWorldSunDir = (product: WorldProduct): readonly [number, number, number] => {
  const elevDeg = Math.max(1, Math.min(89, product.source.atmosphere.sunElevationDeg));
  const el = (elevDeg * Math.PI) / 180;
  const az = (product.source.atmosphere.sunAzimuthDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  return [Math.sin(az) * cosEl, Math.sin(el), Math.cos(az) * cosEl];
};

const computeSurfaceLightRgb = (
  preset: WorldAtmospherePreset,
  sunDot: number,
  skylight: number,
): readonly [number, number, number] => {
  const pal = WORLD_LIGHT_PRESETS[preset];
  const skyFill = 0.5 + skylight * 0.38;
  const keyW = Math.pow(clamp01(sunDot), 0.78) * (0.48 + skylight * 0.44);
  return [
    pal.ambientShadowRgb[0] * skyFill + pal.sunKeyRgb[0] * keyW,
    pal.ambientShadowRgb[1] * skyFill + pal.sunKeyRgb[1] * keyW,
    pal.ambientShadowRgb[2] * skyFill + pal.sunKeyRgb[2] * keyW,
  ];
};

const MAP_BIOME_RGB: Readonly<Record<WorldBiomeId, readonly [number, number, number]>> = {
  ocean_floor: [32, 74, 118],
  beach_sand: [218, 198, 145],
  temperate_grass: [88, 148, 66],
  temperate_forest: [52, 108, 48],
  alpine_rock: [108, 112, 120],
  snow_peak: [242, 246, 252],
  tundra: [136, 144, 118],
  desert_sand: [216, 178, 112],
  savanna: [172, 156, 82],
  tropical_rainforest: [42, 112, 46],
  volcanic_basalt: [56, 54, 60],
  riverbed: [76, 94, 98],
};

const setPixel = (
  rgba: Uint8Array,
  w: number,
  h: number,
  px: number,
  py: number,
  r: number,
  g: number,
  b: number,
): void => {
  if (px < 0 || py < 0 || px >= w || py >= h) return;
  const i = (py * w + px) * 4;
  rgba[i] = Math.max(0, Math.min(255, Math.round(r)));
  rgba[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
  rgba[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
  rgba[i + 3] = 255;
};

const drawDisc = (
  rgba: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  rad: number,
  rgb: readonly [number, number, number],
): void => {
  const r2 = rad * rad;
  const lim = Math.ceil(rad);
  for (let dy = -lim; dy <= lim; dy += 1) {
    for (let dx = -lim; dx <= lim; dx += 1) {
      if (dx * dx + dy * dy <= r2) setPixel(rgba, w, h, cx + dx, cy + dy, rgb[0], rgb[1], rgb[2]);
    }
  }
};

const drawRing = (
  rgba: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  rad: number,
  rgb: readonly [number, number, number],
): void => {
  const steps = Math.max(24, Math.ceil(rad * 6));
  for (let i = 0; i < steps; i += 1) {
    const a = (i / steps) * Math.PI * 2;
    setPixel(
      rgba,
      w,
      h,
      Math.round(cx + Math.cos(a) * rad),
      Math.round(cy + Math.sin(a) * rad),
      rgb[0],
      rgb[1],
      rgb[2],
    );
  }
};

const drawLine = (
  rgba: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgb: readonly [number, number, number],
  radius = 1,
): void => {
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    drawDisc(
      rgba,
      w,
      h,
      Math.round(x0 + (x1 - x0) * t),
      Math.round(y0 + (y1 - y0) * t),
      radius,
      rgb,
    );
  }
};

const drawPolyline = (
  rgba: Uint8Array,
  width: number,
  height: number,
  points: readonly (readonly [number, number, number])[],
  toPx: (wx: number, wz: number) => [number, number],
  rgb: readonly [number, number, number],
  radius: number,
): void => {
  for (let i = 1; i < points.length; i += 1) {
    const [x0, y0] = toPx(points[i - 1]![0], points[i - 1]![2]);
    const [x1, y1] = toPx(points[i]![0], points[i]![2]);
    drawLine(rgba, width, height, x0, y0, x1, y1, rgb, radius);
  }
};

const shadeTopDownPixel = (
  product: WorldProduct,
  wx: number,
  wz: number,
  sunDir: readonly [number, number, number],
): readonly [number, number, number] => {
  const hf = product.heightfield;
  const column = sampleVoxelColumnWater(product, wx, wz);
  const idx = column.idx;
  const h = hf.heights[idx]!;
  const nx = hf.normals[idx * 3]!;
  const ny = hf.normals[idx * 3 + 1]!;
  const nz = hf.normals[idx * 3 + 2]!;
  const sunDot = clamp01(nx * sunDir[0] + ny * sunDir[1] + nz * sunDir[2]);
  if (column.band >= 0) {
    const rgb = WATER_BANDS[column.band]!;
    return [rgb[0] * 255, rgb[1] * 255, rgb[2] * 255];
  }
  const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? 'temperate_grass';
  const rMask = hf.roadMask[idx]!;
  const rSurf = hf.roadSurface[idx]!;
  const isAsphalt =
    rSurf === 5 || rSurf === 7 || rSurf === 8 || rSurf === 12 || rSurf === 14 || rSurf === 15;
  const isConcrete = rSurf === 6 || rSurf === 9 || rSurf === 10 || rSurf === 11 || rSurf === 13;
  const roadCol: readonly [number, number, number] = isAsphalt
    ? [68, 72, 78]
    : isConcrete
      ? [184, 186, 190]
      : [172, 158, 138];
  const rgb: readonly [number, number, number] =
    rMask >= 0.9 ? roadCol : rMask >= 0.38 ? [118, 114, 102] : MAP_BIOME_RGB[biome];
  const light = computeSurfaceLightRgb(product.source.atmosphere.preset, sunDot, 0.92);
  const contour = Math.abs(h % 10) < 0.8 ? 0.88 : 1;
  return [rgb[0] * light[0] * contour, rgb[1] * light[1] * contour, rgb[2] * light[2] * contour];
};

const drawRoadOverlays = (
  product: WorldProduct,
  rgba: Uint8Array,
  width: number,
  height: number,
  span: number,
  toPx: (wx: number, wz: number) => [number, number],
): void => {
  const pxPerM = span / product.heightfield.size;
  for (const road of product.roads) {
    if (road.routeKind === 'ferry') {
      for (let i = 1; i < road.points.length; i += 2) {
        const [x0, y0] = toPx(road.points[i - 1]![0], road.points[i - 1]![2]);
        const [x1, y1] = toPx(road.points[i]![0], road.points[i]![2]);
        drawLine(rgba, width, height, x0, y0, x1, y1, [164, 214, 232], 0.8);
      }
      continue;
    }
    const isPaved = road.kind === 'road';
    const coreRad = Math.max(isPaved ? 1.1 : 0.8, road.width * 0.5 * pxPerM * 0.45);
    const vergeRad = coreRad + (isPaved ? 1.1 : 0.7);
    const vergeCol: readonly [number, number, number] = isPaved ? [98, 96, 92] : [132, 118, 88];
    const coreCol: readonly [number, number, number] = isPaved ? [232, 212, 170] : [196, 166, 118];
    drawPolyline(rgba, width, height, road.points, toPx, vergeCol, vergeRad);
    drawPolyline(rgba, width, height, road.points, toPx, coreCol, coreRad);
  }
};

const drawSettlementStructuresOverlay = (
  s: WorldProduct['settlements'][number],
  rgba: Uint8Array,
  width: number,
  height: number,
  toPx: (wx: number, wz: number) => [number, number],
): void => {
  for (const f of s.village?.farmPlots ?? []) {
    const [fx, fy] = toPx(f.center[0], f.center[1]);
    drawDisc(rgba, width, height, fx, fy, 2.0, [188, 172, 86]);
  }
  for (const w of s.village?.fortification?.wallSegments ?? []) {
    const [x0, y0] = toPx(w.start[0], w.start[1]);
    const [x1, y1] = toPx(w.end[0], w.end[1]);
    drawLine(rgba, width, height, x0, y0, x1, y1, [120, 128, 142], 1.5);
  }
  for (const t of s.village?.fortification?.towers ?? []) {
    const [tx, ty] = toPx(t.pos[0], t.pos[1]);
    drawDisc(rgba, width, height, tx, ty, 2.0, [146, 154, 168]);
  }
};

const drawSingleSettlementOverlay = (
  s: WorldProduct['settlements'][number],
  worldSize: number,
  rgba: Uint8Array,
  width: number,
  height: number,
  span: number,
  toPx: (wx: number, wz: number) => [number, number],
): void => {
  for (const lane of s.village?.lanes ?? []) {
    drawPolyline(
      rgba,
      width,
      height,
      lane.points,
      toPx,
      [214, 194, 152],
      lane.isStepped ? 1.2 : 1.0,
    );
  }
  drawSettlementStructuresOverlay(s, rgba, width, height, toPx);
  const [sx, sy] = toPx(s.at[0], s.at[1]);
  drawRing(rgba, width, height, sx, sy, Math.max(4, (s.radius / worldSize) * span), [250, 210, 92]);
  for (const p of s.placements) {
    const [px, py] = toPx(p.position[0], p.position[2]);
    drawDisc(rgba, width, height, px, py, 2.2, [232, 92, 68]);
  }
  for (const prop of s.village?.props ?? []) {
    const [px, py] = toPx(prop.position[0], prop.position[2]);
    drawDisc(
      rgba,
      width,
      height,
      px,
      py,
      prop.emitsLight ? 1.5 : 1.2,
      prop.emitsLight ? [255, 224, 102] : [168, 206, 132],
    );
  }
};

const drawSettlementAndMarkerOverlays = (
  product: WorldProduct,
  rgba: Uint8Array,
  width: number,
  height: number,
  span: number,
  toPx: (wx: number, wz: number) => [number, number],
): void => {
  const worldSize = product.heightfield.size;
  for (const s of product.settlements) {
    drawSingleSettlementOverlay(s, worldSize, rgba, width, height, span, toPx);
  }
  for (const b of product.bridges) {
    const [bx, by] = toPx(b.position[0], b.position[2]);
    drawDisc(rgba, width, height, bx, by, 3, [255, 190, 56]);
  }
  for (const c of product.caves) {
    const [cx, cy] = toPx(c.entrance[0], c.entrance[2]);
    drawDisc(rgba, width, height, cx, cy, 3, [186, 86, 228]);
  }
  for (const p of product.pois) {
    const [px, py] = toPx(p.position[0], p.position[2]);
    drawDisc(rgba, width, height, px, py, 2.6, [255, 228, 84]);
  }
};

const drawMapOverlays = (
  product: WorldProduct,
  rgba: Uint8Array,
  width: number,
  height: number,
): void => {
  const hf = product.heightfield;
  const span = Math.min(width, height);
  const ox = (width - span) * 0.5;
  const oy = (height - span) * 0.5;
  const toPx = (wx: number, wz: number): [number, number] => [
    Math.round(ox + ((wx + hf.size * 0.5) / hf.size) * (span - 1)),
    Math.round(oy + ((wz + hf.size * 0.5) / hf.size) * (span - 1)),
  ];
  for (const r of product.rivers)
    drawPolyline(rgba, width, height, r.points, toPx, [54, 152, 224], 1.2);
  drawRoadOverlays(product, rgba, width, height, span, toPx);
  for (const inst of product.scatters) {
    const [sx, sy] = toPx(inst.position[0], inst.position[2]);
    drawDisc(rgba, width, height, sx, sy, 1.1, [24, 72, 28]);
  }
  drawSettlementAndMarkerOverlays(product, rgba, width, height, span, toPx);
};

/** Renders a top-down hypsometric biome + river + road + settlement + cave + bridge QA map PNG. */
export const renderWorldTopMapPng = (
  product: WorldProduct,
  widthPx = 512,
  heightPx = widthPx,
  transparent = false,
): Uint8Array => {
  const w = Math.max(16, Math.round(widthPx));
  const h = Math.max(16, Math.round(heightPx));
  const hf = product.heightfield;
  const sunDir = computeWorldSunDir(product);
  const span = Math.min(w, h);
  const ox = (w - span) * 0.5;
  const oy = (h - span) * 0.5;
  const half = hf.size * 0.5;
  const rgba = new Uint8Array(w * h * 4);
  for (let py = 0; py < h; py += 1) {
    const wz = ((py - oy) / (span - 1) - 0.5) * hf.size;
    for (let px = 0; px < w; px += 1) {
      const wx = ((px - ox) / (span - 1) - 0.5) * hf.size;
      const inBounds = Math.abs(wx) <= half && Math.abs(wz) <= half;
      if (!inBounds && transparent) continue;
      const [r, g, b] = inBounds ? shadeTopDownPixel(product, wx, wz, sunDir) : [14, 18, 24];
      setPixel(rgba, w, h, px, py, r, g, b);
    }
  }
  drawMapOverlays(product, rgba, w, h);
  return encodeCanonicalPng(createCanonicalTextureRaster(w, h, rgba));
};
