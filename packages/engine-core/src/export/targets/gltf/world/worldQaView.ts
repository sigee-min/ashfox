import type { WorldProduct } from '../../../../compiler/world/contract';
import { parseHexRgbBytes } from '../../../../textures/color';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { sampleAtlasTexel, type TerrainAtlasTile } from './worldAtlas';
import {
  blendFogRgb,
  computeSurfaceLightRgb,
  computeWorldSunDir,
  fillSkyBackdrop,
  shadeRiserRgb,
} from './worldQaLight';
import { renderQaScatterProps } from './worldQaProp';
import { sampleTerrainRay, type PerspectiveCam, type PerspectiveHit } from './worldQaSample';

export interface WorldCameraOptions {
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom?: number;
  readonly transparent?: boolean;
}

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
  const camRadius = Math.hypot(camPos[0], camPos[2]);
  const span = product.heightfield.size;
  return {
    camX: camPos[0],
    camY: camPos[1],
    camZ: camPos[2],
    fwd,
    right: [-fwd[2] / rLen, 0, fwd[0] / rLen],
    sunDir: computeWorldSunDir(product),
    fogRgb: parseHexRgbBytes(atmo.fogColor, true) ?? [180, 195, 210],
    fogDen: Math.max(0, atmo.fogDensity * 1.65) * Math.min(1, zoom),
    distStart: Math.max(4, camRadius - span * 1.5),
    maxDist: Math.max(span * 1.9, camRadius + span * 1.5),
  };
};

const drawColumnTopSpan = (
  atmo: WorldProduct['source']['atmosphere'],
  cam: PerspectiveCam,
  rgba: Uint8Array,
  depthBuf: Float32Array,
  width: number,
  height: number,
  px: number,
  hit: PerspectiveHit,
  split: number,
  dist: number,
  fogT: number,
): void => {
  const topTex = sampleAtlasTexel(hit.topTile, hit.wx * 0.14, hit.wz * 0.14);
  const topLight = hit.isWater
    ? ([0.94, 0.94, 0.94] as const)
    : computeSurfaceLightRgb(atmo.preset, hit.sunDot, hit.skylight);
  const micro = 0.88 + topTex.normalZ * 0.45;
  const lit: readonly [number, number, number] = [
    hit.topRgb[0] * topLight[0] * micro,
    hit.topRgb[1] * topLight[1] * micro,
    hit.topRgb[2] * topLight[2] * micro,
  ];
  const shaded = blendFogRgb(atmo.preset, lit, cam.fogRgb, fogT);
  for (let y = hit.sy; y < split; y += 1) {
    putPx(rgba, width, height, px, y, shaded);
    if (y >= 0 && y < height) depthBuf[y * width + px] = dist;
  }
};

const drawColumnRiserSpan = (
  atmo: WorldProduct['source']['atmosphere'],
  cam: PerspectiveCam,
  rgba: Uint8Array,
  depthBuf: Float32Array,
  width: number,
  height: number,
  px: number,
  hit: PerspectiveHit,
  split: number,
  yBot: number,
  dist: number,
  fogT: number,
): void => {
  const riserTile: TerrainAtlasTile = hit.isVolcanic
    ? 'dark_basalt'
    : (hit.lipTile ?? 'alpine_rock');
  for (let y = split; y < yBot; y += 1) {
    const tile = y - split <= 2 && hit.lipTile ? hit.lipTile : riserTile;
    const tex = sampleAtlasTexel(tile, (hit.wx + hit.wz) * 0.15, (y - split) * 0.14);
    const strata = ((y + hit.rawH) & 3) === 0 ? 0.78 : 0.94;
    const lit = shadeRiserRgb(
      atmo.preset,
      hit.riserRgb ?? tex.rgb,
      hit.sunDot,
      hit.skylight,
      strata,
    );
    putPx(rgba, width, height, px, y, blendFogRgb(atmo.preset, lit, cam.fogRgb, fogT));
    if (y >= 0 && y < height) depthBuf[y * width + px] = dist;
  }
};

const drawColumnBand = (
  product: WorldProduct,
  cam: PerspectiveCam,
  rgba: Uint8Array,
  depthBuf: Float32Array,
  width: number,
  height: number,
  px: number,
  hit: PerspectiveHit,
  yBot: number,
  dist: number,
): void => {
  const atmo = product.source.atmosphere;
  const mist = atmo.valleyMist;
  const mistBand = mist && hit.rawH < mist.altitude ? mist.density * 0.42 : 0;
  const fogT = Math.min(0.95, 1 - Math.exp(-dist * cam.fogDen) + mistBand);
  const split = hit.isWater
    ? yBot
    : Math.min(yBot, hit.sy + Math.max(1, Math.round(hit.stepDrop * 1.4)));
  drawColumnTopSpan(atmo, cam, rgba, depthBuf, width, height, px, hit, split, dist, fogT);
  drawColumnRiserSpan(atmo, cam, rgba, depthBuf, width, height, px, hit, split, yBot, dist, fogT);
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
  const depthBuf = new Float32Array(width * height).fill(Infinity);
  const zoom = Math.max(0.1, opts?.zoom ?? 1);
  const cam = buildCustomCamera(product, camPos, lookAt, zoom);
  if (!opts?.transparent) {
    fillSkyBackdrop(product, cam.fwd, cam.right, cam.sunDir, cam.fogRgb, rgba, width, height);
  }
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
      drawColumnBand(product, cam, rgba, depthBuf, width, height, px, hit, yBot, dist);
      yBot = hit.sy;
    }
  }
  renderQaScatterProps(product, cam, rgba, depthBuf, width, height);
  return encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba));
};
