import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { pushCascadeWaterQuad, pushQuadCascade, type GreedyMeshBuffers } from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';

const FALL_FLOW_SPEED = 2.6;
const CHUTE_THICKNESS_M = 0.38;
const WATER_UV_METRES = 8;
const CASCADE_WALL_GAP_M = 0.02;
const CASCADE_CHEEK_INSET_M = 0.02;
const PLUNGE_BOIL_RADIUS_M = 1.5;

export interface CascadeImpactSegment {
  readonly ax: number;
  readonly az: number;
  readonly bx: number;
  readonly bz: number;
  readonly dirX: number;
  readonly dirZ: number;
  readonly lo: number;
}

interface ProfileStation {
  readonly d: number;
  readonly drop: number;
  readonly v: number;
  readonly crest: number;
  readonly fall: number;
  readonly impact: number;
}

const buildParabolicProfile = (dropH: number): readonly ProfileStation[] => {
  const k = Math.min(1, (dropH * 0.72) / 0.568);
  const raw = [
    { d: CASCADE_WALL_GAP_M, drop: 0.0, crest: 1.0, fall: 0.15, impact: 0.0 },
    { d: CASCADE_WALL_GAP_M + 0.16, drop: 0.085 * k, crest: 1.0, fall: 0.45, impact: 0.0 },
    { d: CASCADE_WALL_GAP_M + 0.3, drop: 0.348 * k, crest: 0.75, fall: 0.85, impact: 0.0 },
    {
      d: CASCADE_WALL_GAP_M + CHUTE_THICKNESS_M,
      drop: 0.568 * k,
      crest: 0.25,
      fall: 1.0,
      impact: 0.0,
    },
    {
      d: CASCADE_WALL_GAP_M + CHUTE_THICKNESS_M,
      drop: dropH,
      crest: 0.0,
      fall: 1.0,
      impact: 1.0,
    },
  ];
  let arc = 0;
  return raw.map((st, idx) => {
    if (idx > 0) {
      const prev = raw[idx - 1]!;
      arc += Math.hypot(st.d - prev.d, st.drop - prev.drop);
    }
    return { ...st, v: arc / WATER_UV_METRES };
  });
};

const pushCascadeTri = (
  buf: GreedyMeshBuffers,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  n: readonly [number, number, number],
  uv0: readonly [number, number],
  uv1: readonly [number, number],
  uv2: readonly [number, number],
  c0: readonly [number, number, number],
  c1: readonly [number, number, number],
  c2: readonly [number, number, number],
): void => {
  const base = buf.positions.length / 3;
  buf.positions.push(...p0, ...p1, ...p2);
  buf.normals.push(...n, ...n, ...n);
  buf.uvs.push(...uv0, ...uv1, ...uv2);
  for (let i = 0; i < 12; i += 1) buf.colors.push(1);
  buf.uv1?.push(0, FALL_FLOW_SPEED, 0, FALL_FLOW_SPEED, 0, FALL_FLOW_SPEED);
  buf.depth?.push(0.55, 0.55, 0.55);
  buf.cascade?.push(...c0, ...c1, ...c2);
  buf.indices.push(base, base + 1, base + 2);
};

const pushCascadeCheek = (
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  lo: number,
  hi: number,
  dirX: number,
  dirZ: number,
  n: readonly [number, number, number],
  profile: readonly ProfileStation[],
  uCoord: number,
  flipWinding: boolean,
): void => {
  const backLo: readonly [number, number, number] = [
    x + dirX * CASCADE_WALL_GAP_M,
    lo,
    z + dirZ * CASCADE_WALL_GAP_M,
  ];
  const uvBack: readonly [number, number] = [uCoord, (hi - lo) / WATER_UV_METRES];
  const cBack: readonly [number, number, number] = [0, 1, 1];
  for (let s = 0; s < profile.length - 1; s += 1) {
    const [pA, pB] = [profile[s]!, profile[s + 1]!];
    const aPt: readonly [number, number, number] = [x + dirX * pA.d, hi - pA.drop, z + dirZ * pA.d];
    const bPt: readonly [number, number, number] = [x + dirX * pB.d, hi - pB.drop, z + dirZ * pB.d];
    const [uvA, uvB] = [[uCoord, pA.v] as const, [uCoord, pB.v] as const];
    const cA: readonly [number, number, number] = [pA.crest, pA.fall, pA.impact];
    const cB: readonly [number, number, number] = [pB.crest, pB.fall, pB.impact];
    if (flipWinding) pushCascadeTri(buf, backLo, bPt, aPt, n, uvBack, uvB, uvA, cBack, cB, cA);
    else pushCascadeTri(buf, backLo, aPt, bPt, n, uvBack, uvA, uvB, cBack, cA, cB);
  }
};

