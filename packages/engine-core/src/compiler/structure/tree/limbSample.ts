import { type CrownLobe, type Vec3Tuple } from './crownLobes';
import { worldBlockHash } from '../../../math/blockHash';
import { clamp01 } from '@ashfox/internal-contracts';

/** Minimal grid view needed to extract seeded `CrownLobe` records without coupling to structure contracts. */

export type TreeLimbKind = 'root' | 'trunk' | 'bough' | 'branch' | 'twig';

/** Continuous authored limb segment recorded from a `limb` op before hierarchy assembly. */
export interface AuthoredLimbSegment {
  readonly from: Vec3Tuple;
  readonly to: Vec3Tuple;
  readonly mid?: Vec3Tuple;
  readonly startRadius: number;
  readonly endRadius: number;
  readonly block: string;
  readonly barkSurface: string;
}

/** One sampled cross-section along a continuous limb centerline. */
export interface TreeLimbSample {
  readonly pos: Vec3Tuple;
  readonly radius: number;
  readonly t: number;
}

/** One tapered limb in a deterministic `TreeHierarchy`, carrying parent attachment and role. */
export interface TreeLimb {
  readonly id: number;
  readonly parentId: number | null;
  readonly parentT: number;
  readonly kind: TreeLimbKind;
  readonly block: string;
  readonly barkSurface: string;
  readonly samples: readonly TreeLimbSample[];
}

/**
 * Single canonical deterministic subvoxel tree hierarchy shared by standalone structures,
 * streamed world chunks, collision, audits, and `.nbt` rasterization.
 */
export interface TreeHierarchy {
  readonly seed: number;
  readonly limbs: readonly TreeLimb[];
  readonly lobes: readonly CrownLobe[];
  /** Continuous occupied bounds `[minX, minY, minZ, maxX, maxY, maxZ]` in metres. */
  readonly bounds: readonly [number, number, number, number, number, number];
  readonly heightM: number;
  readonly maxRadius: number;
  readonly crownSpreadM: number;
  readonly canopyClearanceM: number | null;
  /** Effective trunk radius at breast height (`y ~ 1.3..3.0 m`) in metres. */
  readonly breastRadiusM: number;
  /** Effective ground-plane trunk/flare horizontal reach (`y ~ 0 m`) in metres. */
  readonly groundSpreadRadiusM: number;
  /** Ground-plane root/collar XZ anchors (metres). */
  readonly rootAnchors: readonly (readonly [number, number])[];
}

export interface TreeWorldTransform {
  readonly x: number;
  readonly groundY: number;
  readonly z: number;
  readonly yawRad: number;
  readonly scale: number;
  readonly mirrorX: boolean;
  readonly yEmbed: number;
  readonly treeId: number;
  readonly sampleGroundY?: (wx: number, wz: number) => number;
  readonly conformRoots?: boolean;
}

export const MIN_LIMB_RADIUS = 0.025;

export const SUBMETRE_TWIG_MAX_R = 0.11;

const dist3 = (a: Vec3Tuple, b: Vec3Tuple): number =>
  Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);

export const hashUnit = (seed: number, a: number, b: number, salt: number): number =>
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
  if (len < 1e-6)
    return [
      [1, 0, 0],
      [0, 0, 1],
    ];
  const tx = dir[0] / len;
  const ty = dir[1] / len;
  const tz = dir[2] / len;
  const ref: Vec3Tuple = Math.abs(ty) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const ux0 = ref[1] * tz - ref[2] * ty;
  const uy0 = ref[2] * tx - ref[0] * tz;
  const uz0 = ref[0] * ty - ref[1] * tx;
  const uLen = Math.hypot(ux0, uy0, uz0) || 1;
  const u: Vec3Tuple = [ux0 / uLen, uy0 / uLen, uz0 / uLen];
  const v: Vec3Tuple = [ty * u[2] - tz * u[1], tz * u[0] - tx * u[2], tx * u[1] - ty * u[0]];
  return [u, v];
};

export const isDescendingRoot = (seg: AuthoredLimbSegment): boolean => {
  const horiz = Math.hypot(seg.to[0] - seg.from[0], seg.to[2] - seg.from[2]);
  return seg.to[1] <= 0.35 && seg.from[1] > seg.to[1] + 0.15 && horiz >= 0.4;
};

export const isRisingTrunk = (seg: AuthoredLimbSegment): boolean =>
  seg.from[1] <= 0.5 && seg.to[1] > seg.from[1] + 0.45 && !isDescendingRoot(seg);

const evalRootButtressPoint = (seg: AuthoredLimbSegment, t: number): Vec3Tuple => {
  const hFrac = Math.pow(t, 1.45);
  const yFrac = Math.pow(t, 0.58);
  const tipY = Math.min(seg.to[1], -0.38);
  return [
    seg.from[0] + (seg.to[0] - seg.from[0]) * hFrac,
    seg.from[1] + (tipY - seg.from[1]) * yFrac,
    seg.from[2] + (seg.to[2] - seg.from[2]) * hFrac,
  ];
};

