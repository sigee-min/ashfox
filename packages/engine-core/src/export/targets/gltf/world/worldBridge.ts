import type { WorldCompiledBridge, WorldProduct } from '../../../../compiler/world/contract';
import { bridgeDeckHeightAt } from '../../../../compiler/world/bridgeDeck';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { atlasTileUvRect } from './worldAtlas';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { aoQuadUv1 } from './worldTerrainAo';

const DECK_SEG_M = 1.0;
const PARAPET_W = 0.35;
const PARAPET_H = 0.52;
const PIER_LEN_M = 0.9;

interface BridgeBasis {
  readonly cx: number;
  readonly cz: number;
  readonly dx: number;
  readonly dz: number;
  readonly px: number;
  readonly pz: number;
  readonly thick: number;
  readonly rect: readonly [number, number, number, number];
}

const tileUv = (
  rect: readonly [number, number, number, number],
  uScale: number,
  vScale: number,
) => {
  const [u0, v0, u1, v1] = rect;
  const ub = u0 + (u1 - u0) * Math.min(1, Math.max(0.05, uScale));
  const vb = v0 + (v1 - v0) * Math.min(1, Math.max(0.05, vScale));
  return [u0, v0, u0, vb, ub, vb, ub, v0];
};

const inBounds = (mx: number, mz: number, ox: number, oz: number, spanM: number): boolean =>
  mx >= ox && mx < ox + spanM && mz >= oz && mz < oz + spanM;

const deckPointAt = (
  bridge: WorldCompiledBridge,
  b: BridgeBasis,
  t: number,
): readonly [number, number, number] => {
  const along = (t - 0.5) * bridge.span;
  const x = b.cx + b.dx * along;
  const z = b.cz + b.dz * along;
  return [x, bridgeDeckHeightAt(bridge, x, z), z];
};

const pushSpanQuad = (
  buf: TerrainMeshBuffers,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  p3: readonly [number, number, number],
  n: readonly [number, number, number],
  uv: readonly number[],
  uv1: readonly number[],
): void => pushTerrainQuad(buf, [...p0, ...p1, ...p2, ...p3], n, uv, uv1);

