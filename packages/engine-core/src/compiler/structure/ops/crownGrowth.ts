import { readCell, writeCell } from '../bricks';
import { worldBlockHash } from '../../../math/blockHash';
import type { BlockState } from '../../../project/structure/block';
import { internGridState, resolveGridState } from '../tiles';
import type { EvalState } from './evalState';

export type Vec3Tuple = readonly [number, number, number];

interface AuthoredLimbNode {
  readonly from: Vec3Tuple;
  readonly to: Vec3Tuple;
  readonly mid?: Vec3Tuple;
  readonly startRadius: number;
  readonly endRadius: number;
  readonly state: BlockState;
  readonly isBark: boolean;
}

const authoredLimbsByState = new WeakMap<EvalState, AuthoredLimbNode[]>();

/** Records one evaluated authored limb so subsequent canopy growth sprouts from real wood. */
export const recordAuthoredLimb = (state: EvalState, node: AuthoredLimbNode): void => {
  if (!node.isBark) return;
  let list = authoredLimbsByState.get(state);
  if (!list) {
    list = [];
    authoredLimbsByState.set(state, list);
  }
  list.push(node);
};

const getAuthoredBarkLimbs = (state: EvalState): readonly AuthoredLimbNode[] =>
  authoredLimbsByState.get(state) ?? [];

const MAX_GROWN_BRANCHES = 6;
const MIN_CANOPY_RADIUS_FOR_GROWTH = 1.2;

export const hashUnit = (seed: number, a: number, b: number, salt: number): number =>
  (worldBlockHash(a, b, seed & 0xffff, salt) & 0xffff) / 65535;

const dist3Sq = (a: Vec3Tuple, b: Vec3Tuple): number => {
  const [dx, dy, dz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  return dx * dx + dy * dy + dz * dz;
};

export const dist3 = (a: Vec3Tuple, b: Vec3Tuple): number => Math.sqrt(dist3Sq(a, b));

const isInsideGrid = (size: readonly [number, number, number], p: Vec3Tuple): boolean =>
  p[0] >= 0 &&
  p[0] <= size[0] - 1 &&
  p[1] >= 0 &&
  p[1] <= size[1] - 1 &&
  p[2] >= 0 &&
  p[2] <= size[2] - 1;

const clampPoint = (size: readonly [number, number, number], p: Vec3Tuple): Vec3Tuple => [
  Math.max(0, Math.min(size[0] - 1, p[0])),
  Math.max(0, Math.min(size[1] - 1, p[1])),
  Math.max(0, Math.min(size[2] - 1, p[2])),
];

const axisOf = (a: Vec3Tuple, b: Vec3Tuple): 'x' | 'y' | 'z' => {
  const [ax, ay, az] = [Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2])];
  return ay >= ax && ay >= az ? 'y' : ax >= az ? 'x' : 'z';
};

const isBarkVoxel = (state: EvalState, gx: number, gy: number, gz: number): boolean => {
  const [w, h, d] = state.size;
  if (gx < 0 || gx >= w || gy < 0 || gy >= h || gz < 0 || gz >= d) return false;
  const v = readCell(state.voxels, (gy * d + gz) * w + gx);
  return v > 0 && state.states[v]!.descriptor.bark;
};

const tryEnterWoodVoxel = (
  state: EvalState,
  gx: number,
  gy: number,
  gz: number,
  idx: number,
): boolean => {
  const [w, h, d] = state.size;
  if (gx < 0 || gx >= w || gy < 0 || gy >= h || gz < 0 || gz >= d) return false;
  const cell = (gy * d + gz) * w + gx;
  if (readCell(state.carvedAir, cell) || readCell(state.protectedAir, cell)) return false;
  const existing = readCell(state.voxels, cell);
  if (existing > 0) {
    const desc = state.states[existing]!.descriptor;
    // Existing bark is already face-connected wood; preserve it and allow continuing through it.
    if (desc.bark) return true;
    // Wood priority: bark overwrites leaves and air, never authored non-leaf solids.
    if (!desc.foliage) return false;
  }
  writeCell(state.voxels, cell, idx, state.budget);
  state.writeTag(cell, null);
  return true;
};

/**
 * Finds the nearest already-placed bark voxel inside or near the canopy growth volume so every
 * secondary/tertiary twig starts directly on the connected woody skeleton.
 */
