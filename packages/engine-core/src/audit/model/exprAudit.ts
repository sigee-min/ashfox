import { compareText } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../model/identity';
import type { AuditSuggestedFix } from '../contract';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import { inverseObbOriginDelta, inversePoseDelta, type PosedTransform } from './poseObb';

interface OverhangingExpressionDetail {
  readonly nodeId: string;
  readonly suggestedFix: AuditSuggestedFix;
}

interface OccludedExpressionDetail {
  readonly nodeId: string;
  readonly occluderId: string;
  readonly suggestedFix: AuditSuggestedFix;
}

const OCCLUSION_NEAR = 0.18;
const OCCLUSION_FAR = 6;

/** Return the closest point on an OBB to `p` in world space. */
export const closestPointOnObb = (p: Vec3, obb: AuditObb): Vec3 => {
  const dx = p[0] - obb.center[0];
  const dy = p[1] - obb.center[1];
  const dz = p[2] - obb.center[2];
  const clamp = (ax: Vec3, half: number): number =>
    Math.max(-half, Math.min(half, dx * ax[0] + dy * ax[1] + dz * ax[2]));
  const cx = clamp(obb.ax, obb.half[0]);
  const cy = clamp(obb.ay, obb.half[1]);
  const cz = clamp(obb.az, obb.half[2]);
  return [
    obb.center[0] + cx * obb.ax[0] + cy * obb.ay[0] + cz * obb.az[0],
    obb.center[1] + cx * obb.ax[1] + cy * obb.ay[1] + cz * obb.az[1],
    obb.center[2] + cx * obb.ax[2] + cy * obb.ay[2] + cz * obb.az[2],
  ];
};

/** Compute Euclidean distance from world point `p` to an OBB. */
export const pointDistanceToObb = (p: Vec3, obb: AuditObb): number => {
  const dx = p[0] - obb.center[0];
  const dy = p[1] - obb.center[1];
  const dz = p[2] - obb.center[2];
  const ox = Math.max(0, Math.abs(dx * obb.ax[0] + dy * obb.ax[1] + dz * obb.ax[2]) - obb.half[0]);
  const oy = Math.max(0, Math.abs(dx * obb.ay[0] + dy * obb.ay[1] + dz * obb.ay[2]) - obb.half[1]);
  const oz = Math.max(0, Math.abs(dx * obb.az[0] + dy * obb.az[1] + dz * obb.az[2]) - obb.half[2]);
  return Math.hypot(ox, oy, oz);
};

/** Return true when `boneId` equals or descends from `ownerId` in `boneParents`. */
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

