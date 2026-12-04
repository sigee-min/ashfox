import type { WorldProduct } from '../../../../compiler/world/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import { blendFogRgb, computeSurfaceLightRgb, computeWorldFogMix } from './worldQaLight';
import { classifyPropAsset, type PropClass, type PropSpecies } from './worldPropVoxels';

interface QaPropCam {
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
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly scale: number;
  readonly dist: number;
  readonly u: number;
}

type Rgb = readonly [number, number, number];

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

const toBytes = (rgb: Rgb): Rgb => [rgb[0] * 255, rgb[1] * 255, rgb[2] * 255];
const mixBytes = (a: Rgb, b: Rgb, t: number): Rgb => [
  (a[0] + (b[0] - a[0]) * t) * 255,
  (a[1] + (b[1] - a[1]) * t) * 255,
  (a[2] + (b[2] - a[2]) * t) * 255,
];

const BARK: Rgb = [84, 58, 38];

const buildRockLayers = (stone: Rgb, scale: number): readonly VoxelLayer[] => {
  const base = toBytes(stone);
  const cap: Rgb = [base[0] + 24, base[1] + 24, base[2] + 26];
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

const buildConiferLayers = (cls: PropClass, scale: number, tint: number): readonly VoxelLayer[] => {
  const [leaf, tip] = cls.colors;
  const tone = (t: number, warm: number): Rgb => tintLayerRgb(mixBytes(leaf, tip, t), tint, warm);
  return [
    { y0: 0, y1: 1.65 * scale, hwBot: 0.32 * scale, hwTop: 0.24 * scale, rgb: BARK },
    {
      y0: 1.25 * scale,
      y1: 2.9 * scale,
      hwBot: 1.52 * scale,
      hwTop: 0.92 * scale,
      rgb: tone(0, -2),
      underAo: 0.74,
    },
    {
      y0: 2.6 * scale,
      y1: 4.15 * scale,
      hwBot: 1.18 * scale,
      hwTop: 0.65 * scale,
      rgb: tone(0.35, 0),
      underAo: 0.76,
    },
    {
      y0: 3.85 * scale,
      y1: 5.2 * scale,
      hwBot: 0.78 * scale,
      hwTop: 0.34 * scale,
      rgb: tone(0.7, 2),
      underAo: 0.8,
    },
    {
      y0: 4.95 * scale,
      y1: 5.95 * scale,
      hwBot: 0.38 * scale,
      hwTop: 0.14 * scale,
      rgb: tone(1, 4),
      trimCorners: true,
    },
  ];
};

const buildBroadleafLayers = (
  cls: PropClass,
  scale: number,
  tint: number,
  warm: number,
): readonly VoxelLayer[] => {
  const [leaf, tip] = cls.colors;
  const tone = (t: number, w: number): Rgb => tintLayerRgb(mixBytes(leaf, tip, t), tint, w);
  return [
    { y0: 0, y1: 2.35 * scale, hwBot: 0.44 * scale, hwTop: 0.28 * scale, rgb: BARK },
    {
      y0: 2.0 * scale,
      y1: 3.25 * scale,
      hwBot: 1.55 * scale,
      hwTop: 1.65 * scale,
      rgb: tone(0, warm),
      underAo: 0.72,
      trimCorners: true,
    },
    {
      y0: 3.0 * scale,
      y1: 4.35 * scale,
      hwBot: 1.72 * scale,
      hwTop: 1.38 * scale,
      rgb: tone(0.5, warm),
      underAo: 0.82,
      trimCorners: true,
    },
    {
      y0: 4.15 * scale,
      y1: 5.15 * scale,
      hwBot: 1.12 * scale,
      hwTop: 0.68 * scale,
      rgb: tone(1, warm + 4),
      trimCorners: true,
    },
  ];
};

const buildPalmLayers = (cls: PropClass, scale: number, tint: number): readonly VoxelLayer[] => {
  const [leaf, tip] = cls.colors;
  return [
    { y0: 0, y1: 4.6 * scale, hwBot: 0.26 * scale, hwTop: 0.2 * scale, rgb: [128, 97, 61] },
    {
      y0: 4.3 * scale,
      y1: 5.0 * scale,
      hwBot: 2.0 * scale,
      hwTop: 1.4 * scale,
      rgb: tintLayerRgb(mixBytes(leaf, tip, 0.2), tint, 0),
      underAo: 0.76,
      trimCorners: true,
    },
    {
      y0: 4.9 * scale,
      y1: 5.4 * scale,
      hwBot: 0.9 * scale,
      hwTop: 0.5 * scale,
      rgb: tintLayerRgb(mixBytes(leaf, tip, 0.8), tint, 2),
      trimCorners: true,
    },
  ];
};

const buildShrubLayers = (
  cls: PropClass,
  scale: number,
  tint: number,
  warm: number,
): readonly VoxelLayer[] => {
  const [leaf, tip] = cls.colors;
  return [
    {
      y0: 0,
      y1: 0.9 * scale,
      hwBot: 1.0 * scale,
      hwTop: 1.05 * scale,
      rgb: tintLayerRgb(mixBytes(leaf, tip, 0), tint, warm),
      underAo: 0.74,
      trimCorners: true,
    },
    {
      y0: 0.8 * scale,
      y1: 1.4 * scale,
      hwBot: 0.9 * scale,
      hwTop: 0.5 * scale,
      rgb: tintLayerRgb(mixBytes(leaf, tip, 1), tint, warm),
      trimCorners: true,
    },
  ];
};

const buildMarkerLayers = (cls: PropClass, scale: number): readonly VoxelLayer[] => {
  const wood = toBytes(cls.colors[0]);
  return [
    { y0: 0, y1: 1.8 * scale, hwBot: 0.15 * scale, hwTop: 0.15 * scale, rgb: wood },
    { y0: 1.8 * scale, y1: 2.1 * scale, hwBot: 0.45 * scale, hwTop: 0.45 * scale, rgb: wood },
  ];
};

const SCATTER_RENDER_STRATEGY: Readonly<
  Record<
    PropSpecies,
    (cls: PropClass, scale: number, tint: number, warm: number) => readonly VoxelLayer[]
  >
> = {
  rock: (cls, scale) => buildRockLayers(cls.colors[0], scale),
  conifer: (cls, scale, tint) => buildConiferLayers(cls, scale, tint),
  palm: (cls, scale, tint) => buildPalmLayers(cls, scale, tint),
  shrub: (cls, scale, tint, warm) => buildShrubLayers(cls, scale, tint, warm),
  broadleaf: (cls, scale, tint, warm) => buildBroadleafLayers(cls, scale, tint, warm),
  marker: (cls, scale) => buildMarkerLayers(cls, scale),
};

const VILLAGE_QA_LAYERS: Readonly<Record<string, readonly VoxelLayer[]>> = {
  village_well: [
    { y0: 0, y1: 0.9, hwBot: 0.85, hwTop: 0.85, rgb: [132, 128, 122] },
    { y0: 0.9, y1: 2.2, hwBot: 0.16, hwTop: 0.16, rgb: [112, 76, 46] },
    { y0: 2.2, y1: 3.0, hwBot: 1.05, hwTop: 0.3, rgb: [158, 72, 52], trimCorners: true },
  ],
  village_fountain: [
    { y0: 0, y1: 0.7, hwBot: 1.2, hwTop: 1.1, rgb: [138, 136, 132] },
    { y0: 0.7, y1: 1.9, hwBot: 0.28, hwTop: 0.22, rgb: [98, 146, 178] },
  ],
  village_hearth: [
    { y0: 0, y1: 0.55, hwBot: 0.9, hwTop: 0.8, rgb: [96, 92, 90] },
    { y0: 0.55, y1: 1.0, hwBot: 0.45, hwTop: 0.18, rgb: [248, 174, 62] },
  ],
  market_stall: [
    { y0: 0, y1: 0.9, hwBot: 1.0, hwTop: 1.0, rgb: [122, 84, 48] },
    { y0: 0.9, y1: 2.2, hwBot: 0.14, hwTop: 0.14, rgb: [88, 60, 34] },
    { y0: 2.2, y1: 2.6, hwBot: 1.1, hwTop: 0.95, rgb: [198, 74, 58] },
  ],
  village_lantern: [
    { y0: 0, y1: 2.0, hwBot: 0.14, hwTop: 0.12, rgb: [84, 58, 38] },
    { y0: 2.0, y1: 2.4, hwBot: 0.28, hwTop: 0.22, rgb: [252, 206, 94] },
  ],
  village_bench: [{ y0: 0, y1: 0.7, hwBot: 0.75, hwTop: 0.7, rgb: [126, 86, 52] }],
  village_crates: [{ y0: 0, y1: 0.85, hwBot: 0.65, hwTop: 0.6, rgb: [118, 82, 48] }],
  village_cart: [
    { y0: 0, y1: 0.45, hwBot: 0.85, hwTop: 0.85, rgb: [84, 58, 38] },
    { y0: 0.45, y1: 1.1, hwBot: 0.75, hwTop: 0.7, rgb: [132, 92, 54] },
  ],
  village_garden: [
    { y0: 0, y1: 0.35, hwBot: 0.95, hwTop: 0.95, rgb: [96, 68, 42] },
    { y0: 0.35, y1: 0.75, hwBot: 0.7, hwTop: 0.45, rgb: [64, 134, 56] },
  ],
  village_fence: [{ y0: 0, y1: 0.85, hwBot: 0.85, hwTop: 0.8, rgb: [108, 74, 44] }],
  village_signpost: [
    { y0: 0, y1: 1.9, hwBot: 0.12, hwTop: 0.12, rgb: [88, 60, 36] },
    { y0: 1.6, y1: 2.0, hwBot: 0.55, hwTop: 0.55, rgb: [222, 206, 174] },
  ],
};

const buildPropLayers = (
  asset: string,
  pos: readonly [number, number, number],
  scale: number,
): readonly VoxelLayer[] => {
  const villageLayers = VILLAGE_QA_LAYERS[asset];
  if (villageLayers) {
    return villageLayers.map((l) => ({
      ...l,
      y0: l.y0 * scale,
      y1: l.y1 * scale,
      hwBot: l.hwBot * scale,
      hwTop: l.hwTop * scale,
    }));
  }
  const h = propHash(pos[0], pos[2]);
  const tint = 0.9 + h * 0.2;
  const warm = (h - 0.5) * 14;
  const scaleJitter = 0.9 + h * 0.22;
  const cls = classifyPropAsset(asset);
  return SCATTER_RENDER_STRATEGY[cls.species](cls, scale * scaleJitter, tint, warm);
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

/** Renders depth-buffered voxel scatter & village props with atmospheric fog. */
export const renderQaScatterProps = (
  product: WorldProduct,
  cam: QaPropCam,
  rgba: Uint8Array,
  depthBuf: Float32Array,
  width: number,
  height: number,
): void => {
  const allProps = [
    ...product.scatters.map((s) => ({ asset: s.asset, position: s.position, scale: s.scale })),
    ...product.settlements.flatMap((s) =>
      (s.village?.props ?? []).map((p) => ({
        asset: p.asset,
        position: p.position,
        scale: p.scale,
      })),
    ),
  ];
  if (allProps.length === 0) return;
  const fwdHoriz = Math.hypot(cam.fwd[0], cam.fwd[2]) || 1e-6;
  const aspect = width / Math.max(1, height);
  const visible: VisibleProp[] = [];
  for (const inst of allProps) {
    const dx = inst.position[0] - cam.camX;
    const dz = inst.position[2] - cam.camZ;
    const dFwdH = (dx * cam.fwd[0] + dz * cam.fwd[2]) / fwdHoriz;
    const dRight = dx * cam.right[0] + dz * cam.right[2];
    const dist = Math.hypot(dFwdH, dRight);
    if (dFwdH <= 1.5 || dist < cam.distStart || dist > cam.maxDist) continue;
    const u = (dRight / dFwdH) * fwdHoriz;
    if (Math.abs(u) > 0.95 * aspect) continue;
    visible.push({ asset: inst.asset, position: inst.position, scale: inst.scale, dist, u });
  }
  visible.sort((a, b) => b.dist - a.dist);
  const sunRightDot = cam.sunDir[0] * cam.right[0] + cam.sunDir[2] * cam.right[2];
  for (const item of visible) {
    const pxCenter = Math.round((item.u / (0.85 * aspect) + 1) * 0.5 * (width - 1));
    const layers = buildPropLayers(item.asset, item.position, item.scale);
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
        item.position[1],
        fwdHoriz,
        sunRightDot,
        layer,
      );
    }
  }
};
