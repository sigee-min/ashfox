import {
  CUBE_FACE_DIRECTIONS,
  type AxisCubeNode,
  type CubeFace,
  type CubeFaceDirection,
  type CubeNode,
  type ProjectDocument,
  type TextureAsset,
  type Vec3,
} from '../../model';
import { canonicalQuaternionFromEuler } from '../../model/transform';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import { rasterizeTexture, type CanonicalTextureRaster } from '../../textures/textureRecipe/raster';

type Axis = 0 | 1 | 2;

interface CubeBounds {
  cube: CubeNode;
  min: [number, number, number];
  max: [number, number, number];
}

interface FaceAxes {
  normal: Axis;
  first: Axis;
  second: Axis;
  positive: boolean;
}

const EPSILON = 0.000001;

const FACE_AXES: Record<CubeFaceDirection, FaceAxes> = {
  north: { normal: 2, first: 0, second: 1, positive: false },
  south: { normal: 2, first: 0, second: 1, positive: true },
  east: { normal: 0, first: 2, second: 1, positive: true },
  west: { normal: 0, first: 2, second: 1, positive: false },
  up: { normal: 1, first: 0, second: 2, positive: true },
  down: { normal: 1, first: 0, second: 2, positive: false },
};

const textureRasterForOpacity = (
  document: ProjectDocument,
  texture: TextureAsset | undefined,
  cache: Map<string, CanonicalTextureRaster | null>,
): CanonicalTextureRaster | null => {
  if (texture === undefined) return null;
  const cached = cache.get(texture.id);
  if (cached !== undefined) return cached;
  let raster: CanonicalTextureRaster | null = null;
  if (
    texture.renderMode === 'default' &&
    texture.sampling === 'nearest' &&
    texture.raster !== undefined
  ) {
    try {
      raster = rasterizeTexture(document, texture);
    } catch {
      raster = null;
    }
  }
  cache.set(texture.id, raster);
  return raster;
};

export const canonicalRasterFaceIsOpaque = (
  raster: CanonicalTextureRaster,
  face: CubeFace,
): boolean => {
  if (
    !face.enabled ||
    face.textureId === null ||
    face.uv === undefined ||
    face.uv.some((value) => !Number.isFinite(value) || !Number.isInteger(value))
  )
    return false;
  const minimumU = Math.min(face.uv[0], face.uv[2]);
  const maximumU = Math.max(face.uv[0], face.uv[2]);
  const minimumV = Math.min(face.uv[1], face.uv[3]);
  const maximumV = Math.max(face.uv[1], face.uv[3]);
  if (
    minimumU < 0 ||
    minimumV < 0 ||
    maximumU > raster.width ||
    maximumV > raster.height ||
    minimumU === maximumU ||
    minimumV === maximumV
  )
    return false;
  for (let v = minimumV; v < maximumV; v += 1) {
    for (let u = minimumU; u < maximumU; u += 1) {
      if (raster.rgba.at((v * raster.width + u) * 4 + 3) !== 255) {
        return false;
      }
    }
  }
  return true;
};

const faceHasOpaqueFootprint = (
  document: ProjectDocument,
  face: CubeFace,
  cache: Map<string, CanonicalTextureRaster | null>,
): boolean => {
  if (face.textureId === null) return false;
  const raster = textureRasterForOpacity(document, document.textures[face.textureId], cache);
  return raster !== null && canonicalRasterFaceIsOpaque(raster, face);
};

