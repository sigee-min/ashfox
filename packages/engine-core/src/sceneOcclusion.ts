import { buildBoxTree, type AxisBox, type BoxTree } from "./boxTree";
import {
  CUBE_FACE_DIRECTIONS,
  collectAnimatedNodeIds,
  type CubeNode,
  type ProjectDocument,
  type Vec3,
} from "./model";
import { effectivelyVisibleSceneNodeIds } from "./sceneVisibility";
import { compareText } from "@ashfox/internal-contracts";

interface FullyOccludedCube {
  innerId: string;
  outerId: string;
}

interface OcclusionEntry extends AxisBox {
  readonly id: string;
  readonly parentId: string | null;
  readonly volume: number;
  readonly opaque: boolean;
}

const EPSILON = 0.000001;

const hasIdentityRotationAndScale = (cube: CubeNode): boolean =>
  Math.abs(cube.transform.rotation[0]) <= EPSILON &&
  Math.abs(cube.transform.rotation[1]) <= EPSILON &&
  Math.abs(cube.transform.rotation[2]) <= EPSILON &&
  Math.abs(cube.transform.scale[0] - 1) <= EPSILON &&
  Math.abs(cube.transform.scale[1] - 1) <= EPSILON &&
  Math.abs(cube.transform.scale[2] - 1) <= EPSILON;

const isTextureOpaque = (
  document: ProjectDocument,
  textureId: string,
  cache: Map<string, boolean>,
): boolean => {
  const cached = cache.get(textureId);
  if (cached !== undefined) return cached;
  const texture = document.textures[textureId];
  const opaque =
    texture?.renderMode === "default" &&
    texture.raster !== undefined &&
    texture.raster.backgroundAlpha === 255 &&
    texture.raster.canvasDetails.every((detail) => detail.alpha === 255);
  cache.set(textureId, opaque);
  return opaque;
};

const isOpaqueTexturedCube = (
  document: ProjectDocument,
  cube: CubeNode,
  textureCache: Map<string, boolean>,
): boolean => {
  for (const direction of CUBE_FACE_DIRECTIONS) {
    const face = cube.faces[direction];
    if (!face.enabled || face.textureId === null) return false;
    if (!isTextureOpaque(document, face.textureId, textureCache)) return false;
  }
  return true;
};

const toOcclusionEntry = (
  document: ProjectDocument,
  cube: CubeNode,
  textureCache: Map<string, boolean>,
): OcclusionEntry | null => {
  if (cube.geometryMode !== "axis-box") return null;
  const { position } = cube.transform;
  const { from, to } = cube.bounds;
  const inf = cube.inflate;
  const min: Vec3 = [
    from[0] + position[0] - inf,
    from[1] + position[1] - inf,
    from[2] + position[2] - inf,
  ];
  const max: Vec3 = [
    to[0] + position[0] + inf,
    to[1] + position[1] + inf,
    to[2] + position[2] + inf,
  ];
  const dx = max[0] - min[0];
  const dy = max[1] - min[1];
  const dz = max[2] - min[2];
  if (dx <= EPSILON || dy <= EPSILON || dz <= EPSILON) return null;
  return {
    id: cube.id,
    parentId: cube.parentId,
    min,
    max,
    volume: dx * dy * dz,
    opaque: isOpaqueTexturedCube(document, cube, textureCache),
  };
};

const contains = (outer: AxisBox, inner: AxisBox): boolean =>
  outer.min[0] <= inner.min[0] + EPSILON &&
  outer.min[1] <= inner.min[1] + EPSILON &&
  outer.min[2] <= inner.min[2] + EPSILON &&
  outer.max[0] >= inner.max[0] - EPSILON &&
  outer.max[1] >= inner.max[1] - EPSILON &&
  outer.max[2] >= inner.max[2] - EPSILON;

const canOcclude = (outer: OcclusionEntry, inner: OcclusionEntry): boolean =>
  outer.id !== inner.id &&
  !(outer.volume < inner.volume - EPSILON) &&
  !(Math.abs(outer.volume - inner.volume) <= EPSILON && outer.id >= inner.id);

