import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { PlaneNode } from '../../model/scene';
import type { TextureAlphaMask, TextureAsset } from '../../model/texture';
import type { AuditSuggestedFix } from '../contract';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './primObb';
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

/** Return the closest point on an OBB to `p` in world space. */
export const closestPointOnObb = (p: Vec3, obb: AuditObb): Vec3 => {
  const dx = p[0] - obb.center[0];
  const dy = p[1] - obb.center[1];
  const dz = p[2] - obb.center[2];
  const clampAxis = (ax: Vec3, half: number): number => {
    const proj = dx * ax[0] + dy * ax[1] + dz * ax[2];
    return Math.max(-half, Math.min(half, proj));
  };
  const cx = clampAxis(obb.ax, obb.half[0]);
  const cy = clampAxis(obb.ay, obb.half[1]);
  const cz = clampAxis(obb.az, obb.half[2]);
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

const appendOwned = <T>(groups: Map<string, T[]>, parent: string | null, item: T) => {
  if (parent === null) return;
  const group = groups.get(parent) ?? [];
  group.push(item);
  groups.set(parent, group);
};

// Group solids once, then visit only the requested subtree. Restore scene
// order so ties and floating-point sums agree with a scene-order traversal.
export const indexOwnedSolids = (scene: AuditSceneGeometry) => {
  const children = new Map<string, string[]>();
  for (const [id, parent] of scene.boneParents ?? []) appendOwned(children, parent, id);
  const solids = scene.obbs.filter((box) => !box.isPlane && !box.isExpression);
  const direct = new Map<string, number[]>();
  solids.forEach((box, i) => appendOwned(direct, box.parentId, i));
  return (owner: string | null) => {
    if (owner === null) return solids;
    const pending = new Set([owner]);
    const indices: number[] = [];
    for (const id of pending) {
      for (const i of direct.get(id) ?? []) indices.push(i);
      for (const child of children.get(id) ?? []) pending.add(child);
    }
    return indices.sort((a, b) => a - b).map((i) => solids[i]!);
  };
};

const boneOwnedSolids = (
  ownerId: string | null,
  solids: readonly AuditObb[],
  boneParents?: ReadonlyMap<string, string | null>,
): readonly AuditObb[] => {
  if (ownerId === null) return solids;
  return solids.filter((s) => boneIsOrDescendsFrom(s.parentId, ownerId, boneParents));
};

const worstOverhangSample = (
  points: readonly Vec3[],
  solids: readonly AuditObb[],
  margin: number,
): { readonly pt: Vec3; readonly solid: AuditObb; readonly dist: number } | null => {
  let worst: { readonly pt: Vec3; readonly solid: AuditObb; readonly dist: number } | null = null;
  for (const pt of points) {
    let nearest = solids[0]!;
    let minDist = pointDistanceToObb(pt, nearest);
    for (let i = 1; i < solids.length; i += 1) {
      const d = pointDistanceToObb(pt, solids[i]!);
      if (d < minDist) {
        minDist = d;
        nearest = solids[i]!;
      }
    }
    if (minDist > margin && (!worst || minDist > worst.dist)) {
      worst = { pt, solid: nearest, dist: minDist };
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
  const field = plane.expressionPlacement === 'corner_wrap' ? 'position' : 'origin';
  return {
    target: plane.nodeId,
    field,
    delta,
    hint: `Shift expression_slot "${plane.nodeId}" ${field} by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) toward "${hit.solid.nodeId}".`,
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
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const details = new Map<string, OverhangingExpressionDetail>();
  for (const expr of exprObbs) {
    if (details.has(expr.nodeId)) continue;
    const owned = boneOwnedSolids(expr.parentId, solids, scene.boneParents);
    const suggestedFix = buildOverhangFix(expr, owned, margin, restWorld);
    if (suggestedFix) details.set(expr.nodeId, { nodeId: expr.nodeId, suggestedFix });
  }
  return [...details.values()].sort((a, b) => compareText(a.nodeId, b.nodeId));
};

const obbSampleCorners = (obb: AuditObb): readonly Vec3[] => {
  if (obb.corners.length > 0) return obb.corners;
  const out: Vec3[] = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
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
    }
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
  let u0 = Infinity;
  let u1 = -Infinity;
  let v0 = Infinity;
  let v1 = -Infinity;
  let n0 = Infinity;
  let n1 = -Infinity;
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
  if (box.n1 <= 0.18 || box.n0 >= 6.0 || hu <= 1e-4 || hv <= 1e-4) return 0;
  const fullU = spanOverlap(box.u0, box.u1, -hu, hu);
  const fullV = spanOverlap(box.v0, box.v1, -hv, hv);
  const totalRatio = (fullU * fullV) / (4 * hu * hv);
  const coreU = spanOverlap(box.u0, box.u1, -0.75 * hu, 0.75 * hu);
  const coreV = spanOverlap(box.v0, box.v1, -0.4 * hv, 0.2 * hv);
  const coreRatio = (coreU * coreV) / (1.5 * hu * 0.6 * hv);
  return totalRatio >= 0.36 || coreRatio >= 0.18 ? Math.max(totalRatio, coreRatio) : 0;
};

const buildOcclusionFix = (
  expr: AuditObb,
  occluder: AuditObb,
  box: ExprLocalBox,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix => {
  const hv = expr.half[1];
  const vMid = (box.v0 + box.v1) * 0.5;
  const shiftV = vMid <= 0 ? -(box.v1 + 0.4 * hv + 0.1) : 0.2 * hv - box.v0 + 0.1;
  const worldDelta: Vec3 = [expr.ay[0] * shiftV, expr.ay[1] * shiftV, expr.ay[2] * shiftV];
  const delta = inverseObbOriginDelta(
    worldDelta,
    occluder,
    occluder.parentId ? restWorld.get(occluder.parentId) : undefined,
  );
  return {
    target: occluder.nodeId,
    field: 'origin',
    delta,
    hint: `Shift "${occluder.nodeId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) so it does not occlude expression_slot "${expr.nodeId}".`,
  };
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
    const box = projectCubeOntoExpr(cube, expr);
    const score = measureFrontOcclusion(box, expr.half[0], expr.half[1]);
    if (score <= bestScore) continue;
    bestScore = score;
    best = {
      nodeId: expr.nodeId,
      occluderId: cube.nodeId,
      suggestedFix: buildOcclusionFix(expr, cube, box, restWorld),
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
  const cubes = scene.obbs.filter(isOpaqueCubeOccluder);
  if (cubes.length === 0) return [];
  const details = new Map<string, OccludedExpressionDetail>();
  for (const expr of exprObbs) {
    if (details.has(expr.nodeId)) continue;
    const ownedCubes = boneOwnedSolids(expr.parentId, cubes, scene.boneParents);
    const hit = findWorstExprOccluder(expr, ownedCubes, restWorld);
    if (hit) details.set(expr.nodeId, hit);
  }
  return [...details.values()].sort((a, b) => compareText(a.nodeId, b.nodeId));
};

interface PinprickEyeDetail {
  readonly nodeId: string;
  readonly eyeAreaU2: number;
  readonly skullAreaU2: number;
  readonly ratio: number;
  readonly suggestedFix: AuditSuggestedFix;
}

export const MIN_EYE_AREA_U2 = 2.0;
export const MIN_EYE_SKULL_RATIO = 0.04;

const findMaskedNeutralChart = (
  node: PlaneNode,
  textures: Readonly<Record<string, TextureAsset>>,
): TextureAlphaMask | null => {
  const face = node.faces.front;
  if (!face.enabled || !face.textureId || !face.uv) return null;
  const masks = textures[face.textureId]?.raster?.alphaMasks;
  if (!masks || masks.length === 0) return null;
  const x0 = Math.min(face.uv[0], face.uv[2]);
  const x1 = Math.max(face.uv[0], face.uv[2]);
  const y0 = Math.min(face.uv[1], face.uv[3]);
  const y1 = Math.max(face.uv[1], face.uv[3]);
  for (const m of masks) {
    if (m.x < x1 && m.x + m.width > x0 && m.y < y1 && m.y + m.height > y0) return m;
  }
  return null;
};

const countMaskOpaqueBits = (bits: string): number => {
  let ones = 0;
  for (let i = 0; i < bits.length; i += 1) {
    if (bits[i] === '1') ones += 1;
  }
  return ones;
};

const selectSkull = (
  preferred: string | null,
  expr: AuditObb,
  cubes: readonly AuditObb[],
  boneParents?: ReadonlyMap<string, string | null>,
) => {
  let best: (ExprLocalBox & { readonly area: number; readonly cube: AuditObb }) | undefined;
  for (const cube of boneOwnedSolids(expr.parentId, cubes, boneParents)) {
    const box = projectCubeOntoExpr(cube, expr);
    const area = (box.u1 - box.u0) * (box.v1 - box.v0);
    if (!best || area > best.area || (area === best.area && cube.nodeId === preferred))
      best = { ...box, area, cube };
  }
  return best;
};

export const largestSkullProjection = (
  expr: AuditObb,
  cubes: readonly AuditObb[],
  parents?: ReadonlyMap<string, string | null>,
) => selectSkull(expr.nodeId, expr, cubes, parents);

// Translation preserves projected area. Cache the first maximum for this
// orientation, then reproject relative to the stamp and prefer itself on ties.
export const indexSkulls = (scene: AuditSceneGeometry) => {
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const winners = new Map<string, AuditObb>();
  return (frame: AuditObb, source: AuditObb) => {
    const key = JSON.stringify([frame.parentId, frame.ax, frame.ay]);
    let winner = winners.get(key);
    if (!winner) {
      winner = selectSkull(null, frame, solids, scene.boneParents)?.cube;
      if (!winner) return;
      winners.set(key, winner);
    }
    return largestSkullProjection(
      frame,
      winner === source ? [source] : [winner, source],
      scene.boneParents,
    );
  };
};

const evaluatePinprickEyeSlot = (
  expr: AuditObb,
  model: CompiledModel,
  cubes: readonly AuditObb[],
  boneParents?: ReadonlyMap<string, string | null>,
): PinprickEyeDetail | null => {
  const node = model.scene.nodes[expr.nodeId];
  if (!node || node.kind !== 'plane') return null;
  const mask = findMaskedNeutralChart(node, model.textures);
  if (!mask) return null;
  const total = mask.width * mask.height;
  const ones = countMaskOpaqueBits(mask.bits);
  if (total <= 0 || ones <= 0 || ones >= total) return null;
  const eyeAreaU2 = expr.half[0] * expr.half[1] * 4 * (ones / total);
  const skullAreaU2 = largestSkullProjection(expr, cubes, boneParents)?.area ?? 0;
  if (skullAreaU2 <= 1e-4) return null;
  const ratio = eyeAreaU2 / skullAreaU2;
  if (eyeAreaU2 >= MIN_EYE_AREA_U2 && ratio >= MIN_EYE_SKULL_RATIO) return null;
  return {
    nodeId: expr.nodeId,
    eyeAreaU2,
    skullAreaU2,
    ratio,
    suggestedFix: {
      target: expr.nodeId,
      field: 'surface',
      hint: `Enlarge eye stamp and coverage on "${expr.nodeId}" to >= ${MIN_EYE_AREA_U2}u^2 and >= ${(MIN_EYE_SKULL_RATIO * 100).toFixed(0)}% of skull face area (got ${eyeAreaU2.toFixed(2)}u^2, ${(ratio * 100).toFixed(1)}%).`,
    },
  };
};

/** Detect masked eye `expression_slot` panels whose painted eye glyphs are tiny pinpricks relative to the skull face. */
export const findPinprickEyeSlots = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
): readonly PinprickEyeDetail[] => {
  const exprObbs = scene.obbs.filter((o) => o.isExpression === true);
  const cubes = scene.obbs.filter(isOpaqueCubeOccluder);
  if (exprObbs.length === 0 || cubes.length === 0) return [];
  const seen = new Set<string>();
  const out: PinprickEyeDetail[] = [];
  for (const expr of exprObbs) {
    if (seen.has(expr.nodeId)) continue;
    seen.add(expr.nodeId);
    const detail = evaluatePinprickEyeSlot(expr, model, cubes, scene.boneParents);
    if (detail) out.push(detail);
  }
  return out.sort((a, b) => compareText(a.nodeId, b.nodeId));
};
