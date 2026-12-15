import { closestPointOnObb, pointDistanceToObb } from './exprAudit';
import type { AuditSuggestedFix } from '../contract';
import { round2 } from '@ashfox/internal-contracts';
import type { ObbBroadPhase } from './broadPhase';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './primObb';
import { inverseObbOriginDelta, type PosedTransform } from './poseObb';
import { findEnclosingOpaqueSolid } from './silhouette';

/**
 * Builds a joint-local `origin` fix shifting the first floating part to touch the nearest connected volume.
 */
export const buildFloatingSuggestedFix = (
  obbs: readonly AuditObb[],
  floating: readonly string[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix | undefined => {
  const floatId = floating[0];
  if (!floatId) return undefined;
  const floatSet = new Set(floating);
  const fObb = obbs.find((o) => o.nodeId === floatId);
  const mains = obbs.filter((o) => !floatSet.has(o.nodeId));
  if (!fObb || mains.length === 0) {
    return {
      target: floatId,
      field: 'at',
      hint: `Attach floating part "${floatId}" to the main connected volume within 0.15u.`,
    };
  }
  let nearest = mains[0]!;
  let minDist = pointDistanceToObb(fObb.center, nearest);
  for (let i = 1; i < mains.length; i += 1) {
    const d = pointDistanceToObb(fObb.center, mains[i]!);
    if (d < minDist) {
      minDist = d;
      nearest = mains[i]!;
    }
  }
  const onMain = closestPointOnObb(fObb.center, nearest);
  const onFloat = closestPointOnObb(onMain, fObb);
  const delta = inverseObbOriginDelta(
    [onMain[0] - onFloat[0], onMain[1] - onFloat[1], onMain[2] - onFloat[2]],
    fObb,
    fObb.parentId ? restWorld.get(fObb.parentId) : undefined,
  );
  return {
    target: floatId,
    field: 'at',
    delta,
    hint: `Shift floating part "${floatId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to connect with "${nearest.nodeId}".`,
  };
};

/**
 * Builds a joint-local `origin` fix lifting a buried cube out of its enclosing solid.
 */
export const buildBuriedSuggestedFix = (
  index: ObbBroadPhase,
  buried: readonly string[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditSuggestedFix | undefined => {
  const buriedId = buried[0];
  if (!buriedId) return undefined;
  const inner = index.obbs.find((o) => o.nodeId === buriedId);
  const outer = inner ? findEnclosingOpaqueSolid(inner, index) : undefined;
  if (!inner || !outer) {
    return {
      target: buriedId,
      field: 'at',
      hint: `Expose or remove buried cube "${buriedId}".`,
    };
  }
  const dy = outer.aabbMax[1] - inner.aabbMin[1] + 0.1;
  const delta = inverseObbOriginDelta(
    [0, dy, 0],
    inner,
    inner.parentId ? restWorld.get(inner.parentId) : undefined,
  );
  return {
    target: buriedId,
    field: 'at',
    delta,
    hint: `Shift buried cube "${buriedId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) out of "${outer.nodeId}" or remove it.`,
  };
};

const ownerGroundDelta = (
  obb: AuditObb,
  worldDelta: readonly [number, number, number],
  restWorld: ReadonlyMap<string, PosedTransform>,
): readonly [number, number, number] =>
  inverseObbOriginDelta(worldDelta, obb, obb.parentId ? restWorld.get(obb.parentId) : undefined);

const collectGroundDeltas = (
  obbs: readonly AuditObb[],
  worldDelta: readonly [number, number, number],
  restWorld: ReadonlyMap<string, PosedTransform>,
): {
  readonly lowest: AuditObb | undefined;
  readonly byDelta: ReadonlyMap<
    string,
    {
      readonly delta: readonly [number, number, number];
      readonly owners: string[];
    }
  >;
} => {
  let lowest = obbs[0];
  const byDelta = new Map<
    string,
    {
      readonly delta: readonly [number, number, number];
      readonly owners: string[];
    }
  >();
  for (const obb of obbs) {
    if (lowest && obb.aabbMin[1] < lowest.aabbMin[1]) lowest = obb;
    const d = ownerGroundDelta(obb, worldDelta, restWorld);
    const key = d.join(',');
    const owner = obb.parentId ?? 'root';
    const entry = byDelta.get(key) ?? { delta: d, owners: [] };
    if (!entry.owners.includes(owner)) entry.owners.push(owner);
    byDelta.set(key, entry);
  }
  return { lowest, byDelta };
};

/**
 * Builds a joint-local ground-contact fix converting the world Y shift through owning rest bone transforms.
 */
export const buildGroundSuggestedFix = (
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
): {
  readonly suggestedFix: AuditSuggestedFix;
  readonly targets: readonly string[];
} => {
  const groundDy = -scene.worldMin[1];
  const worldDelta: readonly [number, number, number] = [0, groundDy, 0];
  const { lowest, byDelta } = collectGroundDeltas(scene.obbs, worldDelta, restWorld);
  const lowDelta = lowest
    ? ownerGroundDelta(lowest, worldDelta, restWorld)
    : ([0, round2(groundDy), 0] as const);
  if (byDelta.size <= 1) {
    return {
      targets: [],
      suggestedFix: {
        target: 'geometry',
        field: 'at',
        delta: lowDelta,
        hint: `Shift authored geometry origins by (${lowDelta[0]}u, ${lowDelta[1]}u, ${lowDelta[2]}u) so minY rests at 0u.`,
      },
    };
  }
  const perOwner = [...byDelta.values()].map(
    (e) => `${e.owners.join(',')}: (${e.delta[0]}u, ${e.delta[1]}u, ${e.delta[2]}u)`,
  );
  const target = lowest?.nodeId ?? 'geometry';
  return {
    targets: perOwner.slice(0, 6),
    suggestedFix: {
      target,
      field: 'at',
      delta: lowDelta,
      hint: `Shift "${target}" origin by (${lowDelta[0]}u, ${lowDelta[1]}u, ${lowDelta[2]}u) (per-bone: ${perOwner.join('; ')}) so minY rests at 0u.`,
    },
  };
};
