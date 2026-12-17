import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import { worldBlockHash } from '../../math/blockHash';
import {
  seededLobeQuat,
  transformLobeContinuous,
  type AuthoredCanopyLobe,
  type CrownLobe,
  type Vec3Tuple,
} from './crownLobes';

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

interface TreeWorldTransform {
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

const MIN_LIMB_RADIUS = 0.025;
const SUBMETRE_TWIG_MAX_R = 0.11;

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

const isDescendingRoot = (seg: AuthoredLimbSegment): boolean => {
  const horiz = Math.hypot(seg.to[0] - seg.from[0], seg.to[2] - seg.from[2]);
  return seg.to[1] <= 0.35 && seg.from[1] > seg.to[1] + 0.15 && horiz >= 0.4;
};

const isRisingTrunk = (seg: AuthoredLimbSegment): boolean =>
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

const sampleLimbCenterline = (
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

interface ClosestHit {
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

const closestOnLimb = (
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

interface MutableLimb {
  readonly id: number;
  parentId: number | null;
  parentT: number;
  kind: TreeLimbKind;
  readonly block: string;
  readonly barkSurface: string;
  readonly samples: TreeLimbSample[];
}

const createsCycle = (
  limbs: readonly MutableLimb[],
  childId: number,
  parentId: number,
): boolean => {
  let cur: number | null = parentId;
  let guard = 0;
  while (cur !== null && guard < limbs.length) {
    if (cur === childId) return true;
    cur = limbs[cur]!.parentId;
    guard += 1;
  }
  return false;
};

const scoreParentCandidate = (
  limbs: readonly MutableLimb[],
  childIdx: number,
  candIdx: number,
  start: TreeLimbSample,
  isRoot: boolean,
): { readonly hit: ClosestHit; readonly score: number } | null => {
  if (candIdx === childIdx || createsCycle(limbs, childIdx, candIdx)) return null;
  const cand = limbs[candIdx]!;
  if (cand.kind === 'root' || (isRoot && cand.kind !== 'trunk')) return null;
  const hit = closestOnLimb(start.pos, cand.samples, candIdx);
  if (hit.dist > Math.max(0.55, hit.radius * 1.45 + start.radius * 0.55)) return null;
  const thicknessPenalty = hit.radius + 0.03 < start.radius ? 0.8 : 0;
  const orderBias = candIdx < childIdx ? 0 : 0.12;
  return { hit, score: hit.dist + thicknessPenalty + orderBias };
};

const findBestParent = (
  limbs: readonly MutableLimb[],
  childIdx: number,
  isRoot: boolean,
): ClosestHit | null => {
  const start = limbs[childIdx]!.samples[0]!;
  let best: ClosestHit | null = null;
  let bestScore = Infinity;
  for (let j = 0; j < limbs.length; j += 1) {
    const scored = scoreParentCandidate(limbs, childIdx, j, start, isRoot);
    if (scored && scored.score < bestScore) {
      bestScore = scored.score;
      best = scored.hit;
    }
  }
  return best;
};

const blendJunctionTaper = (child: MutableLimb, hit: ClosestHit, isRoot: boolean): void => {
  const s0 = child.samples[0]!;
  const maxStart = isRoot ? hit.radius * 0.95 : hit.radius * 0.92;
  if (s0.radius > maxStart && s0.radius > MIN_LIMB_RADIUS) {
    const ratio = Math.max(MIN_LIMB_RADIUS, maxStart) / s0.radius;
    for (let i = 0; i < child.samples.length; i += 1) {
      const s = child.samples[i]!;
      const w = 1 - s.t * 0.65;
      const scale = 1 - (1 - ratio) * w;
      child.samples[i] = { ...s, radius: Math.max(MIN_LIMB_RADIUS, s.radius * scale) };
    }
  }
  if (hit.dist > 0.02) {
    const dx = s0.pos[0] - hit.point[0];
    const dy = s0.pos[1] - hit.point[1];
    const dz = s0.pos[2] - hit.point[2];
    const d = Math.hypot(dx, dy, dz) || 1;
    const inset = Math.min(d, hit.radius * 0.25);
    const snapped: Vec3Tuple = [
      hit.point[0] + (dx / d) * inset,
      hit.point[1] + (dy / d) * inset,
      hit.point[2] + (dz / d) * inset,
    ];
    child.samples[0] = { ...child.samples[0]!, pos: snapped };
  }
};

const limbDepth = (limbs: readonly MutableLimb[], id: number): number => {
  let depth = 0;
  let cur = limbs[id]!.parentId;
  while (cur !== null && depth < limbs.length) {
    depth += 1;
    cur = limbs[cur]!.parentId;
  }
  return depth;
};

const classifyLimbKind = (
  limb: MutableLimb,
  seg: AuthoredLimbSegment,
  depth: number,
): TreeLimbKind => {
  if (isDescendingRoot(seg)) return 'root';
  if (limb.parentId === null && isRisingTrunk(seg)) return 'trunk';
  const r0 = limb.samples[0]!.radius;
  const r1 = limb.samples[limb.samples.length - 1]!.radius;
  if (r0 <= SUBMETRE_TWIG_MAX_R || r1 <= 0.065 || depth >= 3) return 'twig';
  if (depth <= 1 && r0 >= 0.14) return 'bough';
  return 'branch';
};

const findSupportingLimb = (
  limbs: readonly MutableLimb[],
  lobe: AuthoredCanopyLobe,
): ClosestHit | null => {
  let best: ClosestHit | null = null;
  for (let i = 0; i < limbs.length; i += 1) {
    const limb = limbs[i]!;
    if (limb.kind === 'root') continue;
    const hit = closestOnLimb(lobe.center, limb.samples, i);
    if (!best || hit.dist < best.dist) best = hit;
  }
  if (!best) return null;
  const [rx, ry, rz] = lobe.extent;
  const normDist = Math.hypot(
    (best.point[0] - lobe.center[0]) / Math.max(0.5, rx + 0.55),
    (best.point[1] - lobe.center[1]) / Math.max(0.5, ry + 0.55),
    (best.point[2] - lobe.center[2]) / Math.max(0.5, rz + 0.55),
  );
  const maxReach = Math.max(rx, ry, rz) + 1.4;
  return normDist <= 1.6 || best.dist <= maxReach ? best : null;
};

const makeTwigSamples = (
  from: Vec3Tuple,
  to: Vec3Tuple,
  startRadius: number,
  endRadius: number,
): TreeLimbSample[] => {
  const mid: Vec3Tuple = [
    (from[0] + to[0]) * 0.5,
    (from[1] + to[1]) * 0.5 + 0.08,
    (from[2] + to[2]) * 0.5,
  ];
  return [
    { pos: from, radius: startRadius, t: 0 },
    { pos: mid, radius: (startRadius + endRadius) * 0.52, t: 0.5 },
    { pos: to, radius: endRadius, t: 1 },
  ];
};

const synthesizeSupportTwig = (
  limbs: MutableLimb[],
  hit: ClosestHit,
  lobe: AuthoredCanopyLobe,
  seed: number,
  lobeIdx: number,
): void => {
  const parent = limbs[hit.limbIndex]!;
  const dx = lobe.center[0] - hit.point[0];
  const dy = lobe.center[1] - hit.point[1];
  const dz = lobe.center[2] - hit.point[2];
  const d = Math.hypot(dx, dy, dz);
  const startR = Math.max(0.045, Math.min(SUBMETRE_TWIG_MAX_R * 0.88, hit.radius * 0.65));
  const endR = Math.max(0.028, startR * 0.45);
  const ang = hashUnit(seed, lobeIdx, hit.limbIndex, 0x733) * Math.PI * 2;
  const reach = Math.min(0.65, Math.max(0.32, Math.min(lobe.extent[0], lobe.extent[2]) * 0.45));
  const target: Vec3Tuple =
    d > 0.3
      ? [hit.point[0] + dx * 0.72, hit.point[1] + dy * 0.72, hit.point[2] + dz * 0.72]
      : [
          hit.point[0] + Math.cos(ang) * reach,
          hit.point[1] +
            (lobe.droopM > 0
              ? -Math.min(0.45, lobe.droopM * 0.15)
              : Math.max(0.25, lobe.extent[1] * 0.35)),
          hit.point[2] + Math.sin(ang) * reach,
        ];
  limbs.push({
    id: limbs.length,
    parentId: parent.id,
    parentT: hit.t,
    kind: 'twig',
    block: parent.block,
    barkSurface: parent.barkSurface,
    samples: makeTwigSamples(hit.point, target, startR, endR),
  });
};

const attachLobesAndTwigs = (
  limbs: MutableLimb[],
  authoredLobes: readonly AuthoredCanopyLobe[],
  treeId: number,
  seed: number,
): readonly CrownLobe[] => {
  const hasAuthoredTwigs = limbs.some((l) => l.kind === 'twig');
  const lobes: CrownLobe[] = [];
  for (let i = 0; i < authoredLobes.length; i += 1) {
    const a = authoredLobes[i]!;
    const hit = findSupportingLimb(limbs, a);
    if (hit && (!hasAuthoredTwigs || i % 2 === 0)) {
      synthesizeSupportTwig(limbs, hit, a, seed, i);
    }
    lobes.push({
      center: a.center,
      extent: [
        Math.max(0.35, a.extent[0]),
        Math.max(0.55, a.extent[1]),
        Math.max(0.35, a.extent[2]),
      ],
      orientation: seededLobeQuat(treeId, i),
      species: a.species,
      treeId,
      lobeIndex: i,
      baseY: 0,
      density: a.density,
      droopM: a.droopM,
      ...(hit ? { attachPoint: hit.point, parentLimbId: limbs[hit.limbIndex]!.id } : {}),
    });
  }
  return lobes;
};

interface HierarchyStats {
  readonly bounds: readonly [number, number, number, number, number, number];
  readonly heightM: number;
  readonly maxRadius: number;
  readonly crownSpreadM: number;
  readonly canopyClearanceM: number | null;
  readonly breastRadiusM: number;
  readonly groundSpreadRadiusM: number;
  readonly rootAnchors: readonly (readonly [number, number])[];
}

const sampleHeightIntersection = (
  a: TreeLimbSample,
  b: TreeLimbSample,
  yTarget: number,
): { readonly x: number; readonly z: number; readonly r: number } | null => {
  const lo = Math.min(a.pos[1], b.pos[1]);
  const hi = Math.max(a.pos[1], b.pos[1]);
  if (yTarget < lo - 1e-4 || yTarget > hi + 1e-4) return null;
  const dy = b.pos[1] - a.pos[1];
  const f = Math.abs(dy) > 1e-5 ? clamp01((yTarget - a.pos[1]) / dy) : 0.5;
  return {
    x: a.pos[0] + (b.pos[0] - a.pos[0]) * f,
    z: a.pos[2] + (b.pos[2] - a.pos[2]) * f,
    r: a.radius + (b.radius - a.radius) * f,
  };
};

interface MutableBoundsAcc {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  cMinX: number;
  cMaxX: number;
  cMinZ: number;
  cMaxZ: number;
  canopyClearance: number;
  breastRadiusM: number;
  groundSpreadRadiusM: number;
  readonly rootAnchors: [number, number][];
}

const expandPointBounds = (
  acc: MutableBoundsAcc,
  x: number,
  y: number,
  z: number,
  rx: number,
  ry: number,
  rz: number,
  crown: boolean,
): void => {
  acc.minX = Math.min(acc.minX, x - rx);
  acc.maxX = Math.max(acc.maxX, x + rx);
  acc.minY = Math.min(acc.minY, y - ry);
  acc.maxY = Math.max(acc.maxY, y + ry);
  acc.minZ = Math.min(acc.minZ, z - rz);
  acc.maxZ = Math.max(acc.maxZ, z + rz);
  if (!crown) return;
  acc.cMinX = Math.min(acc.cMinX, x - rx);
  acc.cMaxX = Math.max(acc.cMaxX, x + rx);
  acc.cMinZ = Math.min(acc.cMinZ, z - rz);
  acc.cMaxZ = Math.max(acc.cMaxZ, z + rz);
};

const accumulateLimbStats = (acc: MutableBoundsAcc, limb: TreeLimb): void => {
  for (const s of limb.samples) {
    const [x, y, z] = s.pos;
    expandPointBounds(acc, x, y, z, s.radius, s.radius * 0.25, s.radius, y >= 2.0);
    if (limb.kind === 'root' && s.t >= 0.85) {
      acc.rootAnchors.push([x, z]);
      acc.groundSpreadRadiusM = Math.max(acc.groundSpreadRadiusM, Math.hypot(x, z) + s.radius);
    }
  }
  for (let i = 0; i + 1 < limb.samples.length; i += 1) {
    const a = limb.samples[i]!;
    const b = limb.samples[i + 1]!;
    const gHit = sampleHeightIntersection(a, b, 0.05);
    if (gHit) {
      acc.rootAnchors.push([gHit.x, gHit.z]);
      acc.groundSpreadRadiusM = Math.max(
        acc.groundSpreadRadiusM,
        Math.hypot(gHit.x, gHit.z) + gHit.r,
      );
    }
    if (limb.kind === 'trunk') {
      const bHit = sampleHeightIntersection(a, b, 1.8) ?? sampleHeightIntersection(a, b, 1.3);
      if (bHit) acc.breastRadiusM = Math.max(acc.breastRadiusM, bHit.r);
    }
  }
};

const measureHierarchyStats = (
  limbs: readonly TreeLimb[],
  lobes: readonly CrownLobe[],
): HierarchyStats => {
  const acc: MutableBoundsAcc = {
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
    cMinX: Infinity,
    cMaxX: -Infinity,
    cMinZ: Infinity,
    cMaxZ: -Infinity,
    canopyClearance: Infinity,
    breastRadiusM: 0,
    groundSpreadRadiusM: 0,
    rootAnchors: [],
  };
  for (const limb of limbs) accumulateLimbStats(acc, limb);
  for (const lobe of lobes) {
    const [cx, cy, cz] = lobe.center;
    const [rx, ry, rz] = lobe.extent;
    const low = cy - ry - lobe.droopM * 0.65;
    expandPointBounds(acc, cx, cy, cz, rx, ry, rz, true);
    acc.minY = Math.min(acc.minY, low);
    acc.canopyClearance = Math.min(acc.canopyClearance, low);
  }
  if (!Number.isFinite(acc.minX)) {
    return {
      bounds: [0, 0, 0, 0, 0, 0],
      heightM: 0,
      maxRadius: 0,
      crownSpreadM: 0,
      canopyClearanceM: null,
      breastRadiusM: 0,
      groundSpreadRadiusM: 0,
      rootAnchors: [],
    };
  }
  const crownSpreadM = Number.isFinite(acc.cMinX)
    ? Math.max(acc.cMaxX - acc.cMinX, acc.cMaxZ - acc.cMinZ)
    : Math.max(acc.maxX - acc.minX, acc.maxZ - acc.minZ);
  return {
    bounds: [acc.minX, acc.minY, acc.minZ, acc.maxX, acc.maxY, acc.maxZ],
    heightM: Math.max(0, acc.maxY),
    maxRadius: Math.max(
      Math.abs(acc.minX),
      Math.abs(acc.maxX),
      Math.abs(acc.minZ),
      Math.abs(acc.maxZ),
    ),
    crownSpreadM,
    canopyClearanceM: Number.isFinite(acc.canopyClearance) ? acc.canopyClearance : null,
    breastRadiusM: acc.breastRadiusM,
    groundSpreadRadiusM: acc.groundSpreadRadiusM,
    rootAnchors: acc.rootAnchors,
  };
};

/** Builds one deterministic `TreeHierarchy` from authored continuous limbs and canopy lobes. */
export const buildTreeHierarchy = (
  seed: number,
  authoredLimbs: readonly AuthoredLimbSegment[],
  authoredLobes: readonly AuthoredCanopyLobe[],
  treeIdSeed?: number,
): TreeHierarchy => {
  const treeId =
    treeIdSeed ?? worldBlockHash(seed, authoredLimbs.length, authoredLobes.length, 0x2618);
  const mutable: MutableLimb[] = authoredLimbs.map((seg, id) => ({
    id,
    parentId: null,
    parentT: 0,
    kind: isDescendingRoot(seg) ? 'root' : isRisingTrunk(seg) ? 'trunk' : 'branch',
    block: seg.block,
    barkSurface: seg.barkSurface,
    samples: sampleLimbCenterline(seg, seed, id),
  }));
  for (let i = 0; i < mutable.length; i += 1) {
    const seg = authoredLimbs[i]!;
    const isRoot = isDescendingRoot(seg);
    if (!isRoot && isRisingTrunk(seg)) continue;
    const hit = findBestParent(mutable, i, isRoot);
    if (!hit) continue;
    mutable[i]!.parentId = hit.limbIndex;
    mutable[i]!.parentT = hit.t;
    blendJunctionTaper(mutable[i]!, hit, isRoot);
  }
  for (let i = 0; i < mutable.length; i += 1) {
    mutable[i]!.kind = classifyLimbKind(mutable[i]!, authoredLimbs[i]!, limbDepth(mutable, i));
  }
  const lobes = attachLobesAndTwigs(mutable, authoredLobes, treeId, seed);
  const limbs: readonly TreeLimb[] = mutable;
  return {
    seed,
    limbs,
    lobes,
    ...measureHierarchyStats(limbs, lobes),
  };
};

/** Shifts a structure-frame `TreeHierarchy` horizontally into variant space (trunk anchor at 0, 0). */
export const shiftTreeHierarchyXZ = (
  hierarchy: TreeHierarchy,
  dx: number,
  dz: number,
): TreeHierarchy => {
  if (Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return hierarchy;
  const limbs: TreeLimb[] = hierarchy.limbs.map((limb) => ({
    ...limb,
    samples: limb.samples.map((s) => ({
      ...s,
      pos: [s.pos[0] + dx, s.pos[1], s.pos[2] + dz] as const,
    })),
  }));
  const lobes: CrownLobe[] = hierarchy.lobes.map((lobe) => ({
    ...lobe,
    center: [lobe.center[0] + dx, lobe.center[1], lobe.center[2] + dz] as const,
    ...(lobe.attachPoint
      ? {
          attachPoint: [
            lobe.attachPoint[0] + dx,
            lobe.attachPoint[1],
            lobe.attachPoint[2] + dz,
          ] as const,
        }
      : {}),
  }));
  return {
    seed: hierarchy.seed,
    limbs,
    lobes,
    ...measureHierarchyStats(limbs, lobes),
  };
};

const minSlopeGroundAround = (
  sampleGroundY: (wx: number, wz: number) => number,
  x: number,
  z: number,
  radius: number,
  centerY: number,
): number => {
  let lowest = centerY;
  const r = Math.max(0.8, Math.min(3.5, radius));
  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * Math.PI * 2;
    const gy = sampleGroundY(x + Math.cos(a) * r, z + Math.sin(a) * r);
    if (Number.isFinite(gy)) lowest = Math.min(lowest, gy);
  }
  return lowest;
};

const conformRootSampleY = (
  wy: number,
  wx: number,
  wz: number,
  sample: TreeLimbSample,
  scale: number,
  sampleGroundY: (wx: number, wz: number) => number,
): number => {
  const localGround = sampleGroundY(wx, wz);
  if (!Number.isFinite(localGround)) return wy;
  const w = smoothstep(0.14, 0.85, sample.t);
  if (w <= 0) return wy;
  const embed = 0.52 * sample.t * sample.t;
  const targetY = localGround - embed + (1 - sample.t) * sample.radius * scale * 0.25;
  return wy * (1 - w) + targetY * w;
};

/**
 * Transforms a variant-space `TreeHierarchy` into world coordinates using continuous yaw and
 * continuous scale, conforming root flares and trunk base depth to sloped terrain when enabled.
 */
export const transformTreeHierarchyToWorld = (
  hierarchy: TreeHierarchy,
  tx: TreeWorldTransform,
): TreeHierarchy => {
  const c = Math.cos(tx.yawRad);
  const s = Math.sin(tx.yawRad);
  const conform = Boolean(tx.conformRoots && tx.sampleGroundY);
  const slopeFloorY =
    conform && tx.sampleGroundY
      ? minSlopeGroundAround(
          tx.sampleGroundY,
          tx.x,
          tx.z,
          hierarchy.groundSpreadRadiusM * tx.scale,
          tx.groundY,
        )
      : tx.groundY;
  const xformPoint = (pt: Vec3Tuple): Vec3Tuple => {
    const sx = (tx.mirrorX ? -pt[0] : pt[0]) * tx.scale;
    const sy = pt[1] * tx.scale;
    const sz = pt[2] * tx.scale;
    return [tx.x + sx * c + sz * s, tx.groundY + tx.yEmbed + sy, tx.z - sx * s + sz * c];
  };
  const limbs: TreeLimb[] = hierarchy.limbs.map((limb) => {
    const samples: TreeLimbSample[] = limb.samples.map((sample, idx) => {
      const [wx, rawWy, wz] = xformPoint(sample.pos);
      let wy = rawWy;
      if (conform && tx.sampleGroundY && limb.kind === 'root') {
        wy = conformRootSampleY(wy, wx, wz, sample, tx.scale, tx.sampleGroundY);
      } else if (conform && limb.kind === 'trunk' && idx === 0 && slopeFloorY < tx.groundY - 0.15) {
        wy = Math.min(wy, slopeFloorY - 0.65);
      }
      return {
        pos: [wx, wy, wz],
        radius: Math.max(MIN_LIMB_RADIUS, sample.radius * tx.scale),
        t: sample.t,
      };
    });
    return { ...limb, samples };
  });
  const lobes: CrownLobe[] = hierarchy.lobes.map((lobe) =>
    transformLobeContinuous(
      lobe,
      tx.x,
      tx.groundY,
      tx.z,
      tx.yEmbed,
      tx.yawRad,
      tx.scale,
      tx.mirrorX,
      tx.treeId,
    ),
  );
  return {
    seed: tx.treeId,
    limbs,
    lobes,
    ...measureHierarchyStats(limbs, lobes),
  };
};