const createOwnedSolidsLookup = (scene: AuditSceneGeometry) => {
  const children = new Map<string, string[]>();
  for (const [id, parent] of scene.boneParents ?? []) {
    if (parent === null) continue;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  const solids = scene.obbs.filter((box) => !box.isPlane);
  const direct = new Map<string, number[]>();
  solids.forEach((box, i) => {
    if (box.parentId === null) return;
    const list = direct.get(box.parentId) ?? [];
    list.push(i);
    direct.set(box.parentId, list);
  });
  const cache = new Map<string, readonly AuditObb[]>();
  return (owner: string | null): readonly AuditObb[] => {
    if (owner === null) return solids;
    const cached = cache.get(owner);
    if (cached) return cached;
    const pending = new Set([owner]);
    const indices: number[] = [];
    for (const id of pending) {
      direct.get(id)?.forEach((i) => indices.push(i));
      children.get(id)?.forEach((child) => pending.add(child));
    }
    const result = indices.sort((a, b) => a - b).map((i) => solids[i]!);
    cache.set(owner, result);
    return result;
  };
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

const nearestSolid = (pt: Vec3, solids: readonly AuditObb[]) => {
  let best: { readonly solid: AuditObb; readonly dist: number } | undefined;
  for (const solid of solids) {
    const dist = pointDistanceToObb(pt, solid);
    if (!best || dist < best.dist) best = { solid, dist };
  }
  return best;
};

const worstOverhangSample = (
  points: readonly Vec3[],
  solids: readonly AuditObb[],
  margin: number,
) => {
  let worst: { readonly pt: Vec3; readonly solid: AuditObb; readonly dist: number } | null = null;
  for (const pt of points) {
    const hit = nearestSolid(pt, solids);
    if (hit && hit.dist > margin && (!worst || hit.dist > worst.dist)) {
      worst = { pt, solid: hit.solid, dist: hit.dist };
    }
  }
  return worst;
};

const buildOverhangFix = (
  plane: AuditObb,
  solids: readonly AuditObb[],
  margin: number,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix | null => {
  if (solids.length === 0) {
    return {
      target: plane.nodeId,
      field: 'parent',
      hint: `Bind expression_slot "${plane.nodeId}" under a bone that owns solid geometry.`,
    };
  }
  const hit =
    plane.expressionPlacement === 'corner_wrap'
      ? (worstOverhangSample(planeMidAnchors(plane), solids, margin) ??
        worstOverhangSample(planeMidCorners(plane), solids, margin + plane.half[0] * Math.SQRT1_2))
      : worstOverhangSample(planeMidCorners(plane), solids, margin);
  if (!hit) return null;
  const near = closestPointOnObb(hit.pt, hit.solid);
  const delta = inversePoseDelta(
    [near[0] - hit.pt[0], near[1] - hit.pt[1], near[2] - hit.pt[2]],
    plane.parentId ? restWorld.get(plane.parentId) : undefined,
  );
  return {
    target: plane.nodeId,
    field: 'at',
    delta,
    hint: `Shift expression_slot "${plane.nodeId}" at by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) toward "${hit.solid.nodeId}".`,
  };
};

/** Return sorted overhanging expression_slot diagnostics with deterministic correction deltas. */
export const findOverhangingExpressionDetails = (
  scene: AuditSceneGeometry,
  margin = 0.5,
  restWorld: ReadonlyMap<string, PosedTransform> = new Map(),
): readonly OverhangingExpressionDetail[] => {
  const exprObbs = scene.obbs.filter((o) => o.isExpression === true);
  if (exprObbs.length === 0) return [];
  const solidsOf = createOwnedSolidsLookup(scene);
  const details = new Map<string, OverhangingExpressionDetail>();
  for (const expr of exprObbs) {
    if (details.has(expr.nodeId)) continue;
    const suggestedFix = buildOverhangFix(expr, solidsOf(expr.parentId), margin, restWorld);
    if (suggestedFix) details.set(expr.nodeId, { nodeId: expr.nodeId, suggestedFix });
  }
  return [...details.values()].sort((a, b) => compareText(a.nodeId, b.nodeId));
};

const obbSampleCorners = (obb: AuditObb): readonly Vec3[] => {
  if (obb.corners.length > 0) return obb.corners;
  const out: Vec3[] = [];
  for (let i = 0; i < 8; i += 1) {
    const sx = i & 1 ? 1 : -1;
    const sy = i & 2 ? 1 : -1;
    const sz = i & 4 ? 1 : -1;
    out.push([
      obb.center[0] +
        sx * obb.ax[0] * obb.half[0] +
        sy * obb.ay[0] * obb.half[1] +
        sz * obb.az[0] * obb.half[2],
      obb.center[1] +
        sx * obb.ax[1] * obb.half[0] +
        sy * obb.ay[1] * obb.half[1] +
        sz * obb.az[1] * obb.half[2],
      obb.center[2] +
        sx * obb.ax[2] * obb.half[0] +
        sy * obb.ay[2] * obb.half[1] +
        sz * obb.az[2] * obb.half[2],
    ]);
  }
  return out;
};

interface ExprLocalBox {
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
  readonly n0: number;
  readonly n1: number;
}

const projectCubeOntoExpr = (cube: AuditObb, expr: AuditObb): ExprLocalBox => {
  let u0 = Infinity,
    u1 = -Infinity,
    v0 = Infinity,
    v1 = -Infinity,
    n0 = Infinity,
    n1 = -Infinity;
  for (const pt of obbSampleCorners(cube)) {
    const dx = pt[0] - expr.center[0];
    const dy = pt[1] - expr.center[1];
    const dz = pt[2] - expr.center[2];
    const u = dx * expr.ax[0] + dy * expr.ax[1] + dz * expr.ax[2];
    const v = dx * expr.ay[0] + dy * expr.ay[1] + dz * expr.ay[2];
    const n = dx * expr.az[0] + dy * expr.az[1] + dz * expr.az[2];
    u0 = Math.min(u0, u);
    u1 = Math.max(u1, u);
    v0 = Math.min(v0, v);
    v1 = Math.max(v1, v);
    n0 = Math.min(n0, n);
    n1 = Math.max(n1, n);
  }
  return { u0, u1, v0, v1, n0, n1 };
};

const spanOverlap = (a0: number, a1: number, b0: number, b1: number): number =>
  Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

const measureFrontOcclusion = (box: ExprLocalBox, hu: number, hv: number): number => {
  if (box.n1 <= OCCLUSION_NEAR || box.n0 >= OCCLUSION_FAR || hu <= 1e-4 || hv <= 1e-4) return 0;
  const totalRatio =
    (spanOverlap(box.u0, box.u1, -hu, hu) * spanOverlap(box.v0, box.v1, -hv, hv)) / (4 * hu * hv);
  const coreRatio =
    (spanOverlap(box.u0, box.u1, -0.75 * hu, 0.75 * hu) *
      spanOverlap(box.v0, box.v1, -0.4 * hv, 0.2 * hv)) /
    (1.5 * hu * 0.6 * hv);
  return totalRatio >= 0.36 || coreRatio >= 0.18 ? Math.max(totalRatio, coreRatio) : 0;
};

const isOpaqueCubeOccluder = (obb: AuditObb): boolean =>
  !obb.isPlane &&
  (obb.primKind === 'cube' || obb.primKind === undefined) &&
  (obb.opaque || obb.solidOccluder === true);

const findWorstExprOccluder = (
  expr: AuditObb,
  cubes: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): OccludedExpressionDetail | null => {
  let bestScore = 0;
  let best: OccludedExpressionDetail | null = null;
  for (const cube of cubes) {
    if (!isOpaqueCubeOccluder(cube)) continue;
    const box = projectCubeOntoExpr(cube, expr);
    const score = measureFrontOcclusion(box, expr.half[0], expr.half[1]);
    if (score <= bestScore) continue;
    bestScore = score;
    const hv = expr.half[1];
    const shiftV =
      (box.v0 + box.v1) * 0.5 <= 0 ? -(box.v1 + 0.4 * hv + 0.1) : 0.2 * hv - box.v0 + 0.1;
    const delta = inverseObbOriginDelta(
      [expr.ay[0] * shiftV, expr.ay[1] * shiftV, expr.ay[2] * shiftV],
      cube,
      cube.parentId ? restWorld.get(cube.parentId) : undefined,
    );
    best = {
      nodeId: expr.nodeId,
      occluderId: cube.nodeId,
      suggestedFix: {
        target: cube.nodeId,
        field: 'at',
        delta,
        hint: `Shift "${cube.nodeId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) so it does not occlude expression_slot "${expr.nodeId}".`,
      },
    };
  }
  return best;
};

/** Detect head/muzzle/accessory cubes physically occluding active `expression_slot` face areas. */
export const findOccludedExpressionDetails = (
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform> = new Map(),
): readonly OccludedExpressionDetail[] => {
  const exprObbs = scene.obbs.filter((o) => o.isExpression === true);
  if (exprObbs.length === 0) return [];
  const solidsOf = createOwnedSolidsLookup(scene);
  const details = new Map<string, OccludedExpressionDetail>();
  for (const expr of exprObbs) {
    if (details.has(expr.nodeId)) continue;
    const hit = findWorstExprOccluder(expr, solidsOf(expr.parentId), restWorld);
    if (hit) details.set(expr.nodeId, hit);
  }
  return [...details.values()].sort((a, b) => compareText(a.nodeId, b.nodeId));
};
