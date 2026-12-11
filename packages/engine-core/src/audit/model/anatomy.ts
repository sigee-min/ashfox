import type { CompiledModel } from '../../model/compiled';
import type { AuditSuggestedFix } from '../contract';
import { ramp, round2 } from '@ashfox/internal-contracts';
import { isRewardedAngledPart } from './craftFloor';
import { forEachCandidatePair } from './broadPhase';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './primObb';
import { inverseObbOriginDelta, poseBonesAt, type PosedTransform } from './poseObb';

export interface AuditAnatomyReport {
  readonly structuralObbs: readonly AuditObb[];
  readonly microSpeckCount: number;
  readonly solidPlaneCount: number;
  readonly taperAndArticulationScore: number;
  readonly overlapPenalty: number;
  readonly overlapSuggestedFix?: AuditSuggestedFix;
}

interface OverlapPolicy {
  readonly maxContainmentRatio: number;
  readonly checkZFight: boolean;
}

/** Principled socket insertion allows direct bone parent-child joins up to 72% containment. */
const DIRECT_JOINT_SOCKET_POLICY: OverlapPolicy = {
  maxContainmentRatio: 0.72,
  checkZFight: true,
};

/** Same-bone siblings and unrelated parts keep strict 25% severe overlap protection. */
const GENERAL_OVERLAP_POLICY: OverlapPolicy = {
  maxContainmentRatio: 0.25,
  checkZFight: true,
};

const isDirectBoneParentChild = (
  a: AuditObb,
  b: AuditObb,
  boneParents?: ReadonlyMap<string, string | null>,
): boolean => {
  if (!boneParents || a.parentId === null || b.parentId === null || a.parentId === b.parentId) {
    return false;
  }
  return boneParents.get(a.parentId) === b.parentId || boneParents.get(b.parentId) === a.parentId;
};

const resolveOverlapPolicy = (
  a: AuditObb,
  b: AuditObb,
  boneParents?: ReadonlyMap<string, string | null>,
): OverlapPolicy =>
  isDirectBoneParentChild(a, b, boneParents) ? DIRECT_JOINT_SOCKET_POLICY : GENERAL_OVERLAP_POLICY;

const isMicroSpeck = (obb: AuditObb, totalVolume: number): boolean =>
  !obb.isPlane && totalVolume > 0 && obb.volume < 0.0018 * totalVolume;

const groupVolumesScore = (group: readonly AuditObb[]): number => {
  if (group.length < 2) return 0;
  const vols = group.map((o) => Math.max(0.01, o.volume));
  const taperRatio = Math.max(...vols) / Math.min(...vols);
  const angledBonus = group.some(isRewardedAngledPart) ? 0.35 : 0;
  return Math.min(1, 0.65 * ramp(taperRatio, 1.25, 2.2) + angledBonus);
};

const evaluateTaperAndArticulation = (
  scene: AuditSceneGeometry,
  structural: readonly AuditObb[],
): number => {
  if (structural.length < 2) return 0;
  const groups = new Map<string, AuditObb[]>();
  for (const obb of structural) {
    const key = obb.parentId ?? 'root';
    const list = groups.get(key);
    if (list) list.push(obb);
    else groups.set(key, [obb]);
  }
  const multiGroups = [...groups.values()].filter((g) => g.length >= 2);
  const meanGroupTaper =
    multiGroups.length > 0
      ? multiGroups.reduce((s, g) => s + groupVolumesScore(g), 0) / multiGroups.length
      : 0;
  const volSet = new Set(structural.map((o) => Math.round(o.volume * 10)));
  const sizeDiversity = ramp(volSet.size / structural.length, 0.3, 0.78);
  const depthRichness = ramp(scene.maxBoneDepth, 1, 4);
  return 0.4 * meanGroupTaper + 0.3 * depthRichness + 0.3 * sizeDiversity;
};

export const pointInsideObb = (px: number, py: number, pz: number, target: AuditObb): boolean => {
  const dx = px - target.center[0];
  const dy = py - target.center[1];
  const dz = pz - target.center[2];
  const margin = 0.02;
  return (
    Math.abs(dx * target.ax[0] + dy * target.ax[1] + dz * target.ax[2]) < target.half[0] - margin &&
    Math.abs(dx * target.ay[0] + dy * target.ay[1] + dz * target.ay[2]) < target.half[1] - margin &&
    Math.abs(dx * target.az[0] + dy * target.az[1] + dz * target.az[2]) < target.half[2] - margin
  );
};

