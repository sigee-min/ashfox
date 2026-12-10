import type { ProjectDocument } from './model/document';
import type { SceneGraph, SceneNode } from './model/scene';

const resolveSceneNodeEffectiveVisibility = (
  nodes: SceneGraph['nodes'],
  startNodeId: string,
  memo: Map<string, boolean>,
  visiting: Set<string>,
): boolean => {
  const cachedStart = memo.get(startNodeId);
  if (cachedStart !== undefined) return cachedStart;

  const trail: string[] = [];
  let currentId: string | null = startNodeId;
  let visible = false;

  while (currentId !== null) {
    const cached = memo.get(currentId);
    if (cached !== undefined) {
      visible = cached;
      break;
    }
    if (visiting.has(currentId)) {
      visible = false;
      break;
    }
    const node: SceneNode | undefined = Object.hasOwn(nodes, currentId)
      ? nodes[currentId]
      : undefined;
    if (!node || !node.visible) {
      memo.set(currentId, false);
      visible = false;
      break;
    }
    visiting.add(currentId);
    trail.push(currentId);
    const parentId: string | null = node.parentId;
    if (parentId === null) {
      visible = true;
      break;
    }
    currentId = parentId;
  }

  for (const id of trail) {
    visiting.delete(id);
    memo.set(id, visible);
  }
  return visible;
};

export const isSceneNodeEffectivelyVisible = (document: ProjectDocument, nodeId: string): boolean =>
  resolveSceneNodeEffectiveVisibility(document.scene.nodes, nodeId, new Map(), new Set());

export const effectivelyVisibleGraphNodeIds = (scene: SceneGraph): ReadonlySet<string> => {
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const visibleIds = new Set<string>();
  for (const nodeId of Object.keys(scene.nodes)) {
    if (resolveSceneNodeEffectiveVisibility(scene.nodes, nodeId, memo, visiting)) {
      visibleIds.add(nodeId);
    }
  }
  return visibleIds;
};

export const effectivelyVisibleSceneNodeIds = (document: ProjectDocument): ReadonlySet<string> =>
  effectivelyVisibleGraphNodeIds(document.scene);
