import { buildBoxTree, searchBoxTree, type AxisBox, type BoxTree } from '../../boxTree';
import {
  CUBE_FACE_DIRECTIONS,
  collectAnimatedNodeIds,
  type AxisCubeNode,
  type CubeFaceDirection,
  type CubeNode,
  type ProjectDocument,
  type Vec3,
} from '../../model';
import { CUBE_FACE_FRAMES, type CubeFaceFrame } from '../../model/scene';
import { canonicalQuaternionFromEuler } from '../../model/transform';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import { createFaceOpacityCheck } from '../../textures/faceOpacity';

type Axis = 0 | 1 | 2;

interface CubeBounds extends AxisBox {
  readonly cube: CubeNode;
}

const EPSILON = 0.000001;

const hasFrameRotation = (cube: CubeNode): boolean =>
  cube.transform.rotation.some((value) => Math.abs(value) > EPSILON);

/** Rotates by the inverse of the canonical X-then-Y-then-Z Euler rotation shared
 * by every target exporter (quaternion conjugate), so a point expressed in the
 * parent frame lands in the shared rotated cube frame. */
const inverseRotatePoint = (point: Vec3, rotation: Vec3): [number, number, number] => {
  const [qx, qy, qz, w] = canonicalQuaternionFromEuler(rotation);
  const [x, y, z] = [-qx, -qy, -qz];
  const crossX = y * point[2] - z * point[1];
  const crossY = z * point[0] - x * point[2];
  const crossZ = x * point[1] - y * point[0];
  return [
    point[0] + 2 * (w * crossX + (y * crossZ - z * crossY)),
    point[1] + 2 * (w * crossY + (z * crossX - x * crossZ)),
    point[2] + 2 * (w * crossZ + (x * crossY - y * crossX)),
  ];
};

/** Unrotated cubes keep the parent-frame `bounds + position` box.  A rotated cube
 * renders as `pivot + position + R(point - pivot)`, so every cube sharing the
 * exact same Euler frame R maps into one common axis-aligned frame through
 * `R^-1(pivot + position) + (point - pivot)`.  Identical pivots produce
 * bit-identical offsets, keeping flush seams exactly coplanar. */
const frameOrigin = (cube: AxisCubeNode): readonly number[] => {
  if (!hasFrameRotation(cube)) return cube.transform.position;
  const pivot = cube.transform.pivot;
  const anchor = inverseRotatePoint(
    [
      pivot[0] + cube.transform.position[0],
      pivot[1] + cube.transform.position[1],
      pivot[2] + cube.transform.position[2],
    ],
    cube.transform.rotation,
  );
  return anchor.map((value, axis) => value - pivot[axis]!);
};

const cubeOccluderShape = (cube: CubeNode): AxisCubeNode | null => {
  if (
    cube.geometryMode !== 'axis-box' ||
    !cube.inflate.every(Number.isFinite) ||
    cube.transform.scale.some((value) => Math.abs(value - 1) > EPSILON)
  ) {
    return null;
  }
  // Rotated and inflated boxes are emitted as `from - inflate .. to + inflate`
  // without endpoint sorting, so reversed endpoints never qualify there.
  const extended = cube.inflate.some((v) => v !== 0) || hasFrameRotation(cube);
  if (extended && cube.bounds.from.some((value, axis) => value > cube.bounds.to[axis]!)) {
    return null;
  }
  return cube;
};

const axisAlignedBounds = (node: CubeNode): CubeBounds | null => {
  const cube = cubeOccluderShape(node);
  if (cube === null) return null;
  const origin = frameOrigin(cube);
  const points = [cube.bounds.from, cube.bounds.to].map(
    (point) => point.map((value, axis) => value + origin[axis]!) as [number, number, number],
  );
  const min = points[0].map(
    (value, axis) => Math.min(value, points[1][axis]) - cube.inflate[axis]!,
  ) as [number, number, number];
  const max = points[0].map(
    (value, axis) => Math.max(value, points[1][axis]) + cube.inflate[axis]!,
  ) as [number, number, number];
  return min.every((value, axis) => Number.isFinite(value) && max[axis] - value > EPSILON)
    ? { cube, min, max }
    : null;
};

