import { readCell, writeCell } from '../bricks';
import { clamp01 } from '@ashfox/internal-contracts';
import { worldBlockHash } from '../../../math/blockHash';
import type { BlockState } from '../../../project/structure/block';
import { internGridState, resolveGridState } from '../tiles';
import type { EvalState } from './evalState';

import {
  evalClusterOccupancy,
  growCrownSkeletonAndNodes,
  recordAuthoredLimb,
  walkBark,
  type Vec3Tuple,
} from './crownGrowth';

export type { Vec3Tuple };

interface LimbSample {
  readonly pos: Vec3Tuple;
  readonly radius: number;
}

const MIN_LIMB_RADIUS = 0.025;

const dist3 = (a: Vec3Tuple, b: Vec3Tuple): number =>
  Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);

const hashUnit = (seed: number, a: number, b: number, salt: number): number =>
  (worldBlockHash(a, b, seed & 0xffff, salt) & 0xffff) / 65535;

const evalQuadratic = (
  p0: Vec3Tuple,
  p1: Vec3Tuple,
  mid: Vec3Tuple | undefined,
  t: number,
): Vec3Tuple => {
  if (!mid) {
    return [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t, p0[2] + (p1[2] - p0[2]) * t];
  }
  const u = 1 - t;
  const w0 = u * (1 - 2 * t);
  const wm = 4 * t * u;
  const w1 = t * (2 * t - 1);
  return [
    w0 * p0[0] + wm * mid[0] + w1 * p1[0],
    w0 * p0[1] + wm * mid[1] + w1 * p1[1],
    w0 * p0[2] + wm * mid[2] + w1 * p1[2],
  ];
};

const perpBasis = (dir: Vec3Tuple): readonly [Vec3Tuple, Vec3Tuple] => {
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  if (len < 1e-6) {
    return [
      [1, 0, 0],
      [0, 0, 1],
    ];
  }
  const [tx, ty, tz] = [dir[0] / len, dir[1] / len, dir[2] / len];
  const ref: Vec3Tuple = Math.abs(ty) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const ux0 = ref[1] * tz - ref[2] * ty;
  const uy0 = ref[2] * tx - ref[0] * tz;
  const uz0 = ref[0] * ty - ref[1] * tx;
  const uLen = Math.hypot(ux0, uy0, uz0) || 1;
  const u: Vec3Tuple = [ux0 / uLen, uy0 / uLen, uz0 / uLen];
  const v: Vec3Tuple = [ty * u[2] - tz * u[1], tz * u[0] - tx * u[2], tx * u[1] - ty * u[0]];
  return [u, v];
};

const isDescendingRoot = (from: Vec3Tuple, to: Vec3Tuple): boolean => {
  const horiz = Math.hypot(to[0] - from[0], to[2] - from[2]);
  return to[1] <= 0.35 && from[1] > to[1] + 0.15 && horiz >= 0.4;
};

const isRisingTrunk = (from: Vec3Tuple, to: Vec3Tuple): boolean =>
  from[1] <= 0.5 && to[1] > from[1] + 0.45 && !isDescendingRoot(from, to);

const evalRootButtressPoint = (from: Vec3Tuple, to: Vec3Tuple, t: number): Vec3Tuple => {
  const hFrac = Math.pow(t, 1.45);
  const yFrac = Math.pow(t, 0.58);
  const tipY = Math.min(to[1], -0.38);
  return [
    from[0] + (to[0] - from[0]) * hFrac,
    from[1] + (tipY - from[1]) * yFrac,
    from[2] + (to[2] - from[2]) * hFrac,
  ];
};

const computeSampleRadius = (
  startRadius: number,
  endRadius: number,
  posY: number,
  t: number,
  isTrunk: boolean,
  isRoot: boolean,
): number => {
  let radius = isRoot
    ? startRadius + (endRadius * 0.55 - startRadius) * Math.pow(t, 0.78)
    : startRadius + (endRadius - startRadius) * Math.pow(t, 0.88);
  if (isTrunk && posY >= -0.4 && posY <= 1.2 && startRadius >= 0.48) {
    const collar = 1 - clamp01((posY + 0.25) / 1.45);
    radius += startRadius * 0.28 * collar * collar;
  }
  return Math.max(MIN_LIMB_RADIUS, radius);
};

