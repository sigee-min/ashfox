import type { WorldProduct, WorldScatterInstance } from '../../../../compiler/world/contract';
import { clamp01 } from '../../../../compiler/world/noise';
import { blendFogRgb, computeSurfaceLightRgb } from './worldQaLight';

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
}

interface VisibleProp {
  readonly inst: WorldScatterInstance;
  readonly dist: number;
  readonly u: number;
}

const buildPropLayers = (asset: string, scale: number): readonly VoxelLayer[] => {
  const lower = asset.toLowerCase();
  if (lower.includes('rock') || lower.includes('boulder') || lower.includes('stone')) {
    const base: readonly [number, number, number] = lower.includes('sand')
      ? [164, 136, 100]
      : lower.includes('glacial')
        ? [132, 142, 152]
        : [108, 108, 114];
    const cap: readonly [number, number, number] = [base[0] + 22, base[1] + 22, base[2] + 24];
    return [
      { y0: 0, y1: 0.95 * scale, hwBot: 0.95 * scale, hwTop: 0.78 * scale, rgb: base },
      { y0: 0.85 * scale, y1: 1.45 * scale, hwBot: 0.62 * scale, hwTop: 0.38 * scale, rgb: cap },
    ];
  }
  const bark: readonly [number, number, number] = [94, 66, 42];
  if (lower.includes('pine') || lower.includes('spruce') || lower.includes('fir')) {
    return [
      { y0: 0, y1: 1.7 * scale, hwBot: 0.28 * scale, hwTop: 0.24 * scale, rgb: bark },
      {
        y0: 1.3 * scale,
        y1: 3.1 * scale,
        hwBot: 1.45 * scale,
        hwTop: 0.85 * scale,
        rgb: [38, 86, 48],
      },
      {
        y0: 2.8 * scale,
        y1: 4.5 * scale,
        hwBot: 1.1 * scale,
        hwTop: 0.55 * scale,
        rgb: [46, 98, 56],
      },
      {
        y0: 4.2 * scale,
        y1: 5.7 * scale,
        hwBot: 0.65 * scale,
        hwTop: 0.14 * scale,
        rgb: [58, 114, 66],
      },
    ];
  }
  const leaf: readonly [number, number, number] = lower.includes('palm')
    ? [66, 138, 56]
    : [52, 116, 48];
  const crownHi: readonly [number, number, number] = [leaf[0] + 16, leaf[1] + 18, leaf[2] + 10];
  return [
    { y0: 0, y1: 2.5 * scale, hwBot: 0.3 * scale, hwTop: 0.26 * scale, rgb: bark },
    { y0: 2.2 * scale, y1: 4.1 * scale, hwBot: 1.45 * scale, hwTop: 1.35 * scale, rgb: leaf },
    { y0: 3.8 * scale, y1: 5.2 * scale, hwBot: 0.98 * scale, hwTop: 0.72 * scale, rgb: crownHi },
  ];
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
  const atmo = product.source.atmosphere;
  const mist = atmo.valleyMist;
  const mistBand = mist && wyBase < mist.altitude ? mist.density * 0.42 : 0;
  const fogT = Math.min(0.95, 1 - Math.exp(-dist * cam.fogDen) + mistBand);
  for (let py = yStart; py <= yEnd; py += 1) {
    const vT = (py - topProj.sy) / spanY;
    const hw = layer.hwTop + (layer.hwBot - layer.hwTop) * clamp01(vT);
    const halfPx = Math.max(1, Math.round(hw * pxPerM));
    const xStart = Math.max(0, pxCenter - halfPx);
    const xEnd = Math.min(width - 1, pxCenter + halfPx);
    const topBias = 1 - clamp01(vT) * 0.65;
    for (let px = xStart; px <= xEnd; px += 1) {
      const idx = py * width + px;
      if (dist >= depthBuf[idx]!) continue;
      const sideBias = (px - pxCenter) / Math.max(1, halfPx);
      const sunDot = clamp01(0.32 + sideBias * sunRightDot * 0.55 + topBias * cam.sunDir[1] * 0.65);
      const light = computeSurfaceLightRgb(atmo.preset, sunDot, 0.92);
      const lit: readonly [number, number, number] = [
        layer.rgb[0] * light[0],
        layer.rgb[1] * light[1],
        layer.rgb[2] * light[2],
      ];
      const finalRgb = blendFogRgb(atmo.preset, lit, cam.fogRgb, fogT);
      const off = idx * 4;
      rgba[off] = Math.max(0, Math.min(255, Math.round(finalRgb[0])));
      rgba[off + 1] = Math.max(0, Math.min(255, Math.round(finalRgb[1])));
      rgba[off + 2] = Math.max(0, Math.min(255, Math.round(finalRgb[2])));
      rgba[off + 3] = 255;
      depthBuf[idx] = dist;
    }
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
    const layers = buildPropLayers(item.inst.asset, item.inst.scale);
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
