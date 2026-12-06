import type { WorldCompiledBridge, WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { aoQuadUv1 } from './worldTerrainAo';

export interface BridgeLayers {
  readonly deck: number;
  readonly masonry: number;
  readonly trim: number;
  readonly footing: number;
}

export interface BridgeBasis {
  readonly cx: number;
  readonly cz: number;
  readonly dx: number;
  readonly dz: number;
  readonly nx: number;
  readonly nz: number;
  readonly px: number;
  readonly pz: number;
  readonly thick: number;
  readonly layers: BridgeLayers;
}

export type Pt3 = readonly [number, number, number];

/** 1m-metric UVs aligned to the world terrain Texture2DArray texel density. */
export const metricUv = (uM: number, vM: number): readonly number[] => [0, 0, 0, vM, uM, vM, uM, 0];

/** Pushes a quad whose triangle winding is guaranteed to match `n`. */
export const pushQuadWithNormal = (
  buf: TerrainMeshBuffers,
  p0: Pt3,
  p1: Pt3,
  p2: Pt3,
  p3: Pt3,
  n: Pt3,
  uv: readonly number[],
  uv1: readonly number[],
): void => {
  const [e1x, e1y, e1z] = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const [e2x, e2y, e2z] = [p3[0] - p0[0], p3[1] - p0[1], p3[2] - p0[2]];
  const cx = e1y * e2z - e1z * e2y;
  const cy = e1z * e2x - e1x * e2z;
  const cz = e1x * e2y - e1y * e2x;
  if (cx * n[0] + cy * n[1] + cz * n[2] < 0) {
    const flipUv = [uv[0]!, uv[1]!, uv[6]!, uv[7]!, uv[4]!, uv[5]!, uv[2]!, uv[3]!];
    const flipUv1 = [uv1[0]!, uv1[1]!, uv1[6]!, uv1[7]!, uv1[4]!, uv1[5]!, uv1[2]!, uv1[3]!];
    pushTerrainQuad(buf, [...p0, ...p3, ...p2, ...p1], n, flipUv, flipUv1);
    return;
  }
  pushTerrainQuad(buf, [...p0, ...p1, ...p2, ...p3], n, uv, uv1);
};

interface PrismCorners {
  readonly c00x: number;
  readonly c00z: number;
  readonly c10x: number;
  readonly c10z: number;
  readonly c11x: number;
  readonly c11z: number;
  readonly c01x: number;
  readonly c01z: number;
}

const emitPrismSides = (
  buf: TerrainMeshBuffers,
  c: PrismCorners,
  dx: number,
  dz: number,
  nx: number,
  nz: number,
  halfL: number,
  halfW: number,
  yBot: number,
  yTop: number,
  layer: number,
  aoBot: number,
  aoTop: number,
): void => {
  const h = yTop - yBot;
  const wallUv1 = aoQuadUv1(aoBot, aoBot, aoTop, aoTop, layer);
  const wUv = metricUv(halfW * 2, h);
  const lUv = metricUv(halfL * 2, h);
  pushQuadWithNormal(
    buf,
    [c.c00x, yBot, c.c00z],
    [c.c01x, yBot, c.c01z],
    [c.c01x, yTop, c.c01z],
    [c.c00x, yTop, c.c00z],
    [-dx, 0, -dz],
    wUv,
    wallUv1,
  );
  pushQuadWithNormal(
    buf,
    [c.c11x, yBot, c.c11z],
    [c.c10x, yBot, c.c10z],
    [c.c10x, yTop, c.c10z],
    [c.c11x, yTop, c.c11z],
    [dx, 0, dz],
    wUv,
    wallUv1,
  );
  pushQuadWithNormal(
    buf,
    [c.c10x, yBot, c.c10z],
    [c.c00x, yBot, c.c00z],
    [c.c00x, yTop, c.c00z],
    [c.c10x, yTop, c.c10z],
    [-nx, 0, -nz],
    lUv,
    wallUv1,
  );
  pushQuadWithNormal(
    buf,
    [c.c01x, yBot, c.c01z],
    [c.c11x, yBot, c.c11z],
    [c.c11x, yTop, c.c11z],
    [c.c01x, yTop, c.c01z],
    [nx, 0, nz],
    lUv,
    wallUv1,
  );
};

/** Emits a solid bridge-oriented rectangular masonry or timber prism. */
export const emitBoxPrism = (
  buf: TerrainMeshBuffers,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
  halfL: number,
  halfW: number,
  yBot: number,
  yTop: number,
  layer: number,
  aoBot = 0.68,
  aoTop = 0.92,
): void => {
  if (yTop <= yBot + 0.04) return;
  const [nx, nz] = [-dz, dx];
  const [fx, fz] = [dx * halfL, dz * halfL];
  const [wx, wz] = [nx * halfW, nz * halfW];
  const c: PrismCorners = {
    c00x: cx - fx - wx,
    c00z: cz - fz - wz,
    c10x: cx + fx - wx,
    c10z: cz + fz - wz,
    c11x: cx + fx + wx,
    c11z: cz + fz + wz,
    c01x: cx - fx + wx,
    c01z: cz - fz + wz,
  };
  emitPrismSides(buf, c, dx, dz, nx, nz, halfL, halfW, yBot, yTop, layer, aoBot, aoTop);
  const capUv = metricUv(halfW * 2, halfL * 2);
  pushQuadWithNormal(
    buf,
    [c.c00x, yTop, c.c00z],
    [c.c01x, yTop, c.c01z],
    [c.c11x, yTop, c.c11z],
    [c.c10x, yTop, c.c10z],
    [0, 1, 0],
    capUv,
    aoQuadUv1(aoTop, aoTop, aoTop, aoTop, layer),
  );
  pushQuadWithNormal(
    buf,
    [c.c01x, yBot, c.c01z],
    [c.c00x, yBot, c.c00z],
    [c.c10x, yBot, c.c10z],
    [c.c11x, yBot, c.c11z],
    [0, -1, 0],
    capUv,
    aoQuadUv1(aoBot, aoBot, aoBot, aoBot, layer),
  );
};

/** Number of arch bays for a masonry arch bridge span. */
export const archBayCount = (span: number): number => (span >= 28 ? 3 : span >= 16 ? 2 : 1);

/** Vertical arch intrados depth below `deckY` at normalized span parameter `t in [0, 1]`. */
export const archSoffitDropAt = (span: number, baseThick: number, t: number): number => {
  const bays = archBayCount(span);
  const local = (t - 0.06) / 0.88;
  if (local <= 0 || local >= 1) return baseThick + 1.5;
  const phase = (local * bays) % 1;
  const u = Math.min(1, Math.max(-1, (phase - 0.5) * 2));
  const rise = Math.min(2.2, Math.max(1.0, span / (bays * 4.5)));
  return baseThick + rise * u * u;
};

const emitArchSoffit = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: Pt3,
  e: Pt3,
  botA: number,
  botE: number,
  width: number,
  soffitLen: number,
): void => {
  const slopeSoffit = (botE - botA) / Math.max(0.01, Math.hypot(e[0] - a[0], e[2] - a[2]));
  const sLen = Math.hypot(slopeSoffit, 1);
  const soffitN: Pt3 = [(b.dx * slopeSoffit) / sLen, -1 / sLen, (b.dz * slopeSoffit) / sLen];
  const wSegs = Math.max(1, Math.ceil(width));
  const sUv = metricUv(soffitLen, width / wSegs);
  const sUv1 = aoQuadUv1(0.56, 0.56, 0.56, 0.56, b.layers.masonry);
  for (let w = 0; w < wSegs; w += 1) {
    const [s0, s1] = [(w / wSegs) * 2 - 1, ((w + 1) / wSegs) * 2 - 1];
    pushQuadWithNormal(
      buf,
      [a[0] + b.px * s1, botA, a[2] + b.pz * s1],
      [a[0] + b.px * s0, botA, a[2] + b.pz * s0],
      [e[0] + b.px * s0, botE, e[2] + b.pz * s0],
      [e[0] + b.px * s1, botE, e[2] + b.pz * s1],
      soffitN,
      sUv,
      sUv1,
    );
  }
};