const overlapsSpan = (bounds: AxisBox, target: AxisBox, axis: Axis): boolean =>
  bounds.min[axis] < target.max[axis] - EPSILON && bounds.max[axis] > target.min[axis] + EPSILON;

const enclosesSpan = (bounds: AxisBox, target: AxisBox, axis: Axis): boolean =>
  bounds.min[axis] <= target.min[axis] + EPSILON && bounds.max[axis] >= target.max[axis] - EPSILON;

const coversOutwardSide = (bounds: AxisBox, plane: number, frame: CubeFaceFrame): boolean =>
  frame.normalSign > 0
    ? bounds.min[frame.axes[0]] <= plane + EPSILON && bounds.max[frame.axes[0]] > plane + EPSILON
    : bounds.max[frame.axes[0]] >= plane - EPSILON && bounds.min[frame.axes[0]] < plane - EPSILON;

/** A cover lies over part of the target face and extends past its plane, so
 * neither the target itself nor a coincident box ever qualifies. */
const coversFacePart = (bounds: AxisBox, target: AxisBox, frame: CubeFaceFrame): boolean =>
  coversOutwardSide(bounds, target[frame.normalSign > 0 ? 'max' : 'min'][frame.axes[0]], frame) &&
  overlapsSpan(bounds, target, frame.axes[1]) &&
  overlapsSpan(bounds, target, frame.axes[2]);

/** The midpoint of a corner cell is within EPSILON of its cover, which puts the
 * cover within 2 * EPSILON of the corner. The slack adds room for rounding. */
const reachesCorner = (bounds: AxisBox, axis: Axis, corner: number): boolean => {
  const slack = 4 * EPSILON + 8 * Number.EPSILON * Math.abs(corner);
  return bounds.min[axis] <= corner + slack && bounds.max[axis] >= corner - slack;
};

const uniqueSorted = (values: readonly number[]): number[] =>
  [...new Set(values)].sort((left, right) => left - right);

/** Midpoints of the cells that the target and cover edges cut along one axis. */
const cellMidpoints = (target: AxisBox, covers: readonly AxisBox[], axis: Axis): number[] => {
  const [min, max] = [target.min[axis], target.max[axis]];
  const edges = uniqueSorted([
    min,
    max,
    ...covers.flatMap((bounds) => [
      Math.max(min, bounds.min[axis]),
      Math.min(max, bounds.max[axis]),
    ]),
  ]);
  return edges.slice(1).map((edge, index) => (edges[index]! + edge) / 2);
};

/** Walks one strip of cells once; `covers` must ascend by their second-axis minimum. */
const stripIsCovered = (
  first: number,
  seconds: readonly number[],
  covers: readonly AxisBox[],
  frame: CubeFaceFrame,
): boolean => {
  const last = seconds.at(-1)!;
  let next = 0;
  let reach = -Infinity;
  for (const second of seconds) {
    for (; next < covers.length && reach < last; next += 1) {
      const { min, max } = covers[next]!;
      if (second < min[frame.axes[2]] - EPSILON) break;
      if (first >= min[frame.axes[1]] - EPSILON && first <= max[frame.axes[1]] + EPSILON) {
        reach = Math.max(reach, max[frame.axes[2]] + EPSILON);
      }
    }
    if (reach >= last) return true;
    if (second > reach) return false;
  }
  return true;
};

const coversTileFace = (
  target: AxisBox,
  covers: readonly AxisBox[],
  frame: CubeFaceFrame,
): boolean => {
  const ascending = [...covers].sort(
    (left, right) => left.min[frame.axes[2]] - right.min[frame.axes[2]],
  );
  const seconds = cellMidpoints(target, covers, frame.axes[2]);
  return cellMidpoints(target, covers, frame.axes[1]).every((first) =>
    stripIsCovered(first, seconds, ascending, frame),
  );
};

/** Single full covers and exposed corners settle most faces without collecting
 * covers; only faces whose four corners are all reached need the split-cover test. */
