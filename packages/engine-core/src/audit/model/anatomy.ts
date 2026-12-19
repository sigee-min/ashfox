import type { CompiledModel } from '../../model/compiled';
import type { AuditSuggestedFix } from '../contract';
import { ramp, round2 } from '@ashfox/internal-contracts';
import { forEachCandidatePair } from './broadPhase';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import { inverseObbOriginDelta, poseBonesAt, type PosedTransform } from './poseObb';

export interface AuditAnatomyReport {
  readonly structuralObbs: readonly AuditObb[];
  readonly microSpeckCount: number;
  readonly solidPlaneCount: number;
  readonly taperAndArticulationScore: number;
  readonly overlapPenalty: number;
  readonly overlapSuggestedFix?: AuditSuggestedFix;
}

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
  const [cx, cy, cz] = small.center;
  const [hx, hy, hz] = small.half;
  for (const sx of steps) {
    const bx = cx + sx * hx * small.ax[0];
    const by = cy + sx * hx * small.ax[1];
    const bz = cz + sx * hx * small.ax[2];
    for (const sy of steps) {
      const mx = bx + sy * hy * small.ay[0];
      const my = by + sy * hy * small.ay[1];
      const mz = bz + sy * hy * small.ay[2];
      for (const sz of steps) {
        if (
          pointInsideObb(
            mx + sz * hz * small.az[0],
            my + sz * hz * small.az[1],
            mz + sz * hz * small.az[2],
            large,
          )
        ) {
          inside += 1;
        }
      }
    }
  }
  return inside / 27;
};

const isDirectBoneParentChild = (
  a: AuditObb,
  b: AuditObb,
  boneParents?: ReadonlyMap<string, string | null>,
): boolean =>
  Boolean(
    boneParents &&
    a.parentId !== null &&
    b.parentId !== null &&
    a.parentId !== b.parentId &&
    (boneParents.get(a.parentId) === b.parentId || boneParents.get(b.parentId) === a.parentId),
  );

const aabbsDisjoint = (a: AuditObb, b: AuditObb, tol: number): boolean =>
  a.aabbMax[0] < b.aabbMin[0] - tol ||
  b.aabbMax[0] < a.aabbMin[0] - tol ||
  a.aabbMax[1] < b.aabbMin[1] - tol ||
  b.aabbMax[1] < a.aabbMin[1] - tol ||
  a.aabbMax[2] < b.aabbMin[2] - tol ||
  b.aabbMax[2] < a.aabbMin[2] - tol;