const pushCascadeLipQuads = (
  buf: GreedyMeshBuffers,
  sx: number,
  sz: number,
  ex: number,
  ez: number,
  hi: number,
  dirX: number,
  dirZ: number,
  uMax: number,
  profile: readonly ProfileStation[],
): void => {
  for (let s = 0; s < profile.length - 1; s += 1) {
    const [p0, p1] = [profile[s]!, profile[s + 1]!];
    const [dd, dDrop] = [p1.d - p0.d, p1.drop - p0.drop];
    const nLen = Math.hypot(dd, dDrop) || 1;
    const flow =
      s === 0
        ? ([dirX * FALL_FLOW_SPEED, dirZ * FALL_FLOW_SPEED] as const)
        : ([0, FALL_FLOW_SPEED] as const);
    pushCascadeWaterQuad(
      buf,
      [sx + dirX * p1.d, hi - p1.drop, sz + dirZ * p1.d],
      [ex + dirX * p1.d, hi - p1.drop, ez + dirZ * p1.d],
      [ex + dirX * p0.d, hi - p0.drop, ez + dirZ * p0.d],
      [sx + dirX * p0.d, hi - p0.drop, sz + dirZ * p0.d],
      [(dirX * dDrop) / nLen, dd / nLen, (dirZ * dDrop) / nLen],
      [0, p1.v, uMax, p1.v, uMax, p0.v, 0, p0.v],
      flow,
      [p1.crest, p1.fall, p1.impact],
      [p0.crest, p0.fall, p0.impact],
    );
  }
};

const pushCascadeBackFace = (
  buf: GreedyMeshBuffers,
  bx0: number,
  bz0: number,
  bx1: number,
  bz1: number,
  lo: number,
  hi: number,
  dirX: number,
  dirZ: number,
  uMax: number,
): void => {
  const vEnd = (hi - lo) / WATER_UV_METRES;
  pushCascadeWaterQuad(
    buf,
    [bx0, hi, bz0],
    [bx1, hi, bz1],
    [bx1, lo, bz1],
    [bx0, lo, bz0],
    [-dirX, 0, -dirZ],
    [0, 0, uMax, 0, uMax, vEnd, 0, vEnd],
    [0, FALL_FLOW_SPEED],
    [1, 0.15, 0],
    [0, 1, 1],
  );
};

const pushCascadeBottomCap = (
  buf: GreedyMeshBuffers,
  bx0: number,
  bz0: number,
  bx1: number,
  bz1: number,
  fx0: number,
  fz0: number,
  fx1: number,
  fz1: number,
  lo: number,
  uMax: number,
): void => {
  const vBot = CHUTE_THICKNESS_M / WATER_UV_METRES;
  pushCascadeWaterQuad(
    buf,
    [bx0, lo, bz0],
    [bx1, lo, bz1],
    [fx1, lo, fz1],
    [fx0, lo, fz0],
    [0, -1, 0],
    [0, 0, uMax, 0, uMax, vBot, 0, vBot],
    [0, FALL_FLOW_SPEED],
    [0, 1, 1],
    [0, 1, 1],
  );
};

/**
 * Emits a closed 0.38m-thick cascade manifold with a 3-segment parabolic crest rollover lip,
 * continuous world-meter UVs, and optional dry-bank end cheeks (FrontSide cullable).
 */