const sampleCenterline = (
  from: Vec3Tuple,
  to: Vec3Tuple,
  mid: Vec3Tuple | undefined,
  startRadius: number,
  endRadius: number,
  seed: number,
  index: number,
): readonly LimbSample[] => {
  const len = mid ? dist3(from, mid) + dist3(mid, to) : dist3(from, to);
  const isTrunk = isRisingTrunk(from, to);
  const isRoot = isDescendingRoot(from, to);
  const minSegs = (isTrunk && len >= 2) || isRoot ? 4 : 2;
  const segCount = Math.max(minSegs, Math.min(12, Math.ceil(len / 0.95)));
  const [u, v] = perpBasis([to[0] - from[0], to[1] - from[1], to[2] - from[2]]);
  const maxBend = isTrunk && startRadius < 0.32 ? 0.06 : 0.18;
  const bendAmp = isRoot || len < 0.9 ? 0 : Math.min(maxBend, len * 0.028);
  const ang = hashUnit(seed, index, 1, 0x611) * Math.PI * 2;
  const [bu, bv] = [Math.cos(ang) * bendAmp, Math.sin(ang) * bendAmp];
  const samples: LimbSample[] = [];
  for (let i = 0; i <= segCount; i += 1) {
    const t = i / segCount;
    const base = isRoot ? evalRootButtressPoint(from, to, t) : evalQuadratic(from, to, mid, t);
    const wave = isRoot ? 0 : Math.sin(Math.PI * t);
    const pos: Vec3Tuple = [
      base[0] + (u[0] * bu + v[0] * bv) * wave,
      base[1] + (u[1] * bu + v[1] * bv) * wave,
      base[2] + (u[2] * bu + v[2] * bv) * wave,
    ];
    samples.push({
      pos,
      radius: computeSampleRadius(startRadius, endRadius, pos[1], t, isTrunk, isRoot),
    });
  }
  return samples;
};

const axisForDelta = (prev: Vec3Tuple, next: Vec3Tuple): 'x' | 'y' | 'z' => {
  const [ax, ay, az] = [
    Math.abs(next[0] - prev[0]),
    Math.abs(next[1] - prev[1]),
    Math.abs(next[2] - prev[2]),
  ];
  return ay >= ax && ay >= az ? 'y' : ax >= az ? 'x' : 'z';
};

const writeLimbVoxel = (state: EvalState, idx: number, stateIdx: number): void => {
  if (readCell(state.carvedAir, idx) || readCell(state.protectedAir, idx)) return;
  const existing = readCell(state.voxels, idx);
  // Deterministic overlap priority: bark beats leaves; earlier bark & authored solids win.
  if (existing > 0 && !state.states[existing]!.descriptor.foliage) return;
  writeCell(state.voxels, idx, stateIdx, state.budget);
  state.customTags.delete(idx);
};

const stampLimbSphere = (
  state: EvalState,
  bx: number,
  by: number,
  bz: number,
  r: number,
  stateIdx: number,
): void => {
  const [w, h, d] = state.size;
  const ir = r >= 0.55 ? Math.floor(r) : 0;
  state.budget.visit((2 * ir + 1) ** 3);
  const r2 = r * r + 0.2;
  for (let gy = Math.max(0, by - ir); gy <= Math.min(h - 1, by + ir); gy += 1) {
    const dy2 = (gy - by) * (gy - by);
    for (let gz = Math.max(0, bz - ir); gz <= Math.min(d - 1, bz + ir); gz += 1) {
      const yz2 = dy2 + (gz - bz) * (gz - bz);
      const base = (gy * d + gz) * w;
      for (let gx = Math.max(0, bx - ir); gx <= Math.min(w - 1, bx + ir); gx += 1) {
        if (ir > 0 && (gx - bx) * (gx - bx) + yz2 > r2) continue;
        writeLimbVoxel(state, base + gx, stateIdx);
      }
    }
  }
};

/**
 * Deterministically rasterizes a continuous `limb` op directly into `state.voxels` with
 * segment-oriented `axis` states for bark logs. Bark overwrites leaves and respects carved/
 * protected air as well as earlier non-leaf solid voxels.
 */