/** Emits arch intrados soffit, curved masonry spandrel faces, and voussoir ribs. */
export const emitArchSegmentWalls = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: Pt3,
  e: Pt3,
  dropA: number,
  dropE: number,
  width: number,
  segLen: number,
): void => {
  const halfW = width * 0.5;
  const [botA, botE] = [a[1] - dropA, e[1] - dropE];
  const soffitLen = Math.hypot(segLen, botE - botA);
  emitArchSoffit(buf, b, a, e, botA, botE, width, soffitLen);
  const spUv = metricUv(segLen, (dropA + dropE) * 0.5);
  const spUv1 = aoQuadUv1(0.7, 0.7, 0.88, 0.88, b.layers.masonry);
  const ribUv = metricUv(soffitLen, 0.28);
  const ribUv1 = aoQuadUv1(0.84, 0.84, 0.94, 0.94, b.layers.trim);
  for (const side of [-1, 1] as const) {
    const [ox, oz] = [b.nx * halfW * side, b.nz * halfW * side];
    const [vx, vz] = [b.nx * (halfW + 0.08) * side, b.nz * (halfW + 0.08) * side];
    const outN: Pt3 = [b.nx * side, 0, b.nz * side];
    const [p, q] = side > 0 ? [a, e] : [e, a];
    const [bP, bQ] = side > 0 ? [botA, botE] : [botE, botA];
    pushQuadWithNormal(
      buf,
      [p[0] + ox, bP, p[2] + oz],
      [q[0] + ox, bQ, q[2] + oz],
      [q[0] + ox, q[1], q[2] + oz],
      [p[0] + ox, p[1], p[2] + oz],
      outN,
      spUv,
      spUv1,
    );
    pushQuadWithNormal(
      buf,
      [p[0] + vx, bP, p[2] + vz],
      [q[0] + vx, bQ, q[2] + vz],
      [q[0] + vx, bQ + 0.28, q[2] + vz],
      [p[0] + vx, bP + 0.28, p[2] + vz],
      outN,
      ribUv,
      ribUv1,
    );
  }
};