export const pushMergedCascadeManifold = (
  buf: GreedyMeshBuffers,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  lo: number,
  hi: number,
  dirX: number,
  dirZ: number,
  leftCheek: boolean,
  rightCheek: boolean,
  impacts?: CascadeImpactSegment[],
): void => {
  const dropH = hi - lo;
  if (dropH <= 0.15) return;
  const rawSpan = Math.hypot(bx - ax, bz - az) || 1;
  const [px, pz] = [(bx - ax) / rawSpan, (bz - az) / rawSpan];
  const lIn = leftCheek && rawSpan > CASCADE_CHEEK_INSET_M * 4 ? CASCADE_CHEEK_INSET_M : 0;
  const rIn = rightCheek && rawSpan > CASCADE_CHEEK_INSET_M * 4 ? CASCADE_CHEEK_INSET_M : 0;
  const [sx, sz, ex, ez] = [ax + px * lIn, az + pz * lIn, bx - px * rIn, bz - pz * rIn];
  const uMax = (Math.hypot(ex - sx, ez - sz) || 1) / WATER_UV_METRES;
  const profile = buildParabolicProfile(dropH);
  pushCascadeLipQuads(buf, sx, sz, ex, ez, hi, dirX, dirZ, uMax, profile);
  const [bx0, bz0, bx1, bz1] = [
    sx + dirX * CASCADE_WALL_GAP_M,
    sz + dirZ * CASCADE_WALL_GAP_M,
    ex + dirX * CASCADE_WALL_GAP_M,
    ez + dirZ * CASCADE_WALL_GAP_M,
  ];
  const frontD = CASCADE_WALL_GAP_M + CHUTE_THICKNESS_M;
  const [fx0, fz0, fx1, fz1] = [
    sx + dirX * frontD,
    sz + dirZ * frontD,
    ex + dirX * frontD,
    ez + dirZ * frontD,
  ];
  pushCascadeBackFace(buf, bx0, bz0, bx1, bz1, lo, hi, dirX, dirZ, uMax);
  pushCascadeBottomCap(buf, bx0, bz0, bx1, bz1, fx0, fz0, fx1, fz1, lo, uMax);
  if (leftCheek) pushCascadeCheek(buf, sx, sz, lo, hi, dirX, dirZ, [-px, 0, -pz], profile, 0, true);
  if (rightCheek)
    pushCascadeCheek(buf, ex, ez, lo, hi, dirX, dirZ, [px, 0, pz], profile, uMax, false);
  impacts?.push({ ax: fx0, az: fz0, bx: fx1, bz: fz1, dirX, dirZ, lo });
};

/** Computes plunge-pool boil intensity `[0..1]` within 1.5m downstream of any cascade base. */
const computeImpactBoilMask = (
  impacts: readonly CascadeImpactSegment[],
  wx: number,
  wy: number,
  wz: number,
): number => {
  let maxMask = 0;
  for (const s of impacts) {
    if (Math.abs(wy - s.lo) > 0.75) continue;
    const [sx, sz] = [s.bx - s.ax, s.bz - s.az];
    const lenSq = sx * sx + sz * sz;
    const t = lenSq > 1e-6 ? clamp01(((wx - s.ax) * sx + (wz - s.az) * sz) / lenSq) : 0;
    const [px, pz] = [s.ax + sx * t, s.az + sz * t];
    const [dx, dz] = [wx - px, wz - pz];
    const fwd = dx * s.dirX + dz * s.dirZ;
    if (fwd < -0.45 || fwd > PLUNGE_BOIL_RADIUS_M) continue;
    const perp = Math.hypot(dx - s.dirX * fwd, dz - s.dirZ * fwd);
    const d = Math.hypot(Math.max(0, fwd), perp);
    maxMask = Math.max(maxMask, clamp01(1 - d / PLUNGE_BOIL_RADIUS_M));
  }
  return maxMask;
};

/** Pushes plunge-pool impact boil attributes onto a 4-vertex water quad. */
export const pushImpactCascadeQuad = (
  buf: GreedyMeshBuffers,
  impacts: readonly CascadeImpactSegment[],
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  x3: number,
  y3: number,
  z3: number,
): void => {
  if (impacts.length === 0) {
    pushQuadCascade(buf, [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]);
    return;
  }
  pushQuadCascade(
    buf,
    [0, 0, computeImpactBoilMask(impacts, x0, y0, z0)],
    [0, 0, computeImpactBoilMask(impacts, x1, y1, z1)],
    [0, 0, computeImpactBoilMask(impacts, x2, y2, z2)],
    [0, 0, computeImpactBoilMask(impacts, x3, y3, z3)],
  );
};

const waterfallHitsBridge = (
  wf: WorldProduct['waterfalls'][number],
  bridges: WorldProduct['bridges'],
): boolean => {
  const mx = (wf.top[0] + wf.bottom[0]) * 0.5;
  const mz = (wf.top[2] + wf.bottom[2]) * 0.5;
  return bridges.some((b) => {
    const r = b.span * 0.65 + 2;
    return (
      Math.hypot(mx - b.position[0], mz - b.position[2]) <= r ||
      Math.hypot(wf.top[0] - b.position[0], wf.top[2] - b.position[2]) <= r ||
      Math.hypot(wf.bottom[0] - b.position[0], wf.bottom[2] - b.position[2]) <= r
    );
  });
};

