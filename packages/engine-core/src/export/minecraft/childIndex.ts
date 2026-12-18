import { compareText } from '@ashfox/internal-contracts';
import type { BoneNode, CubeNode, LocatorNode, PlaneNode, ProjectDocument } from '../../model';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';

interface VisibleChildren {
  readonly cubes: readonly CubeNode[];
  readonly planes: readonly PlaneNode[];
  readonly locators: readonly LocatorNode[];
}

interface VisibleChildrenDraft {
  readonly cubes: CubeNode[];
  readonly planes: PlaneNode[];
  readonly locators: LocatorNode[];
}

/** Effectively visible nodes of one export; every list is ordered by node ID. */
export interface VisibleChildIndex {
  readonly bones: readonly BoneNode[];
  /** Children of one parent; `null` selects the loose nodes at the scene root. */
  readonly childrenOf: (parentId: string | null) => VisibleChildren;
}

const NO_CHILDREN: VisibleChildren = { cubes: [], planes: [], locators: [] };

const sortById = (nodes: { readonly id: string }[]): void => {
  nodes.sort((left, right) => compareText(left.id, right.id));
};

const addChild = (
  byParent: Map<string | null, VisibleChildrenDraft>,
  node: CubeNode | PlaneNode | LocatorNode,
): void => {
  let children = byParent.get(node.parentId);
  if (children === undefined) {
    children = { cubes: [], planes: [], locators: [] };
    byParent.set(node.parentId, children);
  }
  if (node.kind === 'cube') children.cubes.push(node);
  else if (node.kind === 'plane') children.planes.push(node);
  else children.locators.push(node);
};

/** Group the visible scene by parent and kind in one pass over the node record. */
export const buildVisibleChildIndex = (
  document: ProjectDocument,
  visibleNodeIds: ReadonlySet<string> = effectivelyVisibleSceneNodeIds(document),
): VisibleChildIndex => {
  const bones: BoneNode[] = [];
  const byParent = new Map<string | null, VisibleChildrenDraft>();
  for (const node of Object.values(document.scene.nodes)) {
    if (!visibleNodeIds.has(node.id)) continue;
    if (node.kind === 'bone') bones.push(node);
    else if (node.kind === 'cube' || node.kind === 'plane' || node.kind === 'locator')
      addChild(byParent, node);
  }
  sortById(bones);
  for (const children of byParent.values()) {
    sortById(children.cubes);
    sortById(children.planes);
    sortById(children.locators);
  }
  return { bones, childrenOf: (parentId) => byParent.get(parentId) ?? NO_CHILDREN };
};
