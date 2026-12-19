import { WATER_UV_METRES } from './waterUv';
import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  packWaterDepth,
  pushCascadeWaterQuad,
  pushQuadCascade,
  type GreedyMeshBuffers,
} from './worldBuffer';
import { isWetColumn, sampleVoxelColumnWater } from './worldColumns';

const FALL_FLOW_SPEED = 2.6;
const CHUTE_THICKNESS_M = 0.18;

const CASCADE_BANK_TUCK_M = 0.02;
const CASCADE_SUBMERGE_M = 0.18;
const PLUNGE_BOIL_RADIUS_M = 0.9;

export interface CascadeImpactSegment {
  readonly ax: number;
  readonly az: number;
  readonly bx: number;
  readonly bz: number;
  readonly dirX: number;
  readonly dirZ: number;
  readonly lo: number;
}

interface CascadeSpanSpec {
  readonly ax: number;
  readonly az: number;
  readonly bx: number;
  readonly bz: number;
  readonly loA: number;
  readonly loB: number;
  readonly hiA: number;
  readonly hiB: number;
  readonly dirX: number;
  readonly dirZ: number;
  readonly leftCheek: boolean;
  readonly rightCheek: boolean;
  readonly leftTuck?: boolean;
  readonly rightTuck?: boolean;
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
  const bevelDrop = Math.min(0.14, dropH * 0.45);
  const plungeStart = Math.max(bevelDrop + 0.02, dropH - 0.35);
  const raw = [
    { d: 0.0, drop: 0.0, crest: 1.0, fall: 0.15, impact: 0.0 },
    { d: 0.09, drop: bevelDrop * 0.35, crest: 1.0, fall: 0.45, impact: 0.0 },
    { d: CHUTE_THICKNESS_M, drop: bevelDrop, crest: 0.3, fall: 1.0, impact: 0.0 },
    { d: CHUTE_THICKNESS_M, drop: plungeStart, crest: 0.0, fall: 1.0, impact: 0.0 },
    { d: CHUTE_THICKNESS_M, drop: dropH + CASCADE_SUBMERGE_M, crest: 0.0, fall: 1.0, impact: 1.0 },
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

const CHUTE_PACKED_DEPTH = packWaterDepth(0.55, 0);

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
  buf.uv1?.push(0, FALL_FLOW_SPEED, 0, FALL_FLOW_SPEED, 0, FALL_FLOW_SPEED);
  buf.depth?.push(CHUTE_PACKED_DEPTH, CHUTE_PACKED_DEPTH, CHUTE_PACKED_DEPTH);
  buf.cascade?.push(...c0, ...c1, ...c2);
  buf.indices.push(base, base + 1, base + 2);
};

const pushCascadeCheek = (
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  subLo: number,
  hi: number,
  dirX: number,
  dirZ: number,
  n: readonly [number, number, number],
  profile: readonly ProfileStation[],
  uCoord: number,
  flipWinding: boolean,
): void => {
  const backLo: readonly [number, number, number] = [x, subLo, z];
  const uvBack: readonly [number, number] = [uCoord, (hi - subLo) / WATER_UV_METRES];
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

const buildManifoldGeom = (spec: CascadeSpanSpec, dropA: number, dropB: number) => {
  const rawSpan = Math.hypot(spec.bx - spec.ax, spec.bz - spec.az) || 1;
  const [px, pz] = [(spec.bx - spec.ax) / rawSpan, (spec.bz - spec.az) / rawSpan];
  const lTuck = spec.leftCheek && spec.leftTuck !== false ? CASCADE_BANK_TUCK_M : 0;
  const rTuck = spec.rightCheek && spec.rightTuck !== false ? CASCADE_BANK_TUCK_M : 0;
  const [sx, sz, ex, ez] = [
    spec.ax - px * lTuck,
    spec.az - pz * lTuck,
    spec.bx + px * rTuck,
    spec.bz + pz * rTuck,
  ];
  return {
    sx,
    sz,
    ex,
    ez,
    px,
    pz,
    fx0: sx + spec.dirX * CHUTE_THICKNESS_M,
    fz0: sz + spec.dirZ * CHUTE_THICKNESS_M,
    fx1: ex + spec.dirX * CHUTE_THICKNESS_M,
    fz1: ez + spec.dirZ * CHUTE_THICKNESS_M,
    subLoA: spec.loA - CASCADE_SUBMERGE_M,
    subLoB: spec.loB - CASCADE_SUBMERGE_M,
    uMax: (Math.hypot(ex - sx, ez - sz) || 1) / WATER_UV_METRES,
    profileA: buildParabolicProfile(Math.max(0.16, dropA)),
    profileB: buildParabolicProfile(Math.max(0.16, dropB)),
  };
};

/**
 * Emits a closed 0.18m-thick flush cascade manifold with a 0.22m bevel rollover lip,
 * 0.18m submerged lower-pool plunge, dry-bank tuck, and FrontSide culling.
 */
export const pushMergedCascadeManifold = (
  buf: GreedyMeshBuffers,
  spec: CascadeSpanSpec,
  impacts?: CascadeImpactSegment[],
): void => {
  const [dropA, dropB] = [spec.hiA - spec.loA, spec.hiB - spec.loB];
  if (Math.max(dropA, dropB) <= 0.15) return;
  const { sx, sz, ex, ez, px, pz, fx0, fz0, fx1, fz1, subLoA, subLoB, uMax, profileA, profileB } =
    buildManifoldGeom(spec, dropA, dropB);
  const { hiA, hiB, dirX, dirZ } = spec;
  for (let s = 0; s < profileA.length - 1; s += 1) {
    const [p0A, p1A, p0B, p1B] = [profileA[s]!, profileA[s + 1]!, profileB[s]!, profileB[s + 1]!];
    const dd = (p1A.d - p0A.d + p1B.d - p0B.d) * 0.5;
    const dDrop = (p1A.drop - p0A.drop + p1B.drop - p0B.drop) * 0.5;
    const nLen = Math.hypot(dd, dDrop) || 1;
    pushCascadeWaterQuad(
      buf,
      [sx + dirX * p1A.d, hiA - p1A.drop, sz + dirZ * p1A.d],
      [ex + dirX * p1B.d, hiB - p1B.drop, ez + dirZ * p1B.d],
      [ex + dirX * p0B.d, hiB - p0B.drop, ez + dirZ * p0B.d],
      [sx + dirX * p0A.d, hiA - p0A.drop, sz + dirZ * p0A.d],
      [(dirX * dDrop) / nLen, dd / nLen, (dirZ * dDrop) / nLen],
      [0, p1A.v, uMax, p1B.v, uMax, p0B.v, 0, p0A.v],
      s === 0 ? [dirX * FALL_FLOW_SPEED, dirZ * FALL_FLOW_SPEED] : [0, FALL_FLOW_SPEED],
      [p1A.crest, p1A.fall, p1A.impact],
      [p0A.crest, p0A.fall, p0A.impact],
    );
  }
  pushCascadeWaterQuad(
    buf,
    [sx, hiA, sz],
    [ex, hiB, ez],
    [ex, subLoB, ez],
    [sx, subLoA, sz],
    [-dirX, 0, -dirZ],
    [0, 0, uMax, 0, uMax, (hiB - subLoB) / WATER_UV_METRES, 0, (hiA - subLoA) / WATER_UV_METRES],
    [0, FALL_FLOW_SPEED],
    [1, 0.15, 0],
    [0, 1, 1],
  );
  const vBot = CHUTE_THICKNESS_M / WATER_UV_METRES;
  pushCascadeWaterQuad(
    buf,
    [sx, subLoA, sz],
    [ex, subLoB, ez],
    [fx1, subLoB, fz1],
    [fx0, subLoA, fz0],
    [0, -1, 0],
    [0, 0, uMax, 0, uMax, vBot, 0, vBot],
    [0, FALL_FLOW_SPEED],
    [0, 1, 1],
    [0, 1, 1],
  );
  if (spec.leftCheek)
    pushCascadeCheek(buf, sx, sz, subLoA, hiA, dirX, dirZ, [-px, 0, -pz], profileA, 0, true);
  if (spec.rightCheek)
    pushCascadeCheek(buf, ex, ez, subLoB, hiB, dirX, dirZ, [px, 0, pz], profileB, uMax, false);
  impacts?.push({
    ax: fx0,
    az: fz0,
    bx: fx1,
    bz: fz1,
    dirX,
    dirZ,
    lo: (spec.loA + spec.loB) * 0.5,
  });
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
  buf: GreedyMeshBuffers | null,
  impacts: CascadeImpactSegment[],
): void => {
  const [dx, dz] = wf.direction;
  const dLen = Math.hypot(dx, dz) || 1;
  const [ux, uz] = [dx / dLen, dz / dLen];
  const [tx, ty, tz] = wf.top;
  const topCol = sampleVoxelColumnWater(product, tx, tz);
  let topY = wf.subterranean
    ? ty
    : isWetColumn(topCol.height, topCol.waterLevel)
      ? topCol.waterLevel
      : Math.floor(ty) + 0.88;
  if (Math.abs(topY - Math.round(topY)) < 0.02) topY += 0.12;
  let botY = Math.min(topY - 0.25, wf.bottom[1]);
  if (Math.abs(botY - Math.round(botY)) < 0.02) botY -= 0.04;
  if (topY - botY <= 0.15) return;
  const halfW = wf.width * 0.5;
  const scale = wf.subterranean
    ? 1
    : [1, 0.75, 0.5, 0.3].find((s) =>
        chuteSpanFitsTerrain(product, tx, tz, uz * halfW * s, -ux * halfW * s, ux, uz, topY),
      );
  if (!scale) return;
  const [perpX, perpZ] = [uz * halfW * scale, -ux * halfW * scale];
  const spec: CascadeSpanSpec = {
    ax: tx - perpX,
    az: tz - perpZ,
    bx: tx + perpX,
    bz: tz + perpZ,
    loA: botY,
    loB: botY,
    hiA: topY,
    hiB: topY,
    dirX: ux,
    dirZ: uz,
    leftCheek: true,
    rightCheek: true,
  };
  if (buf) {
    pushMergedCascadeManifold(buf, spec, impacts);
    return;
  }
  const g = buildManifoldGeom(spec, topY - botY, topY - botY);
  impacts.push({ ax: g.fx0, az: g.fz0, bx: g.fx1, bz: g.fz1, dirX: ux, dirZ: uz, lo: botY });
};

const pointToSegmentDist = (px: number, pz: number, s: CascadeImpactSegment): number => {
  const [sx, sz] = [s.bx - s.ax, s.bz - s.az];
  const lenSq = sx * sx + sz * sz;
  const t = lenSq > 1e-6 ? clamp01(((px - s.ax) * sx + (pz - s.az) * sz) / lenSq) : 0;
  return Math.hypot(px - (s.ax + sx * t), pz - (s.az + sz * t));
};

const isCoveredByGridDrop = (
  wf: WorldProduct['waterfalls'][number],
  gridDrops: readonly CascadeImpactSegment[],
  stepM: number,
): boolean => {
  const [dx, dz] = wf.direction;
  const dLen = Math.hypot(dx, dz) || 1;
  const [ux, uz] = [dx / dLen, dz / dLen];
  const [mx, mz] = [(wf.top[0] + wf.bottom[0]) * 0.5, (wf.top[2] + wf.bottom[2]) * 0.5];
  const tol = wf.width * 0.5 + stepM * 0.75;
  return gridDrops.some(
    (s) =>
      s.dirX * ux + s.dirZ * uz >= 0.5 &&
      s.lo <= wf.top[1] + 1 &&
      s.lo >= wf.bottom[1] - 1.5 &&
      (pointToSegmentDist(wf.top[0], wf.top[2], s) <= tol || pointToSegmentDist(mx, mz, s) <= tol),
  );
};

/** Emits deduplicated cliff waterfall chutes inside chunk bounds and collects halo impacts. */
export const emitWaterfallChutes = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  stepM: number,
  buf: GreedyMeshBuffers,
  impacts: CascadeImpactSegment[] = [],
): void => {
  const gridDrops = impacts.slice();
  for (const wf of product.waterfalls) {
    if (waterfallHitsBridge(wf, product.bridges)) continue;
    const [tx, tz] = [wf.top[0], wf.top[2]];
    const inRect = (m: number) =>
      tx >= originX - m &&
      tx < originX + spanM + m &&
      tz >= originZ - m &&
      tz < originZ + spanM + m;
    if (!inRect(4) || isCoveredByGridDrop(wf, gridDrops, stepM)) continue;
    emitSingleWaterfallChute(product, wf, inRect(0) ? buf : null, impacts);
  }
};
