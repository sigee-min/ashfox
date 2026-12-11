import { clamp, clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import type { LitSpriteShade } from '../../project/sprite/contract';

export interface ShadeSampleInput {
  readonly shade: LitSpriteShade;
  readonly x: number;
  readonly y: number;
  readonly lx: number;
  readonly ly: number;
  readonly bw: number;
  readonly bh: number;
  readonly sdfDist: number;
  readonly gradX: number;
  readonly gradY: number;
  readonly spineT: number;
  readonly spinePerp: number;
  readonly hasSpine: boolean;
  readonly lightVec: readonly [number, number, number];
}

export interface ShadeResult {
  readonly tone: number;
  readonly specBoost: number;
}

const norm3 = (x: number, y: number, z: number): readonly [number, number, number] => {
  const len = Math.max(1e-6, Math.hypot(x, y, z));
  return [x / len, y / len, z / len];
};

const halfVec = (l: readonly [number, number, number]): readonly [number, number, number] =>
  norm3(l[0], l[1], l[2] + 1);

const blinnSpec = (
  nx: number,
  ny: number,
  nz: number,
  l: readonly [number, number, number],
  power: number,
): number => {
  const [hx, hy, hz] = halfVec(l);
  const ndoth = Math.max(0, nx * hx + ny * hy + nz * hz);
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
  const bevelW = inp.shade.bevel_width ?? Math.max(2.5, Math.min(inp.bw, inp.bh) * 0.14);
  const { n, ridgeCatch } = bladeNormalAndRidge(inp, edgeD, bevelW);
  const [nx, ny, nz] = n;
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const spec = blinnSpec(nx, ny, nz, inp.lightVec, 24) * (0.45 + 0.35 * inp.shade.specular);
  const anisoCoord = inp.hasSpine ? inp.spineT * 18 : (inp.lx * 0.7 + inp.ly * 0.7) * 0.25;
  const anisoBand = Math.pow(Math.abs(Math.sin(anisoCoord)), 3) * 0.28;
  const edgeRim = edgeD > 0.3 && edgeD < 2.4 && nx * L0 + ny * L1 > 0.1 ? 0.36 : 0;
  const contrastScale = 0.65 + 0.28 * inp.shade.contrast;
  const tone = clamp(
    2.0 + (ndotl - 0.45) * 3.1 * contrastScale + anisoBand + edgeRim + relief,
    0,
    4,
  );
  const specBoost = clamp01(
    ridgeCatch * 0.75 + spec * (0.55 + 0.22 * inp.shade.specular) + (edgeRim > 0 ? 0.32 : 0),
  );
  return { tone, specBoost };
};

const materialSpecular = (shade: LitSpriteShade): number => 0.4 + 0.3 * shade.specular;

export const shadeGlass = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const edgeD = Math.max(0, -inp.sdfDist);
  const radHint = Math.max(4, Math.min(inp.bw, inp.bh) * 0.48);
  const depth = clamp01(edgeD / radHint);
  const rimSlope = 1 - smoothstep01(clamp01(edgeD / Math.max(4, radHint * 0.45)));
  const [nx, ny, nz] = norm3(
    inp.gradX * rimSlope * 0.88,
    inp.gradY * rimSlope * 0.88,
    Math.max(0.25, 1 - rimSlope * 0.55),
  );
  const fresnel = Math.pow(1 - nz, 1.55);
  const u = (inp.lx + 0.5) / Math.max(1, inp.bw) - 0.5;
  const v = (inp.ly + 0.5) / Math.max(1, inp.bh) - 0.5;
  const rDist = Math.hypot(u, v);
  const arcAngle = Math.atan2(v, u);
  const streak =
    Math.exp(-Math.pow((rDist - 0.33) / 0.065, 2)) *
    Math.exp(-Math.pow((arcAngle + Math.PI * 0.72) / 0.45, 2));
  const causticBounce =
    Math.exp(-Math.pow((rDist - 0.36) / 0.08, 2)) *
    Math.exp(-Math.pow((arcAngle - Math.PI * 0.28) / 0.55, 2));
  const contactDark = (v > 0.32 ? (v - 0.32) * 2.2 : 0) + (v < -0.36 ? (-0.36 - v) * 1.4 : 0);
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const interior = 1.4 + ndotl * 0.9 - (1 - depth) * 0.25;
  const contrastScale = 0.6 + 0.2 * inp.shade.contrast;
  const rawTone = interior + fresnel * 1.9 + causticBounce * 1.15 - contactDark;
  const tone = clamp(2.0 + (rawTone - 2.0) * contrastScale + relief, 0.15, 4);
  const specBoost = clamp01(
    (streak * 0.95 + fresnel * 0.42 + causticBounce * 0.32) * materialSpecular(inp.shade),
  );
  return { tone, specBoost };
};