export const rasterizeLimbIntoVoxels = (
  state: EvalState,
  fromGrid: Vec3Tuple,
  toGrid: Vec3Tuple,
  midGrid: Vec3Tuple | undefined,
  startRadius: number,
  endRadius: number,
  baseState: BlockState,
  opSeq: number,
): void => {
  const [w, , d] = state.size;
  const groundY = state.groundY;
  const toStruct = (p: Vec3Tuple): Vec3Tuple => [
    p[0] - w * 0.5 + 0.5,
    p[1] - groundY,
    p[2] - d * 0.5 + 0.5,
  ];
  const samples = sampleCenterline(
    toStruct(fromGrid),
    toStruct(toGrid),
    midGrid ? toStruct(midGrid) : undefined,
    startRadius,
    endRadius,
    state.seed,
    opSeq,
  );
  const isBark = resolveGridState(state.catalog.blocks, baseState).descriptor.bark;
  recordAuthoredLimb(state, {
    from: fromGrid,
    to: toGrid,
    mid: midGrid,
    startRadius,
    endRadius,
    state: baseState,
    isBark,
  });
  const [hw, hd] = [w * 0.5, d * 0.5];
  const axisCache = new Map<'x' | 'y' | 'z', number>();
  const resolveIdx = (axis: 'x' | 'y' | 'z'): number => {
    const hit = axisCache.get(axis);
    if (hit !== undefined) return hit;
    const nextState = isBark && !baseState.axis ? { ...baseState, axis } : baseState;
    const idx = internGridState(state.catalog.blocks, state.states, state.stateToIdx, nextState);
    axisCache.set(axis, idx);
    return idx;
  };
  let last: Vec3Tuple | undefined;
  for (let i = 0; i + 1 < samples.length; i += 1) {
    const a = samples[i]!;
    const b = samples[i + 1]!;
    const prev = samples[Math.max(0, i - 1)]!.pos;
    const next = samples[Math.min(samples.length - 1, i + 1)]!.pos;
    const stateIdx = resolveIdx(axisForDelta(prev, next));
    const len = dist3(a.pos, b.pos);
    const steps = Math.max(1, Math.ceil(len * 2));
    const isSpireTip = i === samples.length - 2 && b.radius <= 0.08;
    for (let s = 0; s <= steps; s += 1) {
      if (isSpireTip && s === steps) continue;
      const f = s / steps;
      const point: Vec3Tuple = [
        Math.round(a.pos[0] + (b.pos[0] - a.pos[0]) * f + hw - 0.5),
        Math.round(a.pos[1] + (b.pos[1] - a.pos[1]) * f + groundY),
        Math.round(a.pos[2] + (b.pos[2] - a.pos[2]) * f + hd - 0.5),
      ];
      if (last && isBark) walkBark(state, last, point, stateIdx);
      last = point;
      stampLimbSphere(
        state,
        ...point,
        Math.max(0, a.radius + (b.radius - a.radius) * f - 0.08),
        stateIdx,
      );
    }
  }
};

const keepLobeCell = (
  q: number,
  coreQ: number,
  density: number,
  hollow: number,
  gx: number,
  gy: number,
  gz: number,
  seed: number,
): boolean => {
  if (q > 1.28) return false;
  const openCore = hollow > 0 && coreQ < 0.36;
  if (q <= 0.85 && !openCore) return true;
  const roll = (worldBlockHash(gx, gy, gz, seed ^ 0x17) % 100) / 100;
  if (openCore) return roll >= hollow * 0.5;
  return q > 1.05 ? roll < density * 0.52 : roll < Math.max(density, 0.88);
};

const recordLowest = (
  lowest: Map<number, readonly [number, number, number]>,
  w: number,
  gx: number,
  gy: number,
  gz: number,
): void => {
  const colKey = gz * w + gx;
  const prev = lowest.get(colKey);
  if (!prev || gy < prev[1]) lowest.set(colKey, [gx, gy, gz]);
};

const hasSolidNeighbor6 = (state: EvalState, gx: number, gy: number, gz: number): boolean => {
  const [w, h, d] = state.size;
  const v = state.voxels;
  return (
    (gx > 0 && readCell(v, (gy * d + gz) * w + (gx - 1)) > 0) ||
    (gx + 1 < w && readCell(v, (gy * d + gz) * w + (gx + 1)) > 0) ||
    (gy > 0 && readCell(v, ((gy - 1) * d + gz) * w + gx) > 0) ||
    (gy + 1 < h && readCell(v, ((gy + 1) * d + gz) * w + gx) > 0) ||
    (gz > 0 && readCell(v, (gy * d + (gz - 1)) * w + gx) > 0) ||
    (gz + 1 < d && readCell(v, (gy * d + (gz + 1)) * w + gx) > 0)
  );
};