const cubeIsClosedAndOpaque = (
  document: ProjectDocument,
  cube: CubeNode,
  cache: Map<string, CanonicalTextureRaster | null>,
): boolean =>
  CUBE_FACE_DIRECTIONS.every((direction) => {
    const face = cube.faces[direction];
    return (
      face.enabled &&
      face.textureId !== null &&
      face.materialInstance === undefined &&
      faceHasOpaqueFootprint(document, face, cache)
    );
  });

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
    !Number.isFinite(cube.inflate) ||
    cube.transform.scale.some((value) => Math.abs(value - 1) > EPSILON)
  ) {
    return null;
  }
  // Rotated and inflated boxes are emitted as `from - inflate .. to + inflate`
  // without endpoint sorting, so reversed endpoints never qualify there.
  const extended = cube.inflate !== 0 || hasFrameRotation(cube);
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
  const min = points[0].map((value, axis) => Math.min(value, points[1][axis]) - cube.inflate) as [
    number,
    number,
    number,
  ];
  const max = points[0].map((value, axis) => Math.max(value, points[1][axis]) + cube.inflate) as [
    number,
    number,
    number,
  ];
  return min.every((value, axis) => Number.isFinite(value) && max[axis] - value > EPSILON)
    ? { cube, min, max }
    : null;
};

const overlapsInterval = (
  min: number,
  max: number,
  targetMin: number,
  targetMax: number,
): boolean => min < targetMax - EPSILON && max > targetMin + EPSILON;

const coversOutwardSide = (bounds: CubeBounds, plane: number, axes: FaceAxes): boolean =>
  axes.positive
    ? bounds.min[axes.normal] <= plane + EPSILON && bounds.max[axes.normal] > plane + EPSILON
    : bounds.max[axes.normal] >= plane - EPSILON && bounds.min[axes.normal] < plane - EPSILON;

const uniqueSorted = (values: readonly number[]): number[] =>
  [...new Set(values)].sort((left, right) => left - right);

const pointCovered = (
  first: number,
  second: number,
  covers: readonly CubeBounds[],
  axes: FaceAxes,
): boolean =>
  covers.some(
    (bounds) =>
      first >= bounds.min[axes.first] - EPSILON &&
      first <= bounds.max[axes.first] + EPSILON &&
      second >= bounds.min[axes.second] - EPSILON &&
      second <= bounds.max[axes.second] + EPSILON,
  );

const isSingleFullCover = (
  candidate: CubeBounds,
  axes: FaceAxes,
  firstMin: number,
  firstMax: number,
  secondMin: number,
  secondMax: number,
): boolean =>
  candidate.min[axes.first] <= firstMin + EPSILON &&
  candidate.max[axes.first] >= firstMax - EPSILON &&
  candidate.min[axes.second] <= secondMin + EPSILON &&
  candidate.max[axes.second] >= secondMax - EPSILON;

const collectFaceCovers = (
  target: CubeBounds,
  axes: FaceAxes,
  siblings: readonly CubeBounds[],
): { readonly covered: true } | { readonly covered: false; readonly covers: CubeBounds[] } => {
  const plane = target[axes.positive ? 'max' : 'min'][axes.normal];
  const [firstMin, firstMax] = [target.min[axes.first], target.max[axes.first]];
  const [secondMin, secondMax] = [target.min[axes.second], target.max[axes.second]];
  const covers: CubeBounds[] = [];
  for (const candidate of siblings) {
    if (candidate.cube.id === target.cube.id || !coversOutwardSide(candidate, plane, axes)) {
      continue;
    }
    if (
      !overlapsInterval(candidate.min[axes.first], candidate.max[axes.first], firstMin, firstMax) ||
      !overlapsInterval(
        candidate.min[axes.second],
        candidate.max[axes.second],
        secondMin,
        secondMax,
      )
    ) {
      continue;
    }
    if (isSingleFullCover(candidate, axes, firstMin, firstMax, secondMin, secondMax)) {
      return { covered: true };
    }
    covers.push(candidate);
  }
  return { covered: false, covers };
};