const buildOverlapSuggestedFix = (
  a: AuditObb,
  b: AuditObb,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix => {
  const small = a.volume <= b.volume ? a : b;
  const large = a.volume <= b.volume ? b : a;
  let bestAxis = 0;
  let bestMag = Infinity;
  let bestShift = 0.05;
  for (let axis = 0; axis < 3; axis += 1) {
    const posShift = large.aabbMax[axis]! - small.aabbMin[axis]!;
    const negShift = large.aabbMin[axis]! - small.aabbMax[axis]!;
    const shift = Math.abs(posShift) <= Math.abs(negShift) ? posShift : negShift;
    const mag = Math.abs(shift);
    if (mag < bestMag) {
      bestMag = mag;
      bestAxis = axis;
      bestShift = mag < 0.01 ? 0.05 : shift;
    }
  }
  const sep: [number, number, number] = [0, 0, 0];
  sep[bestAxis] = round2(bestShift);
  const delta = inverseObbOriginDelta(
    sep,
    small,
    small.parentId ? restWorld.get(small.parentId) : undefined,
  );
  // A parent transform lets the author locate the obstacle in world space,
  // independent of its display name. Standalone OBBs only have local IDs.
  const obstacle =
    large.parentId && restWorld.has(large.parentId)
      ? 'the cube centered at (' + large.center.map(round2).join(', ') + ')'
      : `"${large.nodeId}"`;
  return {
    target: small.nodeId,
    field: 'at',
    delta,
    hint: `Shift "${small.nodeId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to resolve severe cube overlap with ${obstacle}.`,
  };
};

/** Analyze structural taper, micro-specks, solid planes, and policy-aware cube overlaps. */
export const analyzeAnatomy = (
  scene: AuditSceneGeometry,
  model?: CompiledModel,
  restWorld: ReadonlyMap<string, PosedTransform> = model
    ? poseBonesAt(model.scene.nodes, new Map(), 0)
    : new Map(),
): AuditAnatomyReport => {
  const totalVol = scene.obbs.reduce((s, o) => s + (o.isPlane ? 0 : o.volume), 0);
  const structural = scene.obbs.filter(
    (o) => !(!o.isPlane && totalVol > 0 && o.volume < 0.0018 * totalVol),
  );
  const used = structural.length > 0 ? structural : scene.obbs;
  const microSpeckCount = Math.max(0, scene.obbs.length - structural.length);
  const solidPlaneCount = used.filter((o) => o.solidPlane).length;

  const groups = new Map<string, AuditObb[]>();
  for (const obb of used) {
    const key = obb.parentId ?? 'root';
    const list = groups.get(key);
    if (list) list.push(obb);
    else groups.set(key, [obb]);
  }
  const multiGroups = [...groups.values()].filter((g) => g.length >= 2);
  const meanGroupTaper =
    multiGroups.length > 0
      ? multiGroups.reduce((s, g) => {
          const vols = g.map((o) => Math.max(0.01, o.volume));
          return s + ramp(Math.max(...vols) / Math.min(...vols), 1.25, 2.2);
        }, 0) / multiGroups.length
      : 0;
  const taperAndArticulationScore =
    used.length < 2
      ? 0
      : 0.4 * meanGroupTaper +
        0.3 * ramp(scene.maxBoneDepth, 1, 4) +
        0.3 *
          ramp(new Set(used.map((o) => Math.round(o.volume * 10))).size / used.length, 0.3, 0.78);

  const obbs = scene.broadPhase.obbs;
  const structuralSet = used.length === obbs.length ? null : new Set<AuditObb>(used);
  const eligible = new Uint8Array(obbs.length);
  for (let i = 0; i < obbs.length; i += 1) {
    const o = obbs[i]!;
    if (!o.isPlane && o.opaque && (structuralSet === null || structuralSet.has(o))) {
      eligible[i] = 1;
    }
  }
  let severeCount = 0;
  let firstPair: [number, number, AuditObb, AuditObb] | undefined;
  forEachCandidatePair(
    scene.broadPhase,
    0.02,
    (idxA, idxB) => {
      const [lo, hi] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
      const a = obbs[lo]!;
      const b = obbs[hi]!;
      if (aabbsDisjoint(a, b, 0.02)) return;
      // Direct bone parent-child socket insertion allows up to 72%; unrelated parts stay at 25%.
      const maxRatio = isDirectBoneParentChild(a, b, scene.boneParents) ? 0.72 : 0.25;
      const [small, large] = a.volume <= b.volume ? [a, b] : [b, a];
      if (cubeContainmentRatio(small, large) <= maxRatio) return;
      severeCount += 1;
      if (!firstPair || lo < firstPair[0] || (lo === firstPair[0] && hi < firstPair[1])) {
        firstPair = [lo, hi, a, b];
      }
    },
    eligible,
  );
  const overlapSuggestedFix = firstPair
    ? buildOverlapSuggestedFix(firstPair[2], firstPair[3], restWorld)
    : undefined;
  return {
    structuralObbs: used,
    microSpeckCount,
    solidPlaneCount,
    taperAndArticulationScore,
    overlapPenalty: Math.min(1, ramp(severeCount, 0, 2.5) * 0.65),
    ...(overlapSuggestedFix ? { overlapSuggestedFix } : {}),
  };
};
