import { compareText } from '@ashfox/internal-contracts';
import type { Vec3 } from '../model/identity';
import { ramp } from './contract';
import { isRewardedAngledPart } from './craftFloor';
import type { AuditObb, AuditSceneGeometry } from './geometry';

export interface AuditAnatomyReport {
  readonly structuralObbs: readonly AuditObb[];
  readonly microSpeckCount: number;
  readonly solidPlaneCount: number;
  readonly taperAndArticulationScore: number;
  readonly overlapPenalty: number;
}

export const isMicroSpeck = (obb: AuditObb, totalVolume: number): boolean =>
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
): { readonly severe: boolean; readonly zFight: boolean } => {
  if (aabbsDisjoint(a, b, 0.02)) return { severe: false, zFight: false };
  const small = a.volume <= b.volume ? a : b;
  const large = a.volume <= b.volume ? b : a;
  return {
    severe: cubeContainmentRatio(small, large) > 0.25,
    zFight: hasZFightingPair(a, b),
  };
};

const computeOverlapPenalty = (structural: readonly AuditObb[]): number => {
  const cubes = structural.filter((o) => !o.isPlane && o.opaque);
  let severeCount = 0;
  let zFightCount = 0;
  for (let i = 0; i < cubes.length; i += 1) {
    for (let j = i + 1; j < cubes.length; j += 1) {
      const pair = overlapKind(cubes[i]!, cubes[j]!);
      if (pair.severe) severeCount += 1;
      if (pair.zFight) zFightCount += 1;
    }
  }
  const intersectPenalty = ramp(severeCount, 0, 2.5) * 0.65;
  const zFightPenalty = ramp(zFightCount, 0, 2) * 0.35;
  return Math.min(1, intersectPenalty + zFightPenalty);
};

export const analyzeAnatomy = (scene: AuditSceneGeometry): AuditAnatomyReport => {
  const totalVol = scene.obbs.reduce((s, o) => s + (o.isPlane ? 0 : o.volume), 0);
  const structural = scene.obbs.filter((o) => !isMicroSpeck(o, totalVol));
  const used = structural.length > 0 ? structural : scene.obbs;
  const microSpeckCount = Math.max(0, scene.obbs.length - structural.length);
  const solidPlaneCount = used.filter((o) => o.solidPlane).length;
  return {
    structuralObbs: used,
    microSpeckCount,
    solidPlaneCount,
    taperAndArticulationScore: evaluateTaperAndArticulation(scene, used),
    overlapPenalty: computeOverlapPenalty(used),
  };
};

export const pointDistanceToObb = (p: Vec3, obb: AuditObb): number => {
  const dx = p[0] - obb.center[0];
  const dy = p[1] - obb.center[1];
  const dz = p[2] - obb.center[2];
  const ox = Math.max(0, Math.abs(dx * obb.ax[0] + dy * obb.ax[1] + dz * obb.ax[2]) - obb.half[0]);
  const oy = Math.max(0, Math.abs(dx * obb.ay[0] + dy * obb.ay[1] + dz * obb.ay[2]) - obb.half[1]);
  const oz = Math.max(0, Math.abs(dx * obb.az[0] + dy * obb.az[1] + dz * obb.az[2]) - obb.half[2]);
  return Math.hypot(ox, oy, oz);
};

const planeMidCorners = (plane: AuditObb): readonly [Vec3, Vec3, Vec3, Vec3] => {
  const c = plane.center;
  const ux = plane.ax[0] * plane.half[0];
  const uy = plane.ax[1] * plane.half[0];
  const uz = plane.ax[2] * plane.half[0];
  const vx = plane.ay[0] * plane.half[1];
  const vy = plane.ay[1] * plane.half[1];
  const vz = plane.ay[2] * plane.half[1];
  return [
    [c[0] - ux - vx, c[1] - uy - vy, c[2] - uz - vz],
    [c[0] + ux - vx, c[1] + uy - vy, c[2] + uz - vz],
    [c[0] - ux + vx, c[1] - uy + vy, c[2] - uz + vz],
    [c[0] + ux + vx, c[1] + uy + vy, c[2] + uz + vz],
  ];
};

const planeMidAnchors = (plane: AuditObb): readonly [Vec3, Vec3, Vec3] => {
  const c = plane.center;
  const vx = plane.ay[0] * plane.half[1];
  const vy = plane.ay[1] * plane.half[1];
  const vz = plane.ay[2] * plane.half[1];
  return [c, [c[0] - vx, c[1] - vy, c[2] - vz], [c[0] + vx, c[1] + vy, c[2] + vz]];
};

const pointsOverhang = (
  points: readonly Vec3[],
  solids: readonly AuditObb[],
  margin: number,
): boolean => points.some((pt) => !solids.some((solid) => pointDistanceToObb(pt, solid) <= margin));

export const boneIsOrDescendsFrom = (
  boneId: string | null,
  ownerId: string,
  boneParents?: ReadonlyMap<string, string | null>,
): boolean => {
  const visited = new Set<string>();
  for (let cur = boneId; cur !== null; cur = boneParents?.get(cur) ?? null) {
    if (cur === ownerId) return true;
    if (visited.has(cur)) break;
    visited.add(cur);
  }
  return false;
};

const boneOwnedSolids = (
  ownerId: string | null,
  solids: readonly AuditObb[],
  boneParents?: ReadonlyMap<string, string | null>,
): readonly AuditObb[] => {
  if (ownerId === null) return solids;
  return solids.filter((s) => boneIsOrDescendsFrom(s.parentId, ownerId, boneParents));
};

const planeOverhangsSolids = (
  plane: AuditObb,
  solids: readonly AuditObb[],
  margin: number,
): boolean => {
  if (solids.length === 0) return true;
  if (plane.expressionPlacement === 'corner_wrap') {
    return (
      pointsOverhang(planeMidAnchors(plane), solids, margin) ||
      pointsOverhang(planeMidCorners(plane), solids, margin + plane.half[0] * Math.SQRT1_2)
    );
  }
  return pointsOverhang(planeMidCorners(plane), solids, margin);
};

/** Return sorted active expression_slot node IDs whose corners exceed `margin` of owning-bone solids. */
export const findOverhangingExpressionPlanes = (
  scene: AuditSceneGeometry,
  margin = 0.5,
): readonly string[] => {
  const exprObbs = scene.obbs.filter((o) => o.isExpression === true);
  if (exprObbs.length === 0) return [];
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const bad = new Set<string>();
  for (const expr of exprObbs) {
    const owned = boneOwnedSolids(expr.parentId, solids, scene.boneParents);
    if (planeOverhangsSolids(expr, owned, margin)) bad.add(expr.nodeId);
  }
  return [...bad].sort(compareText);
};