const faceIsCovered = (
  target: CubeBounds,
  direction: CubeFaceDirection,
  siblings: readonly CubeBounds[],
): boolean => {
  const axes = FACE_AXES[direction];
  const collected = collectFaceCovers(target, axes, siblings);
  if (collected.covered) return true;
  const { covers } = collected;
  if (covers.length === 0) return false;
  const [firstMin, firstMax] = [target.min[axes.first], target.max[axes.first]];
  const [secondMin, secondMax] = [target.min[axes.second], target.max[axes.second]];
  const firstCoordinates = uniqueSorted([
    firstMin,
    firstMax,
    ...covers.flatMap((bounds) => [
      Math.max(firstMin, bounds.min[axes.first]),
      Math.min(firstMax, bounds.max[axes.first]),
    ]),
  ]);
  const secondCoordinates = uniqueSorted([
    secondMin,
    secondMax,
    ...covers.flatMap((bounds) => [
      Math.max(secondMin, bounds.min[axes.second]),
      Math.min(secondMax, bounds.max[axes.second]),
    ]),
  ]);
  for (let first = 0; first < firstCoordinates.length - 1; first += 1) {
    for (let second = 0; second < secondCoordinates.length - 1; second += 1) {
      const firstMiddle = (firstCoordinates[first] + firstCoordinates[first + 1]) / 2;
      const secondMiddle = (secondCoordinates[second] + secondCoordinates[second + 1]) / 2;
      if (!pointCovered(firstMiddle, secondMiddle, covers, axes)) return false;
    }
  }
  return true;
};

export type CubeFaceOcclusion = ReadonlyMap<string, ReadonlySet<CubeFaceDirection>>;

const animatedNodeIds = (document: ProjectDocument): ReadonlySet<string> =>
  new Set(
    Object.values(document.animations).flatMap((clip) =>
      Object.values(clip.channels).map((channel) => channel.targetNodeId),
    ),
  );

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
): Map<string, CubeBounds[]> => {
  const visible = effectivelyVisibleSceneNodeIds(document);
  const animated = animatedNodeIds(document);
  const groups = new Map<string, CubeBounds[]>();
  const rasterCache = new Map<string, CanonicalTextureRaster | null>();
  for (const node of Object.values(document.scene.nodes)) {
    if (
      node.kind !== 'cube' ||
      !visible.has(node.id) ||
      animated.has(node.id) ||
      !cubeIsClosedAndOpaque(document, node, rasterCache)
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

const touchOverlap = (a: CubeBounds, b: CubeBounds, axis: 0 | 1 | 2): boolean =>
  a.min[axis] <= b.max[axis] + EPSILON && b.min[axis] <= a.max[axis] + EPSILON;

const collectSpatialNeighbors = (sorted: readonly CubeBounds[]): readonly CubeBounds[][] => {
  const neighbors: CubeBounds[][] = sorted.map(() => []);
  let active: number[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const minX = cur.min[0] - EPSILON;
    active = active.filter((idx) => sorted[idx]!.max[0] >= minX);
    for (const j of active) {
      const other = sorted[j]!;
      if (touchOverlap(cur, other, 1) && touchOverlap(cur, other, 2)) {
        neighbors[i]!.push(other);
        neighbors[j]!.push(cur);
      }
    }
    active.push(i);
  }
  return neighbors;
};

const addGroupOcclusions = (
  siblings: readonly CubeBounds[],
  result: Map<string, ReadonlySet<CubeFaceDirection>>,
): void => {
  if (siblings.length < 2) return;
  const sorted = [...siblings].sort((a, b) => a.min[0] - b.min[0]);
  const neighbors = collectSpatialNeighbors(sorted);
  for (let i = 0; i < sorted.length; i += 1) {
    const target = sorted[i]!;
    const near = neighbors[i]!;
    if (near.length === 0) continue;
    const occluded = new Set(
      CUBE_FACE_DIRECTIONS.filter((direction) => faceIsCovered(target, direction, near)),
    );
    if (occluded.size > 0) result.set(target.cube.id, occluded);
  }
};

export const compileOpaqueCubeFaceOcclusion = (
  document: ProjectDocument,
  options: { groupLooseCubes?: boolean } = {},
): CubeFaceOcclusion => {
  const groups = collectOcclusionGroups(document, options.groupLooseCubes);
  const result = new Map<string, ReadonlySet<CubeFaceDirection>>();
  for (const siblings of groups.values()) {
    addGroupOcclusions(siblings, result);
  }
  return result;
};