const faceIsCovered = (
  target: AxisBox,
  direction: CubeFaceDirection,
  tree: BoxTree<CubeBounds>,
  onSearchVisit: (() => void) | undefined,
): boolean => {
  const frame = CUBE_FACE_FRAMES[direction];
  const hasCover = (matches: (bounds: AxisBox) => boolean): boolean =>
    searchBoxTree(tree, {
      accepts: (bounds) => coversFacePart(bounds, target, frame) && matches(bounds),
      visit: () => true,
      onSearchVisit,
    });
  if (
    hasCover(
      (bounds) =>
        enclosesSpan(bounds, target, frame.axes[1]) && enclosesSpan(bounds, target, frame.axes[2]),
    )
  )
    return true;
  const cornersReached = [target.min, target.max].every((first) =>
    [target.min, target.max].every((second) =>
      hasCover(
        (bounds) =>
          reachesCorner(bounds, frame.axes[1], first[frame.axes[1]]) &&
          reachesCorner(bounds, frame.axes[2], second[frame.axes[2]]),
      ),
    ),
  );
  if (!cornersReached) return false;
  const covers: AxisBox[] = [];
  searchBoxTree(tree, {
    accepts: (bounds) => coversFacePart(bounds, target, frame),
    visit: (bounds) => {
      covers.push(bounds);
      return false;
    },
    onSearchVisit,
  });
  return coversTileFace(target, covers, frame);
};

export type CubeFaceOcclusion = ReadonlyMap<string, ReadonlySet<CubeFaceDirection>>;

/** Cubes only occlude each other inside one parent and one exact Euler frame;
 * different rotations never share a group, so no cross-frame culling occurs. */
const occlusionGroupKey = (node: CubeNode, groupLooseCubes: boolean | undefined): string => {
  const frame = hasFrameRotation(node) ? `|frame:${node.transform.rotation.join(',')}` : '';
  if (node.parentId !== null) return `parent:${node.parentId}${frame}`;
  return groupLooseCubes ? `loose:shared${frame}` : `loose:${node.id}`;
};

const collectOcclusionGroups = (
  document: ProjectDocument,
  groupLooseCubes: boolean | undefined,
  isFaceOpaque = createFaceOpacityCheck(document),
): Map<string, CubeBounds[]> => {
  const visible = effectivelyVisibleSceneNodeIds(document);
  const animated = collectAnimatedNodeIds(document);
  const groups = new Map<string, CubeBounds[]>();
  for (const node of Object.values(document.scene.nodes)) {
    if (
      node.kind !== 'cube' ||
      !visible.has(node.id) ||
      animated.has(node.id) ||
      !CUBE_FACE_DIRECTIONS.every((direction) => isFaceOpaque(node.faces[direction]))
    ) {
      continue;
    }
    const bounds = axisAlignedBounds(node);
    if (!bounds) continue;
    const key = occlusionGroupKey(node, groupLooseCubes);
    const siblings = groups.get(key) ?? [];
    siblings.push(bounds);
    groups.set(key, siblings);
  }
  return groups;
};

const addGroupOcclusions = (
  siblings: readonly CubeBounds[],
  result: Map<string, ReadonlySet<CubeFaceDirection>>,
  onSearchVisit: (() => void) | undefined,
): void => {
  if (siblings.length < 2) return;
  const tree = buildBoxTree(siblings);
  for (const target of siblings) {
    const occluded = new Set(
      CUBE_FACE_DIRECTIONS.filter((direction) =>
        faceIsCovered(target, direction, tree, onSearchVisit),
      ),
    );
    if (occluded.size > 0) result.set(target.cube.id, occluded);
  }
};

/** The optional observer counts visits to both subtree bounds and leaf entries. */
export const compileOpaqueCubeFaceOcclusion = (
  document: ProjectDocument,
  options: {
    groupLooseCubes?: boolean;
    isFaceOpaque?: ReturnType<typeof createFaceOpacityCheck>;
  } = {},
  onSearchVisit?: () => void,
): CubeFaceOcclusion => {
  const groups = collectOcclusionGroups(document, options.groupLooseCubes, options.isFaceOpaque);
  const result = new Map<string, ReadonlySet<CubeFaceDirection>>();
  for (const siblings of groups.values()) {
    addGroupOcclusions(siblings, result, onSearchVisit);
  }
  return result;
};
