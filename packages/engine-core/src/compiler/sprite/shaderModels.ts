import { clamp, clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import type { LitSpriteShade } from '../../project/sprite/contract';

export interface ShadeSampleInput {
  readonly shade: LitSpriteShade;
  readonly x: number;
  readonly y: number;
  readonly lx: number;
  readonly ly: number;
  readonly sdfDist: number;
  readonly gradX: number;
  readonly gradY: number;
  readonly spineT: number;
  readonly spinePerp: number;
  readonly hasSpine: boolean;
  readonly lightVec: readonly [number, number, number];
  readonly halfVec: readonly [number, number, number];
}

export interface ShadeResult {
  readonly tone: number;
  readonly specBoost: number;
}

export const norm3 = (x: number, y: number, z: number): readonly [number, number, number] => {
  const len = Math.max(1e-6, Math.hypot(x, y, z));
  return [x / len, y / len, z / len];
};

export const blinnSpec = (
  nx: number,
  ny: number,
  nz: number,
  h: readonly [number, number, number],
  power: number,
): number => {
  const ndoth = Math.max(0, nx * h[0] + ny * h[1] + nz * h[2]);
  return Math.pow(ndoth, power);
};

const bladeNormalAndRidge = (
  inp: ShadeSampleInput,
  edgeD: number,
  bevelW: number,
): { readonly n: readonly [number, number, number]; readonly ridgeCatch: number } => {
  const ridgeWidth = Math.max(0.5, bevelW * 0.3);
  if (inp.hasSpine) {
    const side = inp.spinePerp >= 0 ? 1 : -1;
    const ridgeBand = Math.exp(-Math.pow(inp.spinePerp / ridgeWidth, 2));
    const ax = inp.shade.axis ? inp.shade.axis[1][0] - inp.shade.axis[0][0] : 1;
    const ay = inp.shade.axis ? inp.shade.axis[1][1] - inp.shade.axis[0][1] : -1;
    const aLen = Math.max(1e-5, Math.hypot(ax, ay));
    const px = -ay / aLen;
    const py = ax / aLen;
    return { n: norm3(px * side * 0.78, py * side * 0.78, 0.62), ridgeCatch: ridgeBand * 0.65 };
  }
  if (inp.shade.axis) {
    const [a, b] = inp.shade.axis;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.max(1e-5, Math.hypot(dx, dy));
    const px = -dy / len;
    const py = dx / len;
    const d = (inp.x + 0.5 - a[0]) * px + (inp.y + 0.5 - a[1]) * py;
    const side = clamp(d / ridgeWidth, -1, 1);
    return {
      n: norm3(px * side * 0.74, py * side * 0.74, 0.66),
      ridgeCatch: Math.exp(-Math.pow(d / ridgeWidth, 2)) * 0.55,
    };
  }
  const slope = 1 - smoothstep01(clamp01(edgeD / bevelW));
  return {
    n: norm3(inp.gradX * slope * 0.8, inp.gradY * slope * 0.8, 0.62 + 0.38 * (1 - slope)),
    ridgeCatch: 0,
  };
};

export const shadeMetalOrBlade = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const edgeD = Math.max(0, -inp.sdfDist);
  const bevelW = inp.shade.bevel_width ?? 4;
  const { n, ridgeCatch } = bladeNormalAndRidge(inp, edgeD, bevelW);
  const [nx, ny, nz] = n;
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const spec = blinnSpec(nx, ny, nz, inp.halfVec, 24) * (0.45 + 0.35 * inp.shade.specular);
  const anisoCoord = inp.hasSpine ? inp.spineT * 18 : (inp.lx * 0.7 + inp.ly * 0.7) * 0.25;
  const anisoBand = Math.pow(Math.abs(Math.sin(anisoCoord)), 3) * 0.28;
  const contrastScale = 0.65 + 0.28 * inp.shade.contrast;
  const tone = clamp(2.0 + (ndotl - 0.45) * 3.1 * contrastScale + anisoBand + relief, 0, 4);
  const specBoost = clamp01(ridgeCatch * 0.75 + spec * (0.55 + 0.22 * inp.shade.specular));
  return { tone, specBoost };
};

const materialSpecular = (shade: LitSpriteShade): number => 0.4 + 0.3 * shade.specular;

