import {
  type AuthoredLimbSegment,
  type ClosestHit,
  closestOnLimb,
  hashUnit,
  isDescendingRoot,
  isRisingTrunk,
  MIN_LIMB_RADIUS,
  sampleLimbCenterline,
  SUBMETRE_TWIG_MAX_R,
  type TreeHierarchy,
  type TreeLimb,
  type TreeLimbKind,
  type TreeLimbSample,
  type TreeWorldTransform,
} from './limbSample';
import {
  type AuthoredCanopyLobe,
  type CrownLobe,
  seededLobeQuat,
  transformLobeContinuous,
  type Vec3Tuple,
} from './crownLobes';
import { worldBlockHash } from '../../../math/blockHash';
import { clamp01, smoothstep } from '@ashfox/internal-contracts';

/** Minimal grid view needed to extract seeded `CrownLobe` records without coupling to structure contracts. */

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

const expandBounds = (
  b: number[],
  cb: number[],
  x: number,
  y: number,
  z: number,
  rx: number,
  ry: number,
  rz: number,
  crown: boolean,
): void => {
  b[0] = Math.min(b[0]!, x - rx);
  b[3] = Math.max(b[3]!, x + rx);
  b[1] = Math.min(b[1]!, y - ry);
  b[4] = Math.max(b[4]!, y + ry);
  b[2] = Math.min(b[2]!, z - rz);
  b[5] = Math.max(b[5]!, z + rz);
  if (!crown) return;
  cb[0] = Math.min(cb[0]!, x - rx);
  cb[1] = Math.max(cb[1]!, x + rx);
  cb[2] = Math.min(cb[2]!, z - rz);
  cb[3] = Math.max(cb[3]!, z + rz);
};

const addLimbStats = (
  limb: TreeLimb,
  b: number[],
  cb: number[],
  radii: [number, number],
  rootAnchors: [number, number][],
): void => {
  for (const s of limb.samples) {
    const [x, y, z] = s.pos;
    expandBounds(b, cb, x, y, z, s.radius, s.radius * 0.25, s.radius, y >= 2.0);
    if (limb.kind === 'root' && s.t >= 0.85) {
      rootAnchors.push([x, z]);
      radii[1] = Math.max(radii[1], Math.hypot(x, z) + s.radius);
    }
  }
  for (let i = 0; i + 1 < limb.samples.length; i += 1) {
    const [sa, sb] = [limb.samples[i]!, limb.samples[i + 1]!];
    const gHit = sampleHeightIntersection(sa, sb, 0.05);
    if (gHit) {
      rootAnchors.push([gHit.x, gHit.z]);
      radii[1] = Math.max(radii[1], Math.hypot(gHit.x, gHit.z) + gHit.r);
    }
    if (limb.kind === 'trunk') {
      const bHit = sampleHeightIntersection(sa, sb, 1.8) ?? sampleHeightIntersection(sa, sb, 1.3);
      if (bHit) radii[0] = Math.max(radii[0], bHit.r);
    }
  }
};

const finalizeTreeHierarchy = (
  seed: number,
  limbs: readonly TreeLimb[],
  lobes: readonly CrownLobe[],
): TreeHierarchy => {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  const cb = [Infinity, -Infinity, Infinity, -Infinity];
  const radii: [number, number] = [0, 0];
  let canopyClearance = Infinity;
  const rootAnchors: [number, number][] = [];
  for (const limb of limbs) addLimbStats(limb, b, cb, radii, rootAnchors);
  for (const lobe of lobes) {
    const [cx, cy, cz] = lobe.center;
    const [rx, ry, rz] = lobe.extent;
    const low = cy - ry - lobe.droopM * 0.65;
    expandBounds(b, cb, cx, cy, cz, rx, ry, rz, true);
    b[1] = Math.min(b[1]!, low);
    canopyClearance = Math.min(canopyClearance, low);
  }
  if (!Number.isFinite(b[0])) {
    return {
      seed,
      limbs,
      lobes,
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
  return {
    seed,
    limbs,
    lobes,
    bounds: [b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!],
    heightM: Math.max(0, b[4]!),
    maxRadius: Math.max(Math.abs(b[0]!), Math.abs(b[3]!), Math.abs(b[2]!), Math.abs(b[5]!)),
    crownSpreadM: Number.isFinite(cb[0])
      ? Math.max(cb[1]! - cb[0]!, cb[3]! - cb[2]!)
      : Math.max(b[3]! - b[0]!, b[5]! - b[2]!),
    canopyClearanceM: Number.isFinite(canopyClearance) ? canopyClearance : null,
    breastRadiusM: radii[0],
    groundSpreadRadiusM: radii[1],
    rootAnchors,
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
  return finalizeTreeHierarchy(
    seed,
    mutable,
    attachLobesAndTwigs(mutable, authoredLobes, treeId, seed),
  );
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
  return finalizeTreeHierarchy(hierarchy.seed, limbs, lobes);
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
  return finalizeTreeHierarchy(tx.treeId, limbs, lobes);
};
