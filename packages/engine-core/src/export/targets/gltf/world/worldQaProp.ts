import type { WorldProduct, WorldScatterInstance } from '../../../../compiler/world/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import { blendFogRgb, computeSurfaceLightRgb, computeWorldFogMix } from './worldQaLight';

export interface QaPropCam {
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

interface VoxelLayer {
  readonly y0: number;
  readonly y1: number;
  readonly hwBot: number;
  readonly hwTop: number;
  readonly rgb: readonly [number, number, number];
  readonly underAo?: number;
  readonly trimCorners?: boolean;
}

interface VisibleProp {
  readonly inst: WorldScatterInstance;
  readonly dist: number;
  readonly u: number;
}

type ScatterSpecies = 'rock' | 'pine' | 'oak';

const propHash = (wx: number, wz: number): number => {
  let h =
    (Math.imul(Math.round(wx * 13), 374761393) + Math.imul(Math.round(wz * 17), 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

const tintLayerRgb = (
  rgb: readonly [number, number, number],
  hueShift: number,
  warmShift: number,
): readonly [number, number, number] => [
  Math.max(0, Math.min(255, rgb[0] * hueShift + warmShift)),
  Math.max(0, Math.min(255, rgb[1] * hueShift)),
  Math.max(0, Math.min(255, rgb[2] * hueShift - warmShift * 0.5)),
];

const classifyScatterSpecies = (lower: string): ScatterSpecies => {
  if (lower.includes('rock') || lower.includes('boulder') || lower.includes('stone')) return 'rock';
  if (lower.includes('pine') || lower.includes('spruce') || lower.includes('fir')) return 'pine';
  return 'oak';
};

const buildRockLayers = (lower: string, scale: number): readonly VoxelLayer[] => {
  const base: readonly [number, number, number] = lower.includes('sand')
    ? [172, 142, 102]
    : lower.includes('glacial')
      ? [128, 140, 152]
      : [104, 106, 114];
  const cap: readonly [number, number, number] = [base[0] + 24, base[1] + 24, base[2] + 26];
  return [
    { y0: 0, y1: 0.95 * scale, hwBot: 0.95 * scale, hwTop: 0.78 * scale, rgb: base, underAo: 0.78 },
    {
      y0: 0.85 * scale,
      y1: 1.45 * scale,
      hwBot: 0.62 * scale,
      hwTop: 0.38 * scale,
      rgb: cap,
      trimCorners: true,
    },
  ];
};

const buildPineLayers = (scale: number, tint: number): readonly VoxelLayer[] => {
  const bark: readonly [number, number, number] = [82, 56, 36];
  return [
    { y0: 0, y1: 1.65 * scale, hwBot: 0.32 * scale, hwTop: 0.24 * scale, rgb: bark },
    {
      y0: 1.25 * scale,
      y1: 2.9 * scale,
      hwBot: 1.52 * scale,
      hwTop: 0.92 * scale,
      rgb: tintLayerRgb([26, 66, 42], tint, -2),
      underAo: 0.74,
    },
    {
      y0: 2.6 * scale,
      y1: 4.15 * scale,
      hwBot: 1.18 * scale,
      hwTop: 0.65 * scale,
      rgb: tintLayerRgb([34, 84, 50], tint, 0),
      underAo: 0.76,
    },
    {
      y0: 3.85 * scale,
      y1: 5.2 * scale,
      hwBot: 0.78 * scale,
      hwTop: 0.34 * scale,
      rgb: tintLayerRgb([44, 104, 60], tint, 2),
      underAo: 0.8,
    },
    {
      y0: 4.95 * scale,
      y1: 5.95 * scale,
      hwBot: 0.38 * scale,
      hwTop: 0.14 * scale,
      rgb: tintLayerRgb([60, 126, 70], tint, 4),
      trimCorners: true,
    },
  ];
};

const buildOakLayers = (
  lower: string,
  scale: number,
  tint: number,
  warm: number,
): readonly VoxelLayer[] => {
  const bark: readonly [number, number, number] = [84, 58, 38];
  const baseLeaf: readonly [number, number, number] = lower.includes('palm')
    ? [64, 134, 52]
    : [44, 104, 42];
  const underBough = tintLayerRgb(
    [baseLeaf[0] - 12, baseLeaf[1] - 24, baseLeaf[2] - 10],
    tint,
    warm,
  );
  const midDome = tintLayerRgb([baseLeaf[0] + 8, baseLeaf[1] + 12, baseLeaf[2] + 6], tint, warm);
  const sunCrown = tintLayerRgb(
    [baseLeaf[0] + 24, baseLeaf[1] + 34, baseLeaf[2] + 14],
    tint,
    warm + 4,
  );
  return [
    { y0: 0, y1: 2.35 * scale, hwBot: 0.44 * scale, hwTop: 0.28 * scale, rgb: bark },
    {
      y0: 2.0 * scale,
      y1: 3.25 * scale,
      hwBot: 1.55 * scale,
      hwTop: 1.65 * scale,
      rgb: underBough,
      underAo: 0.72,
      trimCorners: true,
    },
    {
      y0: 3.0 * scale,
      y1: 4.35 * scale,
      hwBot: 1.72 * scale,
      hwTop: 1.38 * scale,
      rgb: midDome,
      underAo: 0.82,
      trimCorners: true,
    },
    {
      y0: 4.15 * scale,
      y1: 5.15 * scale,
      hwBot: 1.12 * scale,
      hwTop: 0.68 * scale,
      rgb: sunCrown,
      trimCorners: true,
    },
  ];
};

const SCATTER_RENDER_STRATEGY: Readonly<
  Record<
    ScatterSpecies,
    (lower: string, scale: number, tint: number, warm: number) => readonly VoxelLayer[]
  >
> = {
  rock: (lower, scale) => buildRockLayers(lower, scale),
  pine: (_lower, scale, tint) => buildPineLayers(scale, tint),
  oak: (lower, scale, tint, warm) => buildOakLayers(lower, scale, tint, warm),
};

const buildPropLayers = (inst: WorldScatterInstance): readonly VoxelLayer[] => {
  const lower = inst.asset.toLowerCase();
  const h = propHash(inst.position[0], inst.position[2]);
  const tint = 0.9 + h * 0.2;
  const warm = (h - 0.5) * 14;
  const scaleJitter = 0.9 + h * 0.22;
  const species = classifyScatterSpecies(lower);
  return SCATTER_RENDER_STRATEGY[species](lower, inst.scale * scaleJitter, tint, warm);
};

const projectPointY = (
  cam: QaPropCam,
  fwdHoriz: number,
  dist: number,
  wy: number,
  height: number,
): { readonly sy: number; readonly projFwd: number } => {
  const relY = wy - cam.camY;
  const projFwd = dist * fwdHoriz + relY * cam.fwd[1];
  if (projFwd <= 1) return { sy: -1, projFwd };
  const projUp = (-dist * fwdHoriz * cam.fwd[1] + relY * fwdHoriz) / (projFwd * 0.85);
  return {
    sy: Math.round((0.5 - projUp * 0.5) * height),
    projFwd,
  };
};

const paintLayerScanline = (
  cam: QaPropCam,
  preset: WorldProduct['source']['atmosphere']['preset'],
  rgba: Uint8Array,
  depthBuf: Float32Array,
  width: number,
  py: number,
  x0: number,
  x1: number,
  pxCenter: number,
  halfPx: number,
  dist: number,
  topBias: number,
  underShade: number,
  sunRightDot: number,
  fogT: number,
  layerRgb: readonly [number, number, number],
): void => {
  for (let px = x0; px <= x1; px += 1) {
    const idx = py * width + px;
    if (dist >= depthBuf[idx]!) continue;
    const sideBias = (px - pxCenter) / Math.max(1, halfPx);
    const sunDot = clamp01(0.32 + sideBias * sunRightDot * 0.55 + topBias * cam.sunDir[1] * 0.65);
    const light = computeSurfaceLightRgb(preset, sunDot, 0.92);
    const lit: readonly [number, number, number] = [
      layerRgb[0] * light[0] * underShade,
      layerRgb[1] * light[1] * underShade,
      layerRgb[2] * light[2] * underShade,
    ];
    const finalRgb = blendFogRgb(preset, lit, cam.fogRgb, fogT);
    const off = idx * 4;
    rgba[off] = Math.max(0, Math.min(255, Math.round(finalRgb[0])));
    rgba[off + 1] = Math.max(0, Math.min(255, Math.round(finalRgb[1])));
    rgba[off + 2] = Math.max(0, Math.min(255, Math.round(finalRgb[2])));
    rgba[off + 3] = 255;
    depthBuf[idx] = dist;
  }
};

const paintVoxelLayer = (
  product: WorldProduct,
  cam: QaPropCam,
  rgba: Uint8Array,
  depthBuf: Float32Array,
  width: number,
  height: number,
  pxCenter: number,
  dist: number,
  wyBase: number,
  fwdHoriz: number,
  sunRightDot: number,
  layer: VoxelLayer,
): void => {
  const topProj = projectPointY(cam, fwdHoriz, dist, wyBase + layer.y1, height);
  const botProj = projectPointY(cam, fwdHoriz, dist, wyBase + layer.y0, height);
  if (topProj.projFwd <= 1 || botProj.projFwd <= 1) return;
  const yStart = Math.max(0, topProj.sy);
  const yEnd = Math.min(height - 1, botProj.sy);
  if (yEnd < yStart) return;
  const pxPerM = (height * 0.5) / (Math.max(1, topProj.projFwd) * 0.85);
  const spanY = Math.max(1, botProj.sy - topProj.sy);
  const preset = product.source.atmosphere.preset;
  const fogT = computeWorldFogMix(product, cam.fogDen, wyBase, dist);
  for (let py = yStart; py <= yEnd; py += 1) {
    const vT = (py - topProj.sy) / spanY;
    const hw = layer.hwTop + (layer.hwBot - layer.hwTop) * clamp01(vT);
    const halfPx = Math.max(1, Math.round(hw * pxPerM));
    const trim = layer.trimCorners && (py === yStart || py === yEnd) && halfPx > 2 ? 1 : 0;
    const xStart = Math.max(0, pxCenter - halfPx) + trim;
    const xEnd = Math.min(width - 1, pxCenter + halfPx) - trim;
    const topBias = 1 - clamp01(vT) * 0.65;
    const underShade = vT > 0.72 && layer.underAo ? layer.underAo : 1;
    paintLayerScanline(
      cam,
      preset,
      rgba,
      depthBuf,
      width,
      py,
      xStart,
      xEnd,
      pxCenter,
      halfPx,
      dist,
      topBias,
      underShade,
      sunRightDot,
      fogT,
      layer.rgb,
    );
  }
};

/** Renders stylized depth-buffered 3D voxel scatter props (conifers, oaks, boulders) with atmospheric fog. */
export const renderQaScatterProps = (
  product: WorldProduct,
  cam: QaPropCam,
  rgba: Uint8Array,
  depthBuf: Float32Array,
  width: number,
  height: number,
): void => {
  if (product.scatters.length === 0) return;
  const fwdHoriz = Math.hypot(cam.fwd[0], cam.fwd[2]) || 1e-6;
  const aspect = width / Math.max(1, height);
  const visible: VisibleProp[] = [];
  for (const inst of product.scatters) {
    const dx = inst.position[0] - cam.camX;
    const dz = inst.position[2] - cam.camZ;
    const dFwdH = (dx * cam.fwd[0] + dz * cam.fwd[2]) / fwdHoriz;
    const dRight = dx * cam.right[0] + dz * cam.right[2];
    const dist = Math.hypot(dFwdH, dRight);
    if (dFwdH <= 1.5 || dist < cam.distStart || dist > cam.maxDist) continue;
    const u = (dRight / dFwdH) * fwdHoriz;
    if (Math.abs(u) > 0.95 * aspect) continue;
    visible.push({ inst, dist, u });
  }
  visible.sort((a, b) => b.dist - a.dist);
  const sunRightDot = cam.sunDir[0] * cam.right[0] + cam.sunDir[2] * cam.right[2];
  for (const item of visible) {
    const pxCenter = Math.round((item.u / (0.85 * aspect) + 1) * 0.5 * (width - 1));
    const layers = buildPropLayers(item.inst);
    for (const layer of layers) {
      paintVoxelLayer(
        product,
        cam,
        rgba,
        depthBuf,
        width,
        height,
        pxCenter,
        item.dist,
        item.inst.position[1],
        fwdHoriz,
        sunRightDot,
        layer,
      );
    }
  }
};