const cubeContainmentRatio = (small: AuditObb, large: AuditObb): number => {
  const steps = [-0.65, 0, 0.65] as const;
  let inside = 0;
  const cx = small.center[0];
  const cy = small.center[1];
  const cz = small.center[2];
  const axx = small.half[0] * small.ax[0];
  const axy = small.half[0] * small.ax[1];
  const axz = small.half[0] * small.ax[2];
  const ayx = small.half[1] * small.ay[0];
  const ayy = small.half[1] * small.ay[1];
  const ayz = small.half[1] * small.ay[2];
  const azx = small.half[2] * small.az[0];
  const azy = small.half[2] * small.az[1];
  const azz = small.half[2] * small.az[2];
  for (let i = 0; i < 3; i += 1) {
    const sx = steps[i]!;
    const bx = cx + sx * axx;
    const by = cy + sx * axy;
    const bz = cz + sx * axz;
    for (let j = 0; j < 3; j += 1) {
      const sy = steps[j]!;
      const mx = bx + sy * ayx;
      const my = by + sy * ayy;
      const mz = bz + sy * ayz;
      for (let k = 0; k < 3; k += 1) {
        const sz = steps[k]!;
        if (pointInsideObb(mx + sz * azx, my + sz * azy, mz + sz * azz, large)) inside += 1;
      }
    }
  }
  return inside / 27;
};

const aabbOverlap1D = (aMin: number, aMax: number, bMin: number, bMax: number): number =>
  Math.max(0, Math.min(aMax, bMax) - Math.max(aMin, bMin));

const hasZFightingPair = (a: AuditObb, b: AuditObb): boolean => {
  if (a.angled || b.angled) return false;
  for (let axis = 0; axis < 3; axis += 1) {
    const gapSameMin = Math.abs(a.aabbMin[axis]! - b.aabbMin[axis]!);
    const gapSameMax = Math.abs(a.aabbMax[axis]! - b.aabbMax[axis]!);
    if (gapSameMin >= 0.02 && gapSameMax >= 0.02) continue;
    const o1 = (axis + 1) % 3;
    const o2 = (axis + 2) % 3;
    const areaOverlap =
      aabbOverlap1D(a.aabbMin[o1]!, a.aabbMax[o1]!, b.aabbMin[o1]!, b.aabbMax[o1]!) *
      aabbOverlap1D(a.aabbMin[o2]!, a.aabbMax[o2]!, b.aabbMin[o2]!, b.aabbMax[o2]!);
    const minFaceArea = Math.min(
      (a.aabbMax[o1]! - a.aabbMin[o1]!) * (a.aabbMax[o2]! - a.aabbMin[o2]!),
      (b.aabbMax[o1]! - b.aabbMin[o1]!) * (b.aabbMax[o2]! - b.aabbMin[o2]!),
    );
    if (minFaceArea > 0.1 && areaOverlap / minFaceArea > 0.5) return true;
  }
  return false;
};

const aabbsDisjoint = (a: AuditObb, b: AuditObb, tol: number): boolean =>
  a.aabbMax[0] < b.aabbMin[0] - tol ||
  b.aabbMax[0] < a.aabbMin[0] - tol ||
  a.aabbMax[1] < b.aabbMin[1] - tol ||
  b.aabbMax[1] < a.aabbMin[1] - tol ||
  a.aabbMax[2] < b.aabbMin[2] - tol ||
  b.aabbMax[2] < a.aabbMin[2] - tol;

const overlapKind = (
  a: AuditObb,
  b: AuditObb,
  boneParents?: ReadonlyMap<string, string | null>,
): { readonly severe: boolean; readonly zFight: boolean } => {
  if (aabbsDisjoint(a, b, 0.02)) return { severe: false, zFight: false };
  const policy = resolveOverlapPolicy(a, b, boneParents);
  const small = a.volume <= b.volume ? a : b;
  const large = a.volume <= b.volume ? b : a;
  return {
    severe: cubeContainmentRatio(small, large) > policy.maxContainmentRatio,
    zFight: policy.checkZFight && hasZFightingPair(a, b),
  };
};

const aabbSeparationDelta = (
  move: AuditObb,
  anchor: AuditObb,
): readonly [number, number, number] => {
  let bestAxis = 0;
  let bestMag = Infinity;
  let bestShift = 0.05;
  for (let axis = 0; axis < 3; axis += 1) {
    const posShift = anchor.aabbMax[axis]! - move.aabbMin[axis]!;
    const negShift = anchor.aabbMin[axis]! - move.aabbMax[axis]!;
    const shift = Math.abs(posShift) <= Math.abs(negShift) ? posShift : negShift;
    const mag = Math.abs(shift);
    if (mag < bestMag) {
      bestMag = mag;
      bestAxis = axis;
      bestShift = mag < 0.01 ? 0.05 : shift;
    }
  }
  const out: [number, number, number] = [0, 0, 0];
  out[bestAxis] = round2(bestShift);
  return out;
};