const findNearestBarkAnchor = (
  state: EvalState,
  center: Vec3Tuple,
  extent: Vec3Tuple,
): {
  readonly pos: Vec3Tuple;
  readonly barkState: BlockState;
  readonly parentRadius: number;
} | null => {
  const limbs = getAuthoredBarkLimbs(state);
  if (limbs.length === 0) return null;
  let best: {
    readonly pos: Vec3Tuple;
    readonly barkState: BlockState;
    readonly parentRadius: number;
  } | null = null;
  let bestD2 = Infinity;
  const maxReach = Math.max(extent[0], extent[1], extent[2]) + 3.0;
  const maxReach2 = maxReach * maxReach;

  const consider = (pt: Vec3Tuple, limb: AuthoredLimbNode, radius: number): void => {
    const d2 = dist3Sq(pt, center);
    if (d2 >= bestD2 || d2 > maxReach2) return;
    const gx = Math.round(pt[0]);
    const gy = Math.round(pt[1]);
    const gz = Math.round(pt[2]);
    if (!isBarkVoxel(state, gx, gy, gz)) return;
    bestD2 = d2;
    best = { pos: [gx, gy, gz], barkState: limb.state, parentRadius: radius };
  };

  for (const limb of limbs) {
    consider(limb.to, limb, limb.endRadius);
    if (limb.mid) consider(limb.mid, limb, (limb.startRadius + limb.endRadius) * 0.5);
    const mid: Vec3Tuple = [
      (limb.from[0] + limb.to[0]) * 0.5,
      (limb.from[1] + limb.to[1]) * 0.5,
      (limb.from[2] + limb.to[2]) * 0.5,
    ];
    consider(mid, limb, (limb.startRadius + limb.endRadius) * 0.5);
  }
  return best;
};

interface TwigWalkResult {
  readonly pos: Vec3Tuple;
  readonly reached: boolean;
}

const tryStepAxis = (
  state: EvalState,
  cur: readonly [number, number, number],
  target: readonly [number, number, number],
  stateIdx: number,
): readonly [number, number, number] | null => {
  const dx = target[0] - cur[0];
  const dy = target[1] - cur[1];
  const dz = target[2] - cur[2];
  const candidates: [number, number, number, number][] = [];
  if (dx !== 0) candidates.push([Math.abs(dx), cur[0] + Math.sign(dx), cur[1], cur[2]]);
  if (dz !== 0) candidates.push([Math.abs(dz), cur[0], cur[1], cur[2] + Math.sign(dz)]);
  if (dy !== 0) candidates.push([Math.abs(dy), cur[0], cur[1] + Math.sign(dy), cur[2]]);
  candidates.sort((a, b) => b[0] - a[0]);
  for (const [, nx, ny, nz] of candidates) {
    if (tryEnterWoodVoxel(state, nx, ny, nz, stateIdx)) return [nx, ny, nz];
  }
  return null;
};

/** Connect consecutive rounded limb samples through faces without crossing reserved air. */
export const walkBark = (
  state: EvalState,
  cur: Vec3Tuple,
  target: Vec3Tuple,
  stateIdx: number,
): TwigWalkResult => {
  while (cur[0] !== target[0] || cur[1] !== target[1] || cur[2] !== target[2]) {
    state.budget.visit(1);
    const next = tryStepAxis(state, cur, target, stateIdx);
    if (!next) return { pos: cur, reached: false };
    cur = next;
  }
  return { pos: cur, reached: true };
};

const rasterizeTaperedTwig = (
  state: EvalState,
  from: Vec3Tuple,
  to: Vec3Tuple,
  barkState: BlockState,
): TwigWalkResult => {
  let cur: readonly [number, number, number] = [
    Math.round(from[0]),
    Math.round(from[1]),
    Math.round(from[2]),
  ];
  if (!isBarkVoxel(state, cur[0], cur[1], cur[2])) return { pos: cur, reached: false };
  const isBark = resolveGridState(state.catalog.blocks, barkState).descriptor.bark;
  const axis = axisOf(from, to);
  const nextState = isBark && !barkState.axis ? { ...barkState, axis } : barkState;
  const stateIdx = internGridState(state.catalog.blocks, state.states, state.stateToIdx, nextState);
  const len = dist3(from, to);
  const steps = Math.max(1, Math.ceil(len * 2));
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const target: readonly [number, number, number] = [
      Math.round(from[0] + (to[0] - from[0]) * t),
      Math.round(from[1] + (to[1] - from[1]) * t),
      Math.round(from[2] + (to[2] - from[2]) * t),
    ];
    const next = walkBark(state, cur, target, stateIdx);
    if (!next.reached) return next;
    cur = next.pos;
  }
  return { pos: cur, reached: true };
};

