import type { WorldCompiledBridge } from '../../../../compiler/world/contract';
import {
  emitBoxPrism,
  metricUv,
  pushQuadWithNormal,
  type BridgeBasis,
  type Pt3,
} from './worldBridgeArch';
import type { TerrainMeshBuffers } from './worldBuffer';
import { aoQuadUv1 } from './worldTerrainAo';

const DECK_SEG_M = 1.0;
const PARAPET_W = 0.36;
const PARAPET_H = 0.54;
const PIER_LEN_M = 1.0;

/** Emits top roadway deck quads and (optionally) underside soffit quads for one span segment. */
export const emitDeckTopAndSoffit = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: Pt3,
  e: Pt3,
  width: number,
  segLen: number,
  slope: number,
  includeSoffit: boolean,
): void => {
  const nLen = Math.hypot(slope, 1);
  const topN: Pt3 = [(-b.dx * slope) / nLen, 1 / nLen, (-b.dz * slope) / nLen];
  const botN: Pt3 = [-topN[0], -topN[1], -topN[2]];
  const wSegs = includeSoffit ? Math.max(1, Math.ceil(width / DECK_SEG_M)) : 1;
  const uv = metricUv(segLen, width / wSegs);
  const topUv1 = aoQuadUv1(0.94, 0.94, 0.94, 0.94, b.layers.deck);
  const botUv1 = aoQuadUv1(0.62, 0.62, 0.62, 0.62, b.layers.masonry);
  for (let w = 0; w < wSegs; w += 1) {
    const [s0, s1] = [(w / wSegs) * 2 - 1, ((w + 1) / wSegs) * 2 - 1];
    const [p0x, p0z, p1x, p1z] = [b.px * s0, b.pz * s0, b.px * s1, b.pz * s1];
    pushQuadWithNormal(
      buf,
      [a[0] + p0x, a[1], a[2] + p0z],
      [a[0] + p1x, a[1], a[2] + p1z],
      [e[0] + p1x, e[1], e[2] + p1z],
      [e[0] + p0x, e[1], e[2] + p0z],
      topN,
      uv,
      topUv1,
    );
    if (!includeSoffit) continue;
    const [ya, ye] = [a[1] - b.thick, e[1] - b.thick];
    pushQuadWithNormal(
      buf,
      [a[0] + p1x, ya, a[2] + p1z],
      [a[0] + p0x, ya, a[2] + p0z],
      [e[0] + p0x, ye, e[2] + p0z],
      [e[0] + p1x, ye, e[2] + p1z],
      botN,
      uv,
      botUv1,
    );
  }
};

const emitParapetWalls = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: Pt3,
  e: Pt3,
  side: 1 | -1,
  ox: number,
  oz: number,
  ix: number,
  iz: number,
  segLen: number,
  emitSkirt: boolean,
): void => {
  const outN: Pt3 = [b.nx * side, 0, b.nz * side];
  const inN: Pt3 = [-outN[0], 0, -outN[2]];
  const [p, q] = side > 0 ? [a, e] : [e, a];
  const [ip, iq] = side > 0 ? [e, a] : [a, e];
  const parUv = metricUv(segLen, PARAPET_H);
  if (emitSkirt) {
    pushQuadWithNormal(
      buf,
      [p[0] + ox, p[1] - b.thick, p[2] + oz],
      [q[0] + ox, q[1] - b.thick, q[2] + oz],
      [q[0] + ox, q[1], q[2] + oz],
      [p[0] + ox, p[1], p[2] + oz],
      outN,
      metricUv(segLen, b.thick),
      aoQuadUv1(0.76, 0.76, 0.88, 0.88, b.layers.masonry),
    );
  }
  pushQuadWithNormal(
    buf,
    [p[0] + ox, p[1], p[2] + oz],
    [q[0] + ox, q[1], q[2] + oz],
    [q[0] + ox, q[1] + PARAPET_H, q[2] + oz],
    [p[0] + ox, p[1] + PARAPET_H, p[2] + oz],
    outN,
    parUv,
    aoQuadUv1(0.88, 0.88, 0.96, 0.96, b.layers.masonry),
  );
  pushQuadWithNormal(
    buf,
    [ip[0] + ix, ip[1], ip[2] + iz],
    [iq[0] + ix, iq[1], iq[2] + iz],
    [iq[0] + ix, iq[1] + PARAPET_H, iq[2] + iz],
    [ip[0] + ix, ip[1] + PARAPET_H, ip[2] + iz],
    inN,
    parUv,
    aoQuadUv1(0.82, 0.82, 0.94, 0.94, b.layers.masonry),
  );
};

/** Emits stone/concrete bridge parapet side walls and top coping. */
export const emitParapetSide = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: Pt3,
  e: Pt3,
  side: 1 | -1,
  halfW: number,
  segLen: number,
  slope: number,
  emitSkirt: boolean,
): void => {
  const [ox, oz] = [b.px * side, b.pz * side];
  const innerFrac = Math.max(0.2, 1 - PARAPET_W / Math.max(0.5, halfW));
  const [ix, iz] = [ox * innerFrac, oz * innerFrac];
  emitParapetWalls(buf, b, a, e, side, ox, oz, ix, iz, segLen, emitSkirt);
  const nLen = Math.hypot(slope, 1);
  const topN: Pt3 = [(-b.dx * slope) / nLen, 1 / nLen, (-b.dz * slope) / nLen];
  const [ax0, az0, ax1, az1] = side > 0 ? [ix, iz, ox, oz] : [ox, oz, ix, iz];
  pushQuadWithNormal(
    buf,
    [a[0] + ax0, a[1] + PARAPET_H, a[2] + az0],
    [a[0] + ax1, a[1] + PARAPET_H, a[2] + az1],
    [e[0] + ax1, e[1] + PARAPET_H, e[2] + az1],
    [e[0] + ax0, e[1] + PARAPET_H, e[2] + az0],
    topN,
    metricUv(segLen, PARAPET_W),
    aoQuadUv1(0.96, 0.96, 0.96, 0.96, b.layers.trim),
  );
};