export const shadeGlass = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const edgeD = Math.max(0, -inp.sdfDist);
  const depth = 1 - Math.exp(-edgeD / 10);
  const slope = 1 - depth;
  const [nx, ny, nz] = norm3(inp.gradX * slope, inp.gradY * slope, 1 - 0.55 * slope);
  const fresnel = Math.pow(1 - nz, 1.55);
  const streak = blinnSpec(nx, ny, nz, inp.halfVec, 32);
  const causticBounce = Math.max(0, -nx * L0 - ny * L1) * fresnel;
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const interior = 1.4 + ndotl * 0.9 - (1 - depth) * 0.25;
  const contrastScale = 0.6 + 0.2 * inp.shade.contrast;
  const rawTone = interior + fresnel * 1.9 + causticBounce * 1.15;
  const tone = clamp(2.0 + (rawTone - 2.0) * contrastScale + relief, 0.15, 4);
  const specBoost = clamp01(
    (streak * 0.95 + fresnel * 0.42 + causticBounce * 0.32) * materialSpecular(inp.shade),
  );
  return { tone, specBoost };
};

export const shadeGem = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const r = Math.exp(Math.min(0, inp.sdfDist) / 8);
  const u = inp.gradX * r,
    v = inp.gradY * r;
  const angle = (Math.round((Math.atan2(v, u) * 4) / Math.PI) * Math.PI) / 4;
  const [nx, ny, nz] = r < 0.36 ? norm3(0, 0, 1) : norm3(Math.cos(angle), Math.sin(angle), 0.7);
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const caustic = clamp01((u * L0 + v * L1) * 1.2 + 0.15) * (r > 0.2 && r < 0.8 ? 1 : 0.4);
  const spec = blinnSpec(nx, ny, nz, inp.halfVec, 48);
  const glint = Math.exp(-Math.pow((u + 0.28) / 0.08, 2) - Math.pow((v + 0.28) / 0.08, 2));
  const contrastScale = 0.55 + 0.15 * inp.shade.contrast;
  const tone = clamp(1.9 + ((ndotl - 0.4) * 2.9 + caustic * 1.35) * contrastScale + relief, 0.2, 4);
  const specBoost = clamp01(
    (spec * 0.85 + glint * 0.92 + caustic * 0.25) * materialSpecular(inp.shade),
  );
  return { tone, specBoost };
};

export const shadeEmboss = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const edgeD = Math.max(0, -inp.sdfDist);
  const bevelW = inp.shade.bevel_width ?? 4;
  const t = clamp01(edgeD / bevelW);
  const slope = Math.cos(t * Math.PI * 0.5);
  const [nx, ny, nz] = norm3(inp.gradX * slope * 0.86, inp.gradY * slope * 0.86, 0.52 + 0.48 * t);
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const spec = blinnSpec(nx, ny, nz, inp.halfVec, 20) * (0.45 + 0.3 * inp.shade.specular);
  const contrastScale = 0.65 + 0.26 * inp.shade.contrast;
  const tone = clamp(2.1 + (ndotl - 0.48) * 3.0 * contrastScale + relief, 0.1, 4);
  const specBoost = clamp01(
    spec * (0.5 + 0.2 * inp.shade.specular) + (slope > 0.65 && ndotl > 0.7 ? 0.25 : 0),
  );
  return { tone, specBoost };
};

export const shadeUiFrame = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const bevelW = inp.shade.bevel_width ?? 4;
  const dMin = Math.max(0, -inp.sdfDist);
  if (dMin >= bevelW) return { tone: 2, specBoost: 0 };
  const groove = dMin >= bevelW - 2.2 ? 0.85 : 0;
  const slope = 1 - smoothstep01(dMin / bevelW);
  const [fnx, fny, fnz] = norm3(inp.gradX * slope, inp.gradY * slope, 0.78);
  const ndotl = fnx * L0 + fny * L1 + fnz * L2;
  const contrastScale = 0.6 + 0.2 * inp.shade.contrast;
  const tone = clamp(2.05 + ((ndotl - 0.45) * 2.4 - groove) * contrastScale + relief, 0.25, 3.85);
  const specBoost = dMin < 1.6 && ndotl > 0.7 ? 0.28 * materialSpecular(inp.shade) : 0;
  return { tone, specBoost };
};
