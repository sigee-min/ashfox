import {
  CUBE_FACE_DIRECTIONS,
  collectAnimatedNodeIds,
  type CubeNode,
  type ProjectDocument,
} from './model';
import { effectivelyVisibleSceneNodeIds } from './sceneVisibility';
import { compareText } from '@ashfox/internal-contracts';

interface FullyOccludedCube {
  innerId: string;
  outerId: string;
}

interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

interface OcclusionEntry extends Bounds {
  readonly id: string;
  readonly parentId: string | null;
  readonly volume: number;
  readonly opaque: boolean;
}

type OccluderTree =
  | { readonly bounds: Bounds; readonly entries: readonly OcclusionEntry[] }
  | { readonly bounds: Bounds; readonly left: OccluderTree; readonly right: OccluderTree };

const EPSILON = 0.000001;
const LEAF_SIZE = 8;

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
    texture?.renderMode === 'default' &&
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
  if (cube.geometryMode !== 'axis-box') return null;
  const px = cube.transform.position[0];
  const py = cube.transform.position[1];
  const pz = cube.transform.position[2];
  const inf = cube.inflate;
  const minX = cube.bounds.from[0] + px - inf;
  const minY = cube.bounds.from[1] + py - inf;
  const minZ = cube.bounds.from[2] + pz - inf;
  const maxX = cube.bounds.to[0] + px + inf;
  const maxY = cube.bounds.to[1] + py + inf;
  const maxZ = cube.bounds.to[2] + pz + inf;
  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  if (dx <= EPSILON || dy <= EPSILON || dz <= EPSILON) return null;
  return {
    id: cube.id,
    parentId: cube.parentId,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    volume: dx * dy * dz,
    opaque: isOpaqueTexturedCube(document, cube, textureCache),
  };
};

const contains = (outer: Bounds, inner: Bounds): boolean =>
  outer.minX <= inner.minX + EPSILON &&
  outer.minY <= inner.minY + EPSILON &&
  outer.minZ <= inner.minZ + EPSILON &&
  outer.maxX >= inner.maxX - EPSILON &&
  outer.maxY >= inner.maxY - EPSILON &&
  outer.maxZ >= inner.maxZ - EPSILON;

const buildOccluderTree = (entries: OcclusionEntry[]): OccluderTree => {
  const first = entries[0]!;
  const bounds = {
    minX: first.minX,
    minY: first.minY,
    minZ: first.minZ,
    maxX: first.maxX,
    maxY: first.maxY,
    maxZ: first.maxZ,
  };
  let highestMinX = first.minX;
  let highestMinY = first.minY;
  let highestMinZ = first.minZ;
  for (const entry of entries) {
    bounds.minX = Math.min(bounds.minX, entry.minX);
    bounds.minY = Math.min(bounds.minY, entry.minY);
    bounds.minZ = Math.min(bounds.minZ, entry.minZ);
    bounds.maxX = Math.max(bounds.maxX, entry.maxX);
    bounds.maxY = Math.max(bounds.maxY, entry.maxY);
    bounds.maxZ = Math.max(bounds.maxZ, entry.maxZ);
    highestMinX = Math.max(highestMinX, entry.minX);
    highestMinY = Math.max(highestMinY, entry.minY);
    highestMinZ = Math.max(highestMinZ, entry.minZ);
  }
  if (entries.length <= LEAF_SIZE) return { bounds, entries };

  // Split along the widest spread of lower corners, even when boxes share one axis.
  const spreadX = highestMinX - bounds.minX || 0;
  const spreadY = highestMinY - bounds.minY || 0;
  const spreadZ = highestMinZ - bounds.minZ || 0;
  const axis =
    spreadX >= spreadY && spreadX >= spreadZ ? 'minX' : spreadY >= spreadZ ? 'minY' : 'minZ';
  entries.sort((left, right) => left[axis] - right[axis]);
  const middle = Math.floor(entries.length / 2);
  return {
    bounds,
    left: buildOccluderTree(entries.slice(0, middle)),
    right: buildOccluderTree(entries.slice(middle)),
  };
};

const canOcclude = (outer: OcclusionEntry, inner: OcclusionEntry): boolean =>
  outer.id !== inner.id &&
  !(outer.volume < inner.volume - EPSILON) &&
  !(Math.abs(outer.volume - inner.volume) <= EPSILON && outer.id >= inner.id);

const bestEnclosingOuter = (
  inner: OcclusionEntry,
  tree: OccluderTree,
  best: OcclusionEntry | null,
  onSearchVisit: (() => void) | undefined,
): OcclusionEntry | null => {
  onSearchVisit?.();
  // The union can enclose the query only if at least its extreme planes reach it.
  if (!contains(tree.bounds, inner)) return best;
  if ('left' in tree) {
    const leftBest = bestEnclosingOuter(inner, tree.left, best, onSearchVisit);
    return bestEnclosingOuter(inner, tree.right, leftBest, onSearchVisit);
  }
  for (const outer of tree.entries) {
    onSearchVisit?.();
    if (!canOcclude(outer, inner) || !contains(outer, inner)) continue;
    if (
      best === null ||
      outer.volume < best.volume ||
      (outer.volume === best.volume && compareText(outer.id, best.id) < 0)
    ) {
      best = outer;
    }
  }
  return best;
};

const collectOcclusionEntries = (document: ProjectDocument) => {
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  const animatedNodeIds = collectAnimatedNodeIds(document);
  const textureCache = new Map<string, boolean>();
  const entries: OcclusionEntry[] = [];
  const opaqueByParent = new Map<string | null, OcclusionEntry[]>();

  for (const node of Object.values(document.scene.nodes)) {
    if (
      node.kind !== 'cube' ||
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
  const trees = new Map<string | null, OccluderTree>();
  for (const [parentId, occluders] of opaqueByParent) {
    trees.set(parentId, buildOccluderTree(occluders));
  }
  entries.sort((left, right) => compareText(left.id, right.id));
  const result: FullyOccludedCube[] = [];
  for (const inner of entries) {
    const tree = trees.get(inner.parentId);
    if (tree === undefined) continue;
    const outer = bestEnclosingOuter(inner, tree, null, onSearchVisit);
    if (outer !== null) result.push({ innerId: inner.id, outerId: outer.id });
  }
  return result;
};
