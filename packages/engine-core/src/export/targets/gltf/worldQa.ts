import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldProduct,
} from '../../../compiler/world/contract';
import { clamp01 } from '../../../compiler/world/noise';
import { encodeCanonicalPng } from '../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../textures/textureRecipe/raster';

const MAP_BIOME_RGB: Readonly<Record<WorldBiomeId, readonly [number, number, number]>> = {
  ocean_floor: [32, 74, 118],
  beach_sand: [218, 198, 145],
  temperate_grass: [96, 154, 72],
  temperate_forest: [56, 114, 52],
  alpine_rock: [108, 112, 120],
  snow_peak: [236, 242, 248],
  tundra: [140, 148, 122],
  desert_sand: [216, 178, 112],
  savanna: [172, 156, 82],
  tropical_rainforest: [42, 112, 46],
  volcanic_basalt: [56, 54, 60],
  riverbed: [72, 92, 98],
};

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

const computeSunDir = (product: WorldProduct): readonly [number, number, number] => {
  const el = (product.source.atmosphere.sunElevationDeg * Math.PI) / 180;
  const az = (product.source.atmosphere.sunAzimuthDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  return [Math.sin(az) * cosEl, Math.sin(el), Math.cos(az) * cosEl];
};

const shadeTopDownPixel = (
  product: WorldProduct,
  wx: number,
  wz: number,
  sunDir: readonly [number, number, number],
): readonly [number, number, number] => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  const h = hf.heights[idx]!;
  const nx = hf.normals[idx * 3]!;
  const ny = hf.normals[idx * 3 + 1]!;
  const nz = hf.normals[idx * 3 + 2]!;
  const light = 0.42 + clamp01(nx * sunDir[0] + ny * sunDir[1] + nz * sunDir[2]) * 0.68;
  if (hf.waterLevel[idx]! > h + 0.05) {
    const depth = clamp01((hf.waterLevel[idx]! - h) / 24);
    const wave = (Math.round(h) & 1) === 0 ? 1 : 0.94;
    return [(44 - depth * 22) * wave, (118 - depth * 45) * wave, (186 - depth * 45) * wave];
  }
  const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? 'temperate_grass';
  const rgb = hf.roadMask[idx]! > 0.45 ? ([164, 152, 134] as const) : MAP_BIOME_RGB[biome];
  const contour = Math.abs(h % 10) < 0.8 ? 0.88 : 1;
  return [rgb[0] * light * contour, rgb[1] * light * contour, rgb[2] * light * contour];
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
    drawPolyline(rgba, width, height, r.points, toPx, [54, 146, 224], 1.2);
  for (const road of product.roads) {
    const col: readonly [number, number, number] =
      road.kind === 'road' ? [228, 206, 160] : [196, 168, 120];
    drawPolyline(rgba, width, height, road.points, toPx, col, road.kind === 'road' ? 1.5 : 1);
  }
  for (const inst of product.scatters) {
    const [sx, sy] = toPx(inst.position[0], inst.position[2]);
    drawDisc(rgba, width, height, sx, sy, 1.1, [24, 72, 28]);
  }
  for (const s of product.settlements) {
    const [sx, sy] = toPx(s.at[0], s.at[1]);
    drawRing(rgba, width, height, sx, sy, Math.max(4, (s.radius / hf.size) * span), [250, 210, 92]);
    for (const p of s.placements) {
      const [px, py] = toPx(p.position[0], p.position[2]);
      drawDisc(rgba, width, height, px, py, 2.2, [232, 92, 68]);
    }
  }
  for (const b of product.bridges) {
    const [bx, by] = toPx(b.position[0], b.position[2]);
    drawDisc(rgba, width, height, bx, by, 3, [255, 72, 72]);
  }
};