const computeSampleRadius = (
  seg: AuthoredLimbSegment,
  posY: number,
  t: number,
  isTrunk: boolean,
  isRoot: boolean,
): number => {
  let radius = isRoot
    ? seg.startRadius + (seg.endRadius * 0.55 - seg.startRadius) * Math.pow(t, 0.78)
    : seg.startRadius + (seg.endRadius - seg.startRadius) * Math.pow(t, 0.88);
  if (isTrunk && posY >= -0.4 && posY <= 1.65 && seg.startRadius >= 0.24) {
    const collar = 1 - clamp01((posY + 0.25) / 1.9);
    radius += seg.startRadius * 0.34 * collar * collar;
  }
  return Math.max(MIN_LIMB_RADIUS, radius);
};

export const sampleLimbCenterline = (
  seg: AuthoredLimbSegment,
  seed: number,
  index: number,
): TreeLimbSample[] => {
  const len = seg.mid ? dist3(seg.from, seg.mid) + dist3(seg.mid, seg.to) : dist3(seg.from, seg.to);
  const isTrunk = isRisingTrunk(seg);
  const isRoot = isDescendingRoot(seg);
  const minSegs = (isTrunk && len >= 2) || isRoot ? 4 : 2;
  const segCount = Math.max(minSegs, Math.min(12, Math.ceil(len / 0.95)));
  const [u, v] = perpBasis([
    seg.to[0] - seg.from[0],
    seg.to[1] - seg.from[1],
    seg.to[2] - seg.from[2],
  ]);
  const maxBend = isTrunk && seg.startRadius < 0.32 ? 0.06 : 0.18;
  const bendAmp = isRoot || len < 0.9 ? 0 : Math.min(maxBend, len * 0.028);
  const ang = hashUnit(seed, index, 1, 0x611) * Math.PI * 2;
  const [bu, bv] = [Math.cos(ang) * bendAmp, Math.sin(ang) * bendAmp];
  const samples: TreeLimbSample[] = [];
  for (let i = 0; i <= segCount; i += 1) {
    const t = i / segCount;
    const base = isRoot
      ? evalRootButtressPoint(seg, t)
      : evalQuadratic(seg.from, seg.to, seg.mid, t);
    const wave = isRoot ? 0 : Math.sin(Math.PI * t);
    const pos: Vec3Tuple = [
      base[0] + (u[0] * bu + v[0] * bv) * wave,
      base[1] + (u[1] * bu + v[1] * bv) * wave,
      base[2] + (u[2] * bu + v[2] * bv) * wave,
    ];
    samples.push({ pos, radius: computeSampleRadius(seg, pos[1], t, isTrunk, isRoot), t });
  }
  return samples;
};

export interface ClosestHit {
  readonly limbIndex: number;
  readonly t: number;
  readonly point: Vec3Tuple;
  readonly radius: number;
  readonly dist: number;
}

const closestOnSegment = (
  p: Vec3Tuple,
  a: TreeLimbSample,
  b: TreeLimbSample,
): {
  readonly t: number;
  readonly point: Vec3Tuple;
  readonly radius: number;
  readonly dist: number;
} => {
  const dx = b.pos[0] - a.pos[0];
  const dy = b.pos[1] - a.pos[1];
  const dz = b.pos[2] - a.pos[2];
  const len2 = dx * dx + dy * dy + dz * dz;
  const f =
    len2 > 1e-8
      ? clamp01(((p[0] - a.pos[0]) * dx + (p[1] - a.pos[1]) * dy + (p[2] - a.pos[2]) * dz) / len2)
      : 0;
  const point: Vec3Tuple = [a.pos[0] + dx * f, a.pos[1] + dy * f, a.pos[2] + dz * f];
  return {
    t: a.t + (b.t - a.t) * f,
    point,
    radius: a.radius + (b.radius - a.radius) * f,
    dist: dist3(p, point),
  };
};

export const closestOnLimb = (
  p: Vec3Tuple,
  samples: readonly TreeLimbSample[],
  limbIndex: number,
): ClosestHit => {
  let best: ClosestHit = {
    limbIndex,
    t: samples[0]!.t,
    point: samples[0]!.pos,
    radius: samples[0]!.radius,
    dist: dist3(p, samples[0]!.pos),
  };
  for (let i = 0; i + 1 < samples.length; i += 1) {
    const hit = closestOnSegment(p, samples[i]!, samples[i + 1]!);
    if (hit.dist < best.dist) best = { limbIndex, ...hit };
  }
  return best;
};