export const shadeGem = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const u = (2 * inp.lx + 1 - inp.bw) / Math.max(1, inp.bw);
  const v = (2 * inp.ly + 1 - inp.bh) / Math.max(1, inp.bh);
  const r = Math.hypot(u, v);
  let nx = 0;
  let ny = 0;
  let nz = 1;
  if (r < 0.36) {
    [nx, ny, nz] = norm3(-0.08, -0.08, 0.99);
  } else {
    const sector = Math.floor((Math.atan2(v, u) + Math.PI) / (Math.PI / 4)) & 7;
    const fa = ((sector + 0.5) * Math.PI) / 4 - Math.PI;
    [nx, ny, nz] = norm3(Math.cos(fa) * 0.82, Math.sin(fa) * 0.82, 0.57);
  }
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const caustic = clamp01((u * L0 + v * L1) * 1.2 + 0.15) * (r > 0.2 && r < 0.8 ? 1 : 0.4);
  const spec = blinnSpec(nx, ny, nz, inp.lightVec, 48);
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
  const bevelW = inp.shade.bevel_width ?? Math.max(3, Math.min(inp.bw, inp.bh) * 0.16);
  const t = clamp01(edgeD / bevelW);
  const slope = Math.cos(t * Math.PI * 0.5);
  const [nx, ny, nz] = norm3(inp.gradX * slope * 0.86, inp.gradY * slope * 0.86, 0.52 + 0.48 * t);
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const creviceAo = edgeD < 1.8 ? (1 - edgeD / 1.8) * 0.85 : 0;
  const spec = blinnSpec(nx, ny, nz, inp.lightVec, 20) * (0.45 + 0.3 * inp.shade.specular);
  const contrastScale = 0.65 + 0.26 * inp.shade.contrast;
  const tone = clamp(2.1 + (ndotl - 0.48) * 3.0 * contrastScale - creviceAo + relief, 0.1, 4);
  const specBoost = clamp01(
    spec * (0.5 + 0.2 * inp.shade.specular) + (slope > 0.65 && ndotl > 0.7 ? 0.25 : 0),
  );
  return { tone, specBoost };
};

export const shadeUiFrame = (inp: ShadeSampleInput, relief: number): ShadeResult => {
  const [L0, L1, L2] = inp.lightVec;
  const bevelW = inp.shade.bevel_width ?? Math.max(4, Math.min(inp.bw, inp.bh) * 0.14);
  const dL = inp.lx;
  const dR = inp.bw - 1 - inp.lx;
  const dT = inp.ly;
  const dB = inp.bh - 1 - inp.ly;
  const dMin = Math.min(dL, dR, dT, dB);
  if (dMin >= bevelW) return { tone: 2.0, specBoost: 0 };
  const groove = dMin >= bevelW - 2.2 ? 0.85 : 0;
  const rimEdge = dMin < 2.0 ? 0.55 : 0.28;
  let nx = 0;
  let ny = 0;
  if (dL === dMin) nx = -rimEdge;
  else if (dR === dMin) nx = rimEdge;
  if (dT === dMin) ny = -rimEdge;
  else if (dB === dMin) ny = rimEdge;
  const [fnx, fny, fnz] = norm3(nx, ny, 0.78);
  const ndotl = fnx * L0 + fny * L1 + fnz * L2;
  const contrastScale = 0.6 + 0.2 * inp.shade.contrast;
  const tone = clamp(2.05 + ((ndotl - 0.45) * 2.4 - groove) * contrastScale + relief, 0.25, 3.85);
  const specBoost = dMin < 1.6 && ndotl > 0.7 ? 0.28 * materialSpecular(inp.shade) : 0;
  return { tone, specBoost };
};