/** Renders a top-down hypsometric biome + river + road + settlement + scatter QA map PNG. */
export const renderWorldTopMapPng = (
  product: WorldProduct,
  widthPx = 512,
  heightPx = widthPx,
  transparent = false,
): Uint8Array => {
  const w = Math.max(16, Math.round(widthPx));
  const h = Math.max(16, Math.round(heightPx));
  const hf = product.heightfield;
  const sunDir = computeSunDir(product);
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

interface PerspectiveCam {
  readonly camX: number;
  readonly camY: number;
  readonly camZ: number;
  readonly fwd: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly sunDir: readonly [number, number, number];
  readonly fogRgb: readonly [number, number, number];
  readonly fogDen: number;
}

interface WorldCameraOptions {
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom?: number;
  readonly transparent?: boolean;
}

const buildCamera = (product: WorldProduct, opts?: WorldCameraOptions): PerspectiveCam => {
  const hf = product.heightfield;
  const lookY = hf.seaLevel + (hf.heightMax - hf.seaLevel) * 0.28;
  const zoom = Math.max(0.1, opts?.zoom ?? 1);
  const baseHoriz = Math.hypot(-hf.size * 0.44, hf.size * 0.46);
  const defaultAz = Math.atan2(-hf.size * 0.44, hf.size * 0.46);
  const az = opts?.azimuth !== undefined ? (opts.azimuth * Math.PI) / 180 : defaultAz;
  const horizDist = baseHoriz / zoom;
  const camX = Math.sin(az) * horizDist;
  const camZ = Math.cos(az) * horizDist;
  const defaultCamY = Math.max(hf.heightMax * 0.72, hf.seaLevel + 82);
  const camY =
    opts?.elevation !== undefined
      ? lookY + horizDist * Math.tan((Math.max(-85, Math.min(85, opts.elevation)) * Math.PI) / 180)
      : lookY + (defaultCamY - lookY) / zoom;
  const [fx, fy, fz] = [-camX, lookY - camY, -camZ];
  const fLen = Math.hypot(fx, fy, fz) || 1;
  const fwd = [fx / fLen, fy / fLen, fz / fLen] as const;
  const rLen = Math.hypot(-fwd[2], fwd[0]) || 1;
  return {
    camX,
    camY,
    camZ,
    fwd,
    right: [-fwd[2] / rLen, 0, fwd[0] / rLen],
    sunDir: computeSunDir(product),
    fogRgb: parseHexRgb(product.source.atmosphere.fogColor),
    fogDen: Math.max(0, product.source.atmosphere.fogDensity * 1.4) * Math.min(1, zoom),
  };
};

const fillSkyGradient = (
  rgba: Uint8Array,
  width: number,
  height: number,
  fogRgb: readonly [number, number, number],
): void => {
  for (let py = 0; py < height; py += 1) {
    const t = clamp01(py / (height * 0.68));
    const [r, g, b] = [
      112 * (1 - t) + fogRgb[0] * t,
      148 * (1 - t) + fogRgb[1] * t,
      196 * (1 - t) + fogRgb[2] * t,
    ];
    for (let px = 0; px < width; px += 1) setPixel(rgba, width, height, px, py, r, g, b);
  }
};

const drawColumnBand = (
  rgba: Uint8Array,
  width: number,
  height: number,
  px: number,
  sy: number,
  yBot: number,
  rawH: number,
  stepDrop: number,
  isWater: boolean,
  baseRgb: readonly [number, number, number],
  riserRgb: readonly [number, number, number],
  topShade: number,
  fogT: number,
  fogRgb: readonly [number, number, number],
): void => {
  const split = isWater ? yBot : Math.min(yBot, sy + Math.max(1, Math.round(stepDrop * 1.4)));
  for (let y = sy; y < split; y += 1) {
    setPixel(
      rgba,
      width,
      height,
      px,
      y,
      baseRgb[0] * topShade * (1 - fogT) + fogRgb[0] * fogT,
      baseRgb[1] * topShade * (1 - fogT) + fogRgb[1] * fogT,
      baseRgb[2] * topShade * (1 - fogT) + fogRgb[2] * fogT,
    );
  }
  for (let y = split; y < yBot; y += 1) {
    const strata = ((y + rawH) & 3) === 0 ? 0.64 : 0.76;
    setPixel(
      rgba,
      width,
      height,
      px,
      y,
      riserRgb[0] * strata * (1 - fogT) + fogRgb[0] * fogT,
      riserRgb[1] * strata * (1 - fogT) + fogRgb[1] * fogT,
      riserRgb[2] * strata * (1 - fogT) + fogRgb[2] * fogT,
    );
  }
};

const samplePerspectiveColumnHit = (
  product: WorldProduct,
  cam: PerspectiveCam,
  wx: number,
  wz: number,
  dist: number,
  fwdHoriz: number,
  height: number,
  prevColH: number,
) => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  const rawH = hf.heights[idx]!;
  const waterH = hf.waterLevel[idx]!;
  const isWater = waterH > -1e5 && waterH >= rawH + 0.05;
  const relY = (isWater ? waterH : rawH) - cam.camY;
  const along = dist * fwdHoriz;
  const projFwd = along + relY * cam.fwd[1];
  if (projFwd <= 1) return null;
  const projUp = (-along * cam.fwd[1] + relY * fwdHoriz) / (projFwd * 0.85);
  const sy = Math.max(0, Math.min(height - 1, Math.round((0.5 - projUp * 0.5) * height)));
  const stepDrop = rawH - prevColH;
  const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? 'temperate_grass';
  const baseRgb = isWater
    ? ([44, 122, 194] as const)
    : hf.roadMask[idx]! > 0.45
      ? ([168, 152, 130] as const)
      : MAP_BIOME_RGB[biome];
  const nx = hf.normals[idx * 3]!;
  const ny = hf.normals[idx * 3 + 1]!;
  const nz = hf.normals[idx * 3 + 2]!;
  const riserRgb: readonly [number, number, number] =
    stepDrop >= 2 || ny < 0.78 ? [56, 54, 62] : baseRgb;
  const sunDot = clamp01(nx * cam.sunDir[0] + ny * cam.sunDir[1] + nz * cam.sunDir[2]);
  const topShade = isWater ? 0.84 + cam.sunDir[1] * 0.16 : 0.52 + sunDot * 0.58;
  return { rawH, sy, stepDrop, isWater, baseRgb, riserRgb, topShade };
};