const chuteSpanFitsTerrain = (
  product: WorldProduct,
  tx: number,
  tz: number,
  px: number,
  pz: number,
  ux: number,
  uz: number,
  topY: number,
): boolean => {
  const [ox, oz] = [ux * CHUTE_THICKNESS_M, uz * CHUTE_THICKNESS_M];
  const xs = [tx - px, tx + px, tx - px + ox, tx + px + ox];
  const zs = [tz - pz, tz + pz, tz - pz + oz, tz + pz + oz];
  const [x0, x1] = [Math.floor(Math.min(...xs) + 0.36) + 0.5, Math.max(...xs) - 0.36];
  const [z0, z1] = [Math.floor(Math.min(...zs) + 0.36) + 0.5, Math.max(...zs) - 0.36];
  for (let cz = z0; cz <= z1 + 1e-4; cz += 1) {
    for (let cx = x0; cx <= x1 + 1e-4; cx += 1) {
      const c = sampleVoxelColumnWater(product, cx, cz);
      const wet = isWetColumn(c.height, c.waterLevel);
      if (wet && topY < c.height + 0.88 - 1e-4) return false;
      if (!wet && Math.abs(topY - c.height) < 0.02) return false;
    }
  }
  return true;
};

const emitSingleWaterfallChute = (
  product: WorldProduct,
  wf: WorldProduct['waterfalls'][number],
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[],
): void => {
  const [dx, dz] = wf.direction;
  const dLen = Math.hypot(dx, dz) || 1;
  const [ux, uz] = [dx / dLen, dz / dLen];
  const [tx, ty, tz] = wf.top;
  const topCol = sampleVoxelColumnWater(product, tx, tz);
  let topY = isWetColumn(topCol.height, topCol.waterLevel)
    ? topCol.waterLevel
    : Math.floor(ty) + 0.88;
  if (Math.abs(topY - Math.round(topY)) < 0.02) topY += 0.12;
  let botY = Math.min(topY - 0.25, wf.bottom[1]);
  if (Math.abs(botY - Math.round(botY)) < 0.02) botY -= 0.04;
  if (topY - botY <= 0.15) return;
  const halfW = wf.width * 0.5;
  const scale = [1, 0.75, 0.5, 0.3].find((s) =>
    chuteSpanFitsTerrain(product, tx, tz, uz * halfW * s, -ux * halfW * s, ux, uz, topY),
  );
  if (!scale) return;
  const [perpX, perpZ] = [uz * halfW * scale, -ux * halfW * scale];
  pushMergedCascadeManifold(
    buf,
    tx - perpX,
    tz - perpZ,
    tx + perpX,
    tz + perpZ,
    botY,
    topY,
    ux,
    uz,
    true,
    true,
    impacts,
  );
};

/** Emits merged cliff waterfall chutes with parabolic crest rollover lips inside chunk bounds. */
export const emitWaterfallChutes = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[] = [],
): void => {
  for (const wf of product.waterfalls) {
    if (waterfallHitsBridge(wf, product.bridges)) continue;
    const inX = wf.top[0] >= originX && wf.top[0] < originX + spanM;
    const inZ = wf.top[2] >= originZ && wf.top[2] < originZ + spanM;
    if (inX && inZ) emitSingleWaterfallChute(product, wf, buf, impacts);
  }
};

const isCellInImpactZone = (
  impacts: readonly CascadeImpactSegment[],
  wx: number,
  wy: number,
  wz: number,
  radius: number,
): boolean => {
  if (computeImpactBoilMask(impacts, wx, wy, wz) > 0) return true;
  return impacts.some(
    (s) =>
      Math.hypot(wx - (s.ax + s.bx) * 0.5, wz - (s.az + s.bz) * 0.5) <=
      radius + Math.hypot(s.bx - s.ax, s.bz - s.az) * 0.5,
  );
};

/** Marks receiving water cells within the 1.5m plunge-pool boil apron so greedy flat merges split cleanly. */
export const markImpactGridCells = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  impacts: readonly CascadeImpactSegment[],
  impactCells: Uint8Array,
): void => {
  if (impacts.length === 0) return;
  const r = PLUNGE_BOIL_RADIUS_M + stepM * 1.1;
  for (let z = 0; z < n; z += 1) {
    const wz = originZ + (z + 0.5) * stepM;
    for (let x = 0; x < n; x += 1) {
      const idx = z * n + x;
      if (!isWetColumn(heights[idx]!, waterTops[idx]!)) continue;
      if (isCellInImpactZone(impacts, originX + (x + 0.5) * stepM, waterTops[idx]!, wz, r)) {
        impactCells[idx] = 1;
      }
    }
  }
};