interface GrownClusterNode {
  readonly center: Vec3Tuple;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

/**
 * Deterministically grows a connected secondary/tertiary woody twig skeleton from the nearest
 * real bark anchor into the canopy growth volume, returning branch-tip cluster nodes for
 * filled radial leaf expansion. Respects species bounds, wood priority, and clearance floor.
 */
export const growCrownSkeletonAndNodes = (
  state: EvalState,
  center: Vec3Tuple,
  extent: Vec3Tuple,
  minAllowedY: number,
  maxAllowedY: number,
): readonly GrownClusterNode[] => {
  const [rx, ry, rz] = extent;
  const maxR = Math.max(rx, ry, rz);
  const nodes: GrownClusterNode[] = [{ center, rx, ry, rz }];
  if (maxR < MIN_CANOPY_RADIUS_FOR_GROWTH) return nodes;

  const anchor = findNearestBarkAnchor(state, center, extent);
  if (!anchor) return nodes;

  const clampY = (y: number): number => Math.max(minAllowedY, Math.min(maxAllowedY, y));
  // Connect anchor to core center only when separated, so the canopy volume has true wood support.
  const coreClamped = clampPoint(state.size, [center[0], clampY(center[1]), center[2]]);
  const saltBase = Math.round(center[0] * 17 + center[1] * 31 + center[2] * 53);
  const shouldGrowTrunkToCore = dist3(anchor.pos, coreClamped) >= 1.1;
  let coreStemTip: Vec3Tuple = anchor.pos;
  let coreReached = true;
  if (shouldGrowTrunkToCore) {
    const coreTarget: Vec3Tuple = [
      anchor.pos[0] + (coreClamped[0] - anchor.pos[0]) * 0.72,
      clampY(anchor.pos[1] + (coreClamped[1] - anchor.pos[1]) * 0.72),
      anchor.pos[2] + (coreClamped[2] - anchor.pos[2]) * 0.72,
    ];
    if (isInsideGrid(state.size, coreTarget)) {
      const trunkWalk = rasterizeTaperedTwig(state, anchor.pos, coreTarget, anchor.barkState);
      coreStemTip = trunkWalk.pos;
      coreReached = trunkWalk.reached;
    } else {
      coreReached = false;
    }
  }
  if (!coreReached) return nodes;

  // Secondary & tertiary radial twigs fanning inside the species ellipsoid volume.
  const branchCount = Math.min(
    MAX_GROWN_BRANCHES,
    Math.max(2, Math.round(Math.min(rx, rz) * 1.45)),
  );
  const baseYaw = hashUnit(state.seed, saltBase, 3, 0x3b7) * Math.PI * 2;
  const subRx = Math.max(0.85, rx * 0.56);
  const subRy = Math.max(0.85, ry * 0.62);
  const subRz = Math.max(0.85, rz * 0.56);

  for (let i = 0; i < branchCount; i += 1) {
    const yaw =
      baseYaw +
      (i / branchCount) * Math.PI * 2 +
      (hashUnit(state.seed, saltBase + i, 11, 0x4c1) - 0.5) * 0.52;
    const radFrac = 0.28 + hashUnit(state.seed, saltBase + i, 19, 0x5d3) * 0.26;
    const elevFrac = -0.05 + hashUnit(state.seed, saltBase + i, 29, 0x6e5) * 0.55;
    const tip = clampPoint(state.size, [
      center[0] + Math.cos(yaw) * rx * radFrac,
      clampY(center[1] + ry * elevFrac),
      center[2] + Math.sin(yaw) * rz * radFrac,
    ]);
    // Only stamp woody twig on crowns >= 1.45m so small orchard/birch crowns still get real twigs.
    if (maxR >= 1.45 && dist3(coreStemTip, tip) >= 1.15 && i < 4) {
      const twigMid: Vec3Tuple = [
        coreStemTip[0] + (tip[0] - coreStemTip[0]) * 0.72,
        clampY(coreStemTip[1] + (tip[1] - coreStemTip[1]) * 0.72),
        coreStemTip[2] + (tip[2] - coreStemTip[2]) * 0.72,
      ];
      const twigWalk = rasterizeTaperedTwig(state, coreStemTip, twigMid, anchor.barkState);
      if (!twigWalk.reached) continue;
    }
    const lobeScale = 0.88 + hashUnit(state.seed, saltBase + i, 41, 0x7f7) * 0.24;
    nodes.push({
      center: tip,
      rx: subRx * lobeScale,
      ry: subRy * lobeScale,
      rz: subRz * lobeScale,
    });
  }

  return nodes;
};

/** Computes normalized ellipsoidal distance squared across the core and grown radial cluster nodes. */
export const evalClusterOccupancy = (
  gx: number,
  gy: number,
  gz: number,
  nodes: readonly GrownClusterNode[],
): number => {
  let best = Infinity;
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i]!;
    const dx = (gx - n.center[0]) / n.rx;
    const dy = (gy - n.center[1]) / n.ry;
    const dz = (gz - n.center[2]) / n.rz;
    const q = dx * dx + dy * dy + dz * dz;
    if (q < best) best = q;
  }
  return best;
};