/** Emits deck end cap and optional masonry parapet end caps. */
export const emitEndCap = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  pt: Pt3,
  halfW: number,
  endSign: -1 | 1,
  hasMasonryParapet: boolean,
): void => {
  const n: Pt3 = [b.dx * endSign, 0, b.dz * endSign];
  const innerFrac = Math.max(0.2, 1 - PARAPET_W / Math.max(0.5, halfW));
  const [px, pz] = [-b.px * endSign, -b.pz * endSign];
  pushQuadWithNormal(
    buf,
    [pt[0] - px, pt[1] - b.thick, pt[2] - pz],
    [pt[0] + px, pt[1] - b.thick, pt[2] + pz],
    [pt[0] + px, pt[1], pt[2] + pz],
    [pt[0] - px, pt[1], pt[2] - pz],
    n,
    metricUv(halfW * 2, b.thick),
    aoQuadUv1(0.76, 0.76, 0.88, 0.88, b.layers.masonry),
  );
  if (!hasMasonryParapet) return;
  for (const side of [-1, 1] as const) {
    const [ox, oz] = [b.px * side, b.pz * side];
    const [ix, iz] = [ox * innerFrac, oz * innerFrac];
    const [pAx, pAz, pBx, pBz] = side * endSign > 0 ? [ox, oz, ix, iz] : [ix, iz, ox, oz];
    pushQuadWithNormal(
      buf,
      [pt[0] + pAx, pt[1], pt[2] + pAz],
      [pt[0] + pBx, pt[1], pt[2] + pBz],
      [pt[0] + pBx, pt[1] + PARAPET_H, pt[2] + pBz],
      [pt[0] + pAx, pt[1] + PARAPET_H, pt[2] + pAz],
      n,
      metricUv(PARAPET_W, PARAPET_H),
      aoQuadUv1(0.88, 0.88, 0.96, 0.96, b.layers.masonry),
    );
  }
};

/** Emits timber trestle bent posts, cap beam, and masonry stone footings. */
export const emitTimberBent = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  cx: number,
  cz: number,
  halfW: number,
  bedY: number,
  topY: number,
): void => {
  if (topY <= bedY + 0.1) return;
  const footTop = Math.min(topY - 0.3, bedY + 1.0);
  emitBoxPrism(
    buf,
    cx,
    cz,
    b.dx,
    b.dz,
    0.45,
    Math.max(0.5, halfW - 0.1),
    bedY,
    footTop,
    b.layers.footing,
    0.62,
    0.82,
  );
  emitBoxPrism(
    buf,
    cx,
    cz,
    b.dx,
    b.dz,
    0.28,
    halfW - 0.08,
    topY - 0.35,
    topY + 0.04,
    b.layers.trim,
    0.78,
    0.9,
  );
  for (const side of [-1, 1] as const) {
    const [px, pz] = [
      cx + b.nx * Math.max(0.3, halfW - 0.38) * side,
      cz + b.nz * Math.max(0.3, halfW - 0.38) * side,
    ];
    emitBoxPrism(
      buf,
      px,
      pz,
      b.dx,
      b.dz,
      0.2,
      0.2,
      footTop - 0.05,
      topY - 0.3,
      b.layers.trim,
      0.7,
      0.88,
    );
  }
};

const emitParapetPosts = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  cx: number,
  cz: number,
  halfW: number,
  topY: number,
): void => {
  const postBot = topY + b.thick;
  const postTop = postBot + PARAPET_H + 0.16;
  const off = halfW - PARAPET_W * 0.5;
  for (const side of [-1, 1] as const) {
    emitBoxPrism(
      buf,
      cx + b.nx * off * side,
      cz + b.nz * off * side,
      b.dx,
      b.dz,
      0.26,
      0.26,
      postBot,
      postTop,
      b.layers.trim,
      0.86,
      0.96,
    );
  }
};

/** Emits stepped masonry pier, pedestal footing, and coping posts. */
export const emitMasonrySupport = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  cx: number,
  cz: number,
  halfW: number,
  bedY: number,
  topY: number,
  isMid: boolean,
  style: WorldCompiledBridge['style'],
): void => {
  if (topY <= bedY + 0.1) return;
  const midHalfW = style === 'girder' ? Math.max(0.45, halfW * 0.46) : Math.max(0.55, halfW - 0.15);
  const pierHalfW = isMid ? midHalfW : halfW + 0.25;
  const pierHalfL = isMid ? PIER_LEN_M * 0.5 : 0.85;
  const footTop = Math.min(topY - 0.2, bedY + 1.1);
  emitBoxPrism(
    buf,
    cx,
    cz,
    b.dx,
    b.dz,
    pierHalfL + 0.22,
    pierHalfW + 0.22,
    bedY,
    footTop,
    b.layers.footing,
    0.6,
    0.82,
  );
  emitBoxPrism(
    buf,
    cx,
    cz,
    b.dx,
    b.dz,
    pierHalfL,
    pierHalfW,
    footTop - 0.05,
    topY + 0.06,
    b.layers.masonry,
    0.7,
    0.88,
  );
  emitParapetPosts(buf, b, cx, cz, halfW, topY);
};