const emitDeckTopAndSoffit = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: readonly [number, number, number],
  e: readonly [number, number, number],
  width: number,
  segLen: number,
  slope: number,
  includeSoffit: boolean,
): void => {
  const nLen = Math.hypot(slope, 1);
  const topN = [(-b.dx * slope) / nLen, 1 / nLen, (-b.dz * slope) / nLen] as const;
  const botN = [-topN[0], -topN[1], -topN[2]] as const;
  const wSegs = includeSoffit ? Math.max(1, Math.ceil(width / DECK_SEG_M)) : 1;
  const uv = tileUv(b.rect, segLen, width / wSegs);
  const topUv1 = aoQuadUv1(0.94);
  const botUv1 = aoQuadUv1(0.62);
  for (let w = 0; w < wSegs; w += 1) {
    const [s0, s1] = [(w / wSegs) * 2 - 1, ((w + 1) / wSegs) * 2 - 1];
    const [p0x, p0z, p1x, p1z] = [b.px * s0, b.pz * s0, b.px * s1, b.pz * s1];
    pushSpanQuad(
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
    pushSpanQuad(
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

const emitParapetQuad = (
  buf: TerrainMeshBuffers,
  p: readonly [number, number, number],
  q: readonly [number, number, number],
  ox: number,
  oz: number,
  dyLo: number,
  dyHi: number,
  n: readonly [number, number, number],
  uv: readonly number[],
  uv1: readonly number[],
): void =>
  pushSpanQuad(
    buf,
    [p[0] + ox, p[1] + dyLo, p[2] + oz],
    [q[0] + ox, q[1] + dyLo, q[2] + oz],
    [q[0] + ox, q[1] + dyHi, q[2] + oz],
    [p[0] + ox, p[1] + dyHi, p[2] + oz],
    n,
    uv,
    uv1,
  );

const emitParapetSide = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  a: readonly [number, number, number],
  e: readonly [number, number, number],
  side: 1 | -1,
  halfW: number,
  segLen: number,
  slope: number,
): void => {
  const [ox, oz] = [b.px * side, b.pz * side];
  const innerFrac = Math.max(0.2, 1 - PARAPET_W / Math.max(0.5, halfW));
  const [ix, iz] = [ox * innerFrac, oz * innerFrac];
  const outN = [-b.dz * side, 0, b.dx * side] as const;
  const inN = [-outN[0], 0, -outN[2]] as const;
  const nLen = Math.hypot(slope, 1);
  const topN = [(-b.dx * slope) / nLen, 1 / nLen, (-b.dz * slope) / nLen] as const;
  const [p, q] = side > 0 ? [a, e] : [e, a];
  const [ip, iq] = side > 0 ? [e, a] : [a, e];
  const parUv = tileUv(b.rect, segLen, PARAPET_H);
  emitParapetQuad(
    buf,
    p,
    q,
    ox,
    oz,
    -b.thick,
    0,
    outN,
    tileUv(b.rect, segLen, b.thick),
    aoQuadUv1(0.76, 0.76, 0.88, 0.88),
  );
  emitParapetQuad(buf, p, q, ox, oz, 0, PARAPET_H, outN, parUv, aoQuadUv1(0.88, 0.88, 0.96, 0.96));
  emitParapetQuad(buf, ip, iq, ix, iz, 0, PARAPET_H, inN, parUv, aoQuadUv1(0.82, 0.82, 0.94, 0.94));
  const [ax0, az0, ax1, az1] = side > 0 ? [ix, iz, ox, oz] : [ox, oz, ix, iz];
  pushSpanQuad(
    buf,
    [a[0] + ax0, a[1] + PARAPET_H, a[2] + az0],
    [a[0] + ax1, a[1] + PARAPET_H, a[2] + az1],
    [e[0] + ax1, e[1] + PARAPET_H, e[2] + az1],
    [e[0] + ax0, e[1] + PARAPET_H, e[2] + az0],
    topN,
    tileUv(b.rect, segLen, PARAPET_W),
    aoQuadUv1(0.96),
  );
};

const emitEndCap = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  pt: readonly [number, number, number],
  halfW: number,
  endSign: -1 | 1,
): void => {
  const n = [b.dx * endSign, 0, b.dz * endSign] as const;
  const innerFrac = Math.max(0.2, 1 - PARAPET_W / Math.max(0.5, halfW));
  const [px, pz] = [-b.px * endSign, -b.pz * endSign];
  pushSpanQuad(
    buf,
    [pt[0] - px, pt[1] - b.thick, pt[2] - pz],
    [pt[0] + px, pt[1] - b.thick, pt[2] + pz],
    [pt[0] + px, pt[1], pt[2] + pz],
    [pt[0] - px, pt[1], pt[2] - pz],
    n,
    tileUv(b.rect, Math.min(1, halfW * 2), b.thick),
    aoQuadUv1(0.76, 0.76, 0.88, 0.88),
  );
  for (const side of [-1, 1] as const) {
    const [ox, oz] = [b.px * side, b.pz * side];
    const [ix, iz] = [ox * innerFrac, oz * innerFrac];
    const [pAx, pAz, pBx, pBz] = side * endSign > 0 ? [ox, oz, ix, iz] : [ix, iz, ox, oz];
    pushSpanQuad(
      buf,
      [pt[0] + pAx, pt[1], pt[2] + pAz],
      [pt[0] + pBx, pt[1], pt[2] + pBz],
      [pt[0] + pBx, pt[1] + PARAPET_H, pt[2] + pBz],
      [pt[0] + pAx, pt[1] + PARAPET_H, pt[2] + pAz],
      n,
      tileUv(b.rect, PARAPET_W, PARAPET_H),
      aoQuadUv1(0.88, 0.88, 0.96, 0.96),
    );
  }
};

const emitVerticalSupportWall = (
  buf: TerrainMeshBuffers,
  rect: readonly [number, number, number, number],
  ax: number,
  az: number,
  bx: number,
  bz: number,
  yBot: number,
  yTop: number,
  n: readonly [number, number, number],
): void => {
  const len = Math.hypot(bx - ax, bz - az);
  const hSegs = Math.max(1, Math.ceil(len / DECK_SEG_M));
  const vSegs = Math.max(1, Math.ceil((yTop - yBot) / DECK_SEG_M));
  for (let i = 0; i < hSegs; i += 1) {
    const [t0, t1] = [i / hSegs, (i + 1) / hSegs];
    const [x0, z0] = [ax + (bx - ax) * t0, az + (bz - az) * t0];
    const [x1, z1] = [ax + (bx - ax) * t1, az + (bz - az) * t1];
    for (let v = 0; v < vSegs; v += 1) {
      const [f0, f1] = [v / vSegs, (v + 1) / vSegs];
      const [ya, yb] = [yBot + (yTop - yBot) * f0, yBot + (yTop - yBot) * f1];
      pushSpanQuad(
        buf,
        [x0, ya, z0],
        [x1, ya, z1],
        [x1, yb, z1],
        [x0, yb, z0],
        n,
        tileUv(rect, len / hSegs, yb - ya),
        aoQuadUv1(0.66 + 0.16 * f0, 0.66 + 0.16 * f0, 0.66 + 0.16 * f1, 0.66 + 0.16 * f1),
      );
    }
  }
};

const emitBridgePierBox = (
  buf: TerrainMeshBuffers,
  b: BridgeBasis,
  cx: number,
  cz: number,
  halfW: number,
  yBot: number,
  yTop: number,
): void => {
  if (yTop <= yBot + 0.05) return;
  const hl = PIER_LEN_M * 0.5;
  const [fx, fz] = [b.dx * hl, b.dz * hl];
  const [wx, wz] = [-b.dz * halfW, b.dx * halfW];
  const [c00x, c00z] = [cx - fx - wx, cz - fz - wz];
  const [c10x, c10z] = [cx + fx - wx, cz + fz - wz];
  const [c11x, c11z] = [cx + fx + wx, cz + fz + wz];
  const [c01x, c01z] = [cx - fx + wx, cz - fz + wz];
  emitVerticalSupportWall(buf, b.rect, c00x, c00z, c01x, c01z, yBot, yTop, [-b.dx, 0, -b.dz]);
  emitVerticalSupportWall(buf, b.rect, c11x, c11z, c10x, c10z, yBot, yTop, [b.dx, 0, b.dz]);
  emitVerticalSupportWall(buf, b.rect, c10x, c10z, c00x, c00z, yBot, yTop, [b.dz, 0, -b.dx]);
  emitVerticalSupportWall(buf, b.rect, c01x, c01z, c11x, c11z, yBot, yTop, [-b.dz, 0, b.dx]);
};

const sampleBedElevation = (
  bridge: WorldCompiledBridge,
  wx: number,
  wz: number,
  product?: WorldProduct,
): number =>
  product
    ? sampleGridBilinear(
        product.heightfield.heights,
        product.heightfield.gridSize,
        product.heightfield.size,
        wx,
        wz,
      ) - 1.0
    : Math.min(bridge.deckEnds[0], bridge.deckEnds[1]) - 3.0;

const BRIDGE_TILE: Readonly<
  Record<
    WorldCompiledBridge['style'],
    'bridge_arch' | 'bridge_timber' | 'concrete_slab' | 'cobble_road'
  >
> = {
  arch: 'bridge_arch',
  timber: 'bridge_timber',
  girder: 'concrete_slab',
  ford: 'cobble_road',
};

const BRIDGE_THICK: Readonly<Record<WorldCompiledBridge['style'], number>> = {
  arch: 0.65,
  timber: 0.45,
  girder: 0.72,
  ford: 0.35,
};

const emitBridgeSupports = (
  bridge: WorldCompiledBridge,
  b: BridgeBasis,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
  halfW: number,
  product?: WorldProduct,
): void => {
  if (bridge.style === 'ford') return;
  const midPiers = bridge.span >= 18 ? 2 : bridge.span >= 9 ? 1 : 0;
  const supportTs = [
    0.03,
    ...Array.from({ length: midPiers }, (_, k) => (k + 1) / (midPiers + 1)),
    0.97,
  ];
  for (const t of supportTs) {
    const pt = deckPointAt(bridge, b, t);
    if (!inBounds(pt[0], pt[2], originX, originZ, spanM)) continue;
    const bedY = sampleBedElevation(bridge, pt[0], pt[2], product);
    const isMid = t > 0.1 && t < 0.9;
    const pierHalfW = isMid
      ? bridge.style === 'girder'
        ? Math.max(0.4, halfW * 0.42)
        : Math.max(0.45, halfW - 0.35)
      : halfW;
    emitBridgePierBox(buf, b, pt[0], pt[2], pierHalfW, bedY, pt[1] - b.thick + 0.05);
  }
};

/** Emits 3D bridge geometry when `product` is given, or profile-aligned deck quads otherwise. */
export const emit3dBridgeGeometry = (
  bridge: WorldCompiledBridge,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
  product?: WorldProduct,
): void => {
  const halfW = bridge.width * 0.5;
  const full3d = product !== undefined;
  const hasParapet = full3d && bridge.style !== 'ford';
  const b: BridgeBasis = {
    cx: bridge.position[0],
    cz: bridge.position[2],
    dx: bridge.direction[0],
    dz: bridge.direction[1],
    px: -bridge.direction[1] * halfW,
    pz: bridge.direction[0] * halfW,
    thick: BRIDGE_THICK[bridge.style],
    rect: atlasTileUvRect(BRIDGE_TILE[bridge.style]),
  };
  const segments = Math.max(2, Math.ceil(bridge.span / DECK_SEG_M));
  const segLen = bridge.span / segments;
  for (let i = 0; i < segments; i += 1) {
    const a = deckPointAt(bridge, b, i / segments);
    const e = deckPointAt(bridge, b, (i + 1) / segments);
    if (!inBounds((a[0] + e[0]) * 0.5, (a[2] + e[2]) * 0.5, originX, originZ, spanM)) continue;
    const slope = (e[1] - a[1]) / segLen;
    emitDeckTopAndSoffit(buf, b, a, e, bridge.width, segLen, slope, full3d);
    if (!hasParapet) continue;
    emitParapetSide(buf, b, a, e, 1, halfW, segLen, slope);
    emitParapetSide(buf, b, a, e, -1, halfW, segLen, slope);
    if (i === 0) emitEndCap(buf, b, a, halfW, -1);
    if (i === segments - 1) emitEndCap(buf, b, e, halfW, 1);
  }
  if (full3d) emitBridgeSupports(bridge, b, buf, originX, originZ, spanM, halfW, product);
};