/** Emits open timber curb stringers, handrail beams, and balustrade posts per segment. */
export const emitTimberBalustradeSegment = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: Pt3,
  e: Pt3,
  halfW: number,
  segLen: number,
  emitPost: boolean,
): void => {
  const railOff = Math.max(0.4, halfW - 0.14);
  const [mx, my, mz] = [(a[0] + e[0]) * 0.5, (a[1] + e[1]) * 0.5, (a[2] + e[2]) * 0.5];
  for (const side of [-1, 1] as const) {
    const [rx, rz] = [mx + b.nx * railOff * side, mz + b.nz * railOff * side];
    emitBoxPrism(
      buf,
      rx,
      rz,
      b.dx,
      b.dz,
      segLen * 0.5,
      0.14,
      my - b.thick,
      my + 0.16,
      b.layers.trim,
      0.72,
      0.94,
    );
    emitBoxPrism(
      buf,
      rx,
      rz,
      b.dx,
      b.dz,
      segLen * 0.5,
      0.09,
      my + 0.58,
      my + 0.72,
      b.layers.trim,
      0.86,
      0.96,
    );
    if (emitPost)
      emitBoxPrism(buf, rx, rz, b.dx, b.dz, 0.12, 0.12, my, my + 0.8, b.layers.trim, 0.82, 0.95);
  }
};

const emitApronSurface = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: Pt3,
  e: Pt3,
  width: number,
  halfW: number,
  rampLen: number,
): void => {
  const slope = (e[1] - a[1]) / rampLen;
  const nLen = Math.hypot(slope, 1);
  const topN: Pt3 = [(-b.dx * slope) / nLen, 1 / nLen, (-b.dz * slope) / nLen];
  const wSegs = Math.max(1, Math.ceil(width));
  const uv = metricUv(rampLen, width / wSegs);
  const uv1 = aoQuadUv1(0.92, 0.92, 0.94, 0.94, b.layers.deck);
  for (let w = 0; w < wSegs; w += 1) {
    const [s0, s1] = [(w / wSegs) * 2 - 1, ((w + 1) / wSegs) * 2 - 1];
    const [p0x, p0z, p1x, p1z] = [
      b.nx * halfW * s0,
      b.nz * halfW * s0,
      b.nx * halfW * s1,
      b.nz * halfW * s1,
    ];
    pushQuadWithNormal(
      buf,
      [a[0] + p0x, a[1], a[2] + p0z],
      [a[0] + p1x, a[1], a[2] + p1z],
      [e[0] + p1x, e[1], e[2] + p1z],
      [e[0] + p0x, e[1], e[2] + p0z],
      topN,
      uv,
      uv1,
    );
  }
};

/** Emits a flush graded approach ramp apron blending deck end smoothly into terrain road. */
export const emitApproachApron = (
  bridge: WorldCompiledBridge,
  b: BridgeBasis,
  buf: TerrainMeshBuffers,
  endSign: -1 | 1,
  endPt: Pt3,
  halfW: number,
  product: WorldProduct,
): void => {
  const rampLen = 1.6;
  const [outX, outZ] = [endPt[0] + b.dx * endSign * rampLen, endPt[2] + b.dz * endSign * rampLen];
  const hf = product.heightfield;
  const outGroundY = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, outX, outZ);
  const outerY = Math.max(outGroundY + 0.02, endPt[1] - 0.35);
  const [a, e] =
    endSign < 0
      ? ([[outX, outerY, outZ], endPt] as const)
      : ([endPt, [outX, outerY, outZ]] as const);
  emitApronSurface(buf, b, a, e, bridge.width, halfW, rampLen);
  const [wingX, wingZ] = [endPt[0] + b.dx * endSign * 0.7, endPt[2] + b.dz * endSign * 0.7];
  emitBoxPrism(
    buf,
    wingX,
    wingZ,
    b.dx,
    b.dz,
    0.75,
    halfW + 0.35,
    Math.min(outerY, endPt[1]) - 1.2,
    endPt[1] - 0.04,
    b.layers.footing,
    0.65,
    0.84,
  );
};