const slabInterval = (
  origin: number,
  dir: number,
  half: number,
): readonly [number, number] | null => {
  if (Math.abs(dir) < 1e-8) return Math.abs(origin) <= half ? [0, Infinity] : null;
  const a = (-half - origin) / dir;
  const b = (half - origin) / dir;
  return [Math.min(a, b), Math.max(a, b)];
};

const rayWorldRange = (
  camX: number,
  camZ: number,
  dx: number,
  dz: number,
  half: number,
): readonly [number, number] | null => {
  const sx = slabInterval(camX, dx, half);
  const sz = slabInterval(camZ, dz, half);
  if (!sx || !sz) return null;
  const tStart = Math.max(4, sx[0], sz[0]);
  const tEnd = Math.min(sx[1], sz[1]);
  return tStart < tEnd ? [tStart, tEnd] : null;
};

const castPerspectiveColumn = (
  product: WorldProduct,
  cam: PerspectiveCam,
  rgba: Uint8Array,
  px: number,
  width: number,
  height: number,
): void => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const u = ((px / (width - 1)) * 2 - 1) * 0.85 * (width / height);
  const [rayDx, rayDz] = [cam.fwd[0] + cam.right[0] * u, cam.fwd[2] + cam.right[2] * u];
  const horizLen = Math.hypot(rayDx, rayDz) || 1;
  const [dirX, dirZ] = [rayDx / horizLen, rayDz / horizLen];
  const range = rayWorldRange(cam.camX, cam.camZ, dirX, dirZ, half);
  if (!range) return;
  const [distStart, distEnd] = range;
  const step = Math.max(0.45, (distEnd - distStart) / 900);
  const fwdHoriz = Math.hypot(cam.fwd[0], cam.fwd[2]);
  let [yBot, prevColH] = [height, hf.oceanFloor];
  for (let dist = distStart; dist < distEnd && yBot > 0; dist += step) {
    const wx = cam.camX + dirX * dist;
    const wz = cam.camZ + dirZ * dist;
    const hit = samplePerspectiveColumnHit(product, cam, wx, wz, dist, fwdHoriz, height, prevColH);
    if (!hit) continue;
    prevColH = hit.rawH;
    if (hit.sy >= yBot) continue;
    drawColumnBand(
      rgba,
      width,
      height,
      px,
      hit.sy,
      yBot,
      hit.rawH,
      hit.stepDrop,
      hit.isWater,
      hit.baseRgb,
      hit.riserRgb,
      hit.topShade,
      1 - Math.exp(-dist * cam.fogDen),
      cam.fogRgb,
    );
    yBot = hit.sy;
  }
};

/** Renders a 3D perspective voxel-column view with golden-hour sky, fog, basalt cliffs, and rivers. */
export const renderWorldPerspectivePng = (
  product: WorldProduct,
  width = 640,
  height = 400,
  camera?: WorldCameraOptions,
): Uint8Array => {
  const rgba = new Uint8Array(width * height * 4);
  const cam = buildCamera(product, camera);
  if (!camera?.transparent) fillSkyGradient(rgba, width, height, cam.fogRgb);
  for (let px = 0; px < width; px += 1)
    castPerspectiveColumn(product, cam, rgba, px, width, height);
  return encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba));
};