const stampCanopyDroop = (
  state: EvalState,
  lowest: ReadonlyMap<number, readonly [number, number, number]>,
  cx: number,
  cz: number,
  rxS: number,
  rzS: number,
  droop: number,
  stateIdx: number,
): void => {
  const [, , d] = state.size;
  const w = state.size[0];
  for (const [gx, gy, gz] of lowest.values()) {
    const dx = (gx - cx) / rxS;
    const dz = (gz - cz) / rzS;
    if (dx * dx + dz * dz < 0.5) continue;
    const hash = worldBlockHash(gx, 0, gz, state.seed ^ 0x29);
    if (hash % 100 >= 55) continue;
    const len = 1 + ((hash >>> 8) % droop);
    for (let k = 1; k <= len && gy - k >= 0; k += 1) {
      const index = ((gy - k) * d + gz) * w + gx;
      if (
        readCell(state.voxels, index) > 0 ||
        readCell(state.carvedAir, index) ||
        readCell(state.protectedAir, index)
      )
        break;
      writeCell(state.voxels, index, stateIdx, state.budget);
      state.customTags.delete(index);
    }
  }
};

/**
 * Deterministically rasterizes a `canopy` op directly into `state.voxels` using species leaf
 * states. Grows a connected tapered secondary/tertiary woody skeleton from real authored bark
 * limbs, then expands radial leaf clusters around branch nodes while honoring `hollow` for
 * deterministic interior openness (`hollow = 0` keeps dense default crowns). Outer feather cells
 * (`q > 1.05`) attach only to an existing 6-neighbor to prevent floating specks.
 */
export const rasterizeCanopyIntoVoxels = (
  state: EvalState,
  centerGrid: Vec3Tuple,
  extent: Vec3Tuple,
  blockState: BlockState,
  density: number,
  hollow: number,
  droopM: number,
): void => {
  const [w, h, d] = state.size;
  const [cx, cy, cz] = centerGrid;
  const [rx, ry, rz] = extent;
  const [rxS, ryS, rzS] = [Math.max(0.5, rx), Math.max(0.5, ry), Math.max(0.5, rz)];
  const [ex, ez] = [Math.ceil(rx * 1.16), Math.ceil(rz * 1.16)];
  const [y0, y1] = [
    Math.max(0, Math.floor(cy - Math.ceil(ry * 0.95))),
    Math.min(h - 1, Math.max(Math.floor(cy), Math.floor(cy + ry - 0.5))),
  ];
  state.budget.visit((2 * ex + 1) * (2 * ez + 1) * Math.max(0, y1 - y0 + 1));
  const nodes = growCrownSkeletonAndNodes(state, centerGrid, [rxS, ryS, rzS], y0, y1);
  const stateIdx = internGridState(
    state.catalog.blocks,
    state.states,
    state.stateToIdx,
    blockState,
  );
  const [z0, z1] = [Math.max(0, Math.floor(cz - ez)), Math.min(d - 1, Math.ceil(cz + ez))];
  const [x0, x1] = [Math.max(0, Math.floor(cx - ex)), Math.min(w - 1, Math.ceil(cx + ex))];
  const lowest = new Map<number, readonly [number, number, number]>();
  const deferredFeather: (readonly [number, number, number, number])[] = [];
  for (let gy = y0; gy <= y1; gy += 1) {
    const dy = (gy - cy) / ryS;
    for (let gz = z0; gz <= z1; gz += 1) {
      const dz = (gz - cz) / rzS;
      const yz2 = dy * dy + dz * dz;
      const base = (gy * d + gz) * w;
      for (let gx = x0; gx <= x1; gx += 1) {
        const index = base + gx;
        if (
          readCell(state.voxels, index) > 0 ||
          readCell(state.carvedAir, index) ||
          readCell(state.protectedAir, index)
        ) {
          continue;
        }
        const dx = (gx - cx) / rxS;
        const coreQ = dx * dx + yz2;
        const q = evalClusterOccupancy(gx, gy, gz, nodes);
        if (!keepLobeCell(q, coreQ, density, hollow, gx, gy, gz, state.seed)) continue;
        if (q > 1.05) {
          deferredFeather.push([gx, gy, gz, index]);
          continue;
        }
        writeCell(state.voxels, index, stateIdx, state.budget);
        state.customTags.delete(index);
        recordLowest(lowest, w, gx, gy, gz);
      }
    }
  }
  for (const [gx, gy, gz, index] of deferredFeather) {
    if (readCell(state.voxels, index) > 0 || !hasSolidNeighbor6(state, gx, gy, gz)) continue;
    writeCell(state.voxels, index, stateIdx, state.budget);
    state.customTags.delete(index);
    recordLowest(lowest, w, gx, gy, gz);
  }
  const droop = Math.round(droopM);
  if (droop > 0) stampCanopyDroop(state, lowest, cx, cz, rxS, rzS, droop, stateIdx);
};