const buildOverlapSuggestedFix = (
  a: AuditObb,
  b: AuditObb,
  zFightOnly: boolean,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix => {
  const small = a.volume <= b.volume ? a : b;
  const large = a.volume <= b.volume ? b : a;
  const delta = inverseObbOriginDelta(
    aabbSeparationDelta(small, large),
    small,
    small.parentId ? restWorld.get(small.parentId) : undefined,
  );
  const kind = zFightOnly ? 'coplanar Z-fighting' : 'severe cube overlap';
  return {
    target: small.nodeId,
    field: 'origin',
    delta,
    hint: `Shift "${small.nodeId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to resolve ${kind} with "${large.nodeId}".`,
  };
};

interface OverlapAcc {
  severeCount: number;
  zFightCount: number;
  firstI: number;
  firstJ: number;
  firstA?: AuditObb;
  firstB?: AuditObb;
  firstZFightOnly: boolean;
}

const recordOverlapPair = (
  idxA: number,
  idxB: number,
  a: AuditObb,
  b: AuditObb,
  acc: OverlapAcc,
  boneParents?: ReadonlyMap<string, string | null>,
): void => {
  const pair = overlapKind(a, b, boneParents);
  if (pair.severe) acc.severeCount += 1;
  if (pair.zFight) acc.zFightCount += 1;
  if (!pair.severe && !pair.zFight) return;
  if (idxA < acc.firstI || (idxA === acc.firstI && idxB < acc.firstJ)) {
    acc.firstI = idxA;
    acc.firstJ = idxB;
    acc.firstA = a;
    acc.firstB = b;
    acc.firstZFightOnly = !pair.severe;
  }
};

const computeOverlapSummary = (
  scene: AuditSceneGeometry,
  structural: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  boneParents?: ReadonlyMap<string, string | null>,
): { readonly penalty: number; readonly suggestedFix?: AuditSuggestedFix } => {
  const obbs = scene.broadPhase.obbs;
  const structuralSet = structural.length === obbs.length ? null : new Set<AuditObb>(structural);
  const eligible = new Uint8Array(obbs.length);
  for (let i = 0; i < obbs.length; i += 1) {
    const o = obbs[i]!;
    if (!o.isPlane && o.opaque && (structuralSet === null || structuralSet.has(o))) {
      eligible[i] = 1;
    }
  }
  const acc: OverlapAcc = {
    severeCount: 0,
    zFightCount: 0,
    firstI: Infinity,
    firstJ: Infinity,
    firstZFightOnly: false,
  };
  forEachCandidatePair(
    scene.broadPhase,
    0.02,
    (idxA, idxB) => {
      const lo = idxA < idxB ? idxA : idxB;
      const hi = idxA < idxB ? idxB : idxA;
      recordOverlapPair(lo, hi, obbs[lo]!, obbs[hi]!, acc, boneParents);
    },
    eligible,
  );
  const intersectPenalty = ramp(acc.severeCount, 0, 2.5) * 0.65;
  const zFightPenalty = ramp(acc.zFightCount, 0, 2) * 0.35;
  const suggestedFix =
    acc.firstA && acc.firstB
      ? buildOverlapSuggestedFix(acc.firstA, acc.firstB, acc.firstZFightOnly, restWorld)
      : undefined;
  return {
    penalty: Math.min(1, intersectPenalty + zFightPenalty),
    ...(suggestedFix ? { suggestedFix } : {}),
  };
};

/** Analyze structural taper, micro-specks, solid planes, and policy-aware cube overlaps. */
export const analyzeAnatomy = (
  scene: AuditSceneGeometry,
  model?: CompiledModel,
): AuditAnatomyReport => {
  const totalVol = scene.obbs.reduce((s, o) => s + (o.isPlane ? 0 : o.volume), 0);
  const structural = scene.obbs.filter((o) => !isMicroSpeck(o, totalVol));
  const used = structural.length > 0 ? structural : scene.obbs;
  const microSpeckCount = Math.max(0, scene.obbs.length - structural.length);
  const solidPlaneCount = used.filter((o) => o.solidPlane).length;
  const restWorld = model ? poseBonesAt(model.scene.nodes, new Map(), 0) : new Map();
  const overlap = computeOverlapSummary(scene, used, restWorld, scene.boneParents);
  return {
    structuralObbs: used,
    microSpeckCount,
    solidPlaneCount,
    taperAndArticulationScore: evaluateTaperAndArticulation(scene, used),
    overlapPenalty: overlap.penalty,
    ...(overlap.suggestedFix ? { overlapSuggestedFix: overlap.suggestedFix } : {}),
  };
};
