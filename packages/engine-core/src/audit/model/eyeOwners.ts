import { indexSolids, type SolidIndex } from './eyeSolids';
import { createLazyValue } from '../../lazy';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './primObb';

const appendOwned = <T>(groups: Map<string, T[]>, parent: string | null, item: T) => {
  if (parent === null) return;
  const group = groups.get(parent) ?? [];
  group.push(item);
  groups.set(parent, group);
};

// Group solids once, then visit only the requested subtree. Restore scene
// order so ties and floating-point sums agree with a scene-order traversal.
const indexOwnedSolids = (scene: AuditSceneGeometry) => {
  const children = new Map<string, string[]>();
  for (const [id, parent] of scene.boneParents ?? []) appendOwned(children, parent, id);
  const solids = scene.obbs.filter((box) => !box.isPlane);
  const direct = new Map<string, number[]>();
  solids.forEach((box, i) => appendOwned(direct, box.parentId, i));
  const cache = new Map<string, readonly AuditObb[]>();
  return (owner: string | null) => {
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

// Head priority follows declaration order, including nested head bones.
const indexHeads = (heads: readonly string[], parents: AuditSceneGeometry['boneParents']) => {
  const priority = new Map<string, number>();
  heads.forEach((id, i) => {
    priority.set(id, priority.get(id) ?? i);
  });
  const cache = new Map<string, number>();
  return (parent: string | null) => {
    const path = new Set<string>();
    let id: string | null = parent;
    while (id !== null && !cache.has(id) && !path.has(id)) {
      path.add(id);
      id = parents?.get(id) ?? null;
    }
    let best = id === null ? Infinity : (cache.get(id) ?? Infinity);
    for (const ancestor of [...path].reverse()) {
      best = Math.min(best, priority.get(ancestor) ?? Infinity);
      cache.set(ancestor, best);
    }
    return heads[best];
  };
};

export const indexEyeOwners = (scene: AuditSceneGeometry, heads: readonly string[]) => {
  const solids = createLazyValue(() => indexOwnedSolids(scene));
  const expressions = createLazyValue(() => scene.obbs.filter((o) => o.isExpression === true));
  const groups = new Map<string | null, SolidIndex>();
  const spatial = (parent: string | null) => {
    let result = groups.get(parent);
    if (!result) groups.set(parent, (result = indexSolids(solids()(parent))));
    return result;
  };
  const head = createLazyValue(() => indexHeads(heads, scene.boneParents));
  return {
    expressions,
    spatial,
    solids: (parent: string | null) => solids()(parent),
    head: (parent: string | null) => head()(parent),
  };
};
export type EyeOwners = ReturnType<typeof indexEyeOwners>;