/** Total ranking order: smaller volume first, then stable ID order. */
const ranksBefore = (left: OcclusionEntry, right: OcclusionEntry): boolean =>
  left.volume < right.volume ||
  (left.volume === right.volume && compareText(left.id, right.id) < 0);

/** A box tree whose subtrees know their best-ranked entry and whose leaves are rank-sorted. */
type RankedTree = AxisBox & { readonly lead: OcclusionEntry } & (
    | { readonly entries: readonly OcclusionEntry[] }
    | { readonly left: RankedTree; readonly right: RankedTree }
  );

const rankTree = (tree: BoxTree<OcclusionEntry>): RankedTree => {
  if ("left" in tree) {
    const left = rankTree(tree.left);
    const right = rankTree(tree.right);
    const lead = ranksBefore(right.lead, left.lead) ? right.lead : left.lead;
    return { min: tree.min, max: tree.max, lead, left, right };
  }
  const entries = [...tree.entries].sort((left, right) =>
    ranksBefore(left, right) ? -1 : ranksBefore(right, left) ? 1 : 0,
  );
  return { min: tree.min, max: tree.max, lead: entries[0]!, entries };
};

interface EnclosureSearch {
  readonly inner: OcclusionEntry;
  readonly onSearchVisit: (() => void) | undefined;
  best: OcclusionEntry | null;
}

const canImprove = (
  search: EnclosureSearch,
  candidate: OcclusionEntry,
): boolean => search.best === null || ranksBefore(candidate, search.best);

/** Best-first descent; a subtree whose lead cannot outrank the current best is pruned. */
const searchEnclosure = (tree: RankedTree, search: EnclosureSearch): void => {
  search.onSearchVisit?.();
  if (!canImprove(search, tree.lead) || !contains(tree, search.inner)) return;
  if ("left" in tree) {
    const leftFirst = !ranksBefore(tree.right.lead, tree.left.lead);
    searchEnclosure(leftFirst ? tree.left : tree.right, search);
    searchEnclosure(leftFirst ? tree.right : tree.left, search);
    return;
  }
  for (const outer of tree.entries) {
    search.onSearchVisit?.();
    if (!canImprove(search, outer)) return;
    if (contains(outer, search.inner) && canOcclude(outer, search.inner)) {
      search.best = outer;
      return;
    }
  }
};

const collectOcclusionEntries = (document: ProjectDocument) => {
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  const animatedNodeIds = collectAnimatedNodeIds(document);
  const textureCache = new Map<string, boolean>();
  const entries: OcclusionEntry[] = [];
  const opaqueByParent = new Map<string | null, OcclusionEntry[]>();

  for (const node of Object.values(document.scene.nodes)) {
    if (
      node.kind !== "cube" ||
      !visibleNodeIds.has(node.id) ||
      animatedNodeIds.has(node.id) ||
      !hasIdentityRotationAndScale(node)
    ) {
      continue;
    }
    const entry = toOcclusionEntry(document, node, textureCache);
    if (entry === null) continue;
    entries.push(entry);
    // An indeterminate volume cannot win the ranking or contribute usable bounds.
    if (!entry.opaque || Number.isNaN(entry.volume)) continue;
    const siblings = opaqueByParent.get(entry.parentId);
    if (siblings) siblings.push(entry);
    else opaqueByParent.set(entry.parentId, [entry]);
  }
  return { entries, opaqueByParent };
};

/** The optional observer counts visits to both subtree bounds and leaf entries. */
export const findFullyOccludedCubes = (
  document: ProjectDocument,
  onSearchVisit?: () => void,
): readonly FullyOccludedCube[] => {
  const { entries, opaqueByParent } = collectOcclusionEntries(document);
  const trees = new Map<string | null, RankedTree>();
  for (const [parentId, occluders] of opaqueByParent) {
    trees.set(parentId, rankTree(buildBoxTree(occluders)));
  }
  entries.sort((left, right) => compareText(left.id, right.id));
  const result: FullyOccludedCube[] = [];
  for (const inner of entries) {
    const tree = trees.get(inner.parentId);
    if (tree === undefined) continue;
    const search: EnclosureSearch = { inner, onSearchVisit, best: null };
    searchEnclosure(tree, search);
    const outer = search.best;
    if (outer !== null) result.push({ innerId: inner.id, outerId: outer.id });
  }
  return result;
};
