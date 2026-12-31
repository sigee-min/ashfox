import { add3 } from '../../math/vec3';
import { inflatedBoxBounds } from '../../model/boxExtent';
type Triple = readonly [number, number, number];

interface BoundsCube {
  readonly origin: Triple;
  readonly size: Triple;
  readonly inflate?: number;
  readonly pivot?: Triple;
  readonly rotation?: Triple;
}

interface BoundsBone {
  readonly name: string;
  readonly parent?: string;
  readonly pivot?: Triple;
  readonly rotation?: Triple;
  readonly inflate?: number;
  readonly cubes?: readonly BoundsCube[];
}

interface MinecraftVisibleBounds {
  readonly width: number;
  readonly height: number;
  readonly offset: [number, number, number];
}

type Point = readonly [number, number, number];
type Extent =
  { kind: 'points'; points: Point[] } | { kind: 'sphere'; center: Point; radius: number };

interface BoneRotation {
  readonly pivot: Point;
  readonly parent: BoneRotation | undefined;
  radius: number;
}

interface BoundsBranch {
  readonly bone: BoundsBone;
  readonly children: BoundsBranch[];
  inheritedRotation: BoneRotation | undefined;
}

const ORIGIN: Point = [0, 0, 0];
const distance = (a: Point, b: Point): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const rotated = (rotation: readonly number[] | undefined): boolean =>
  rotation !== undefined && rotation.some((value) => Math.abs(value) > 0.000001);

/** A rotation about `pivot` keeps every point within its distance to the
 * pivot, so the rotated extent is bounded by a sphere around the pivot.  This
 * is exact for unrotated geometry and never under-covers rotated geometry. */
const radiusAbout = (extent: Extent, pivot: Point): number =>
  extent.kind === 'sphere'
    ? distance(extent.center, pivot) + extent.radius
    : Math.max(0, ...extent.points.map((point) => distance(point, pivot)));

const cubeCorners = (origin: Point, size: Point, inflate: number): Point[] => {
  const [from, to] = inflatedBoxBounds(origin, add3(origin, size), [inflate, inflate, inflate]);
  const corners: Point[] = [];
  for (const x of [from[0], to[0]])
    for (const y of [from[1], to[1]]) for (const z of [from[2], to[2]]) corners.push([x, y, z]);
  return corners;
};

const cubeExtent = (cube: BoundsCube, inflate: number): Extent => {
  const extent: Extent = {
    kind: 'points',
    points: cubeCorners(cube.origin, cube.size, cube.inflate ?? inflate),
  };
  if (!rotated(cube.rotation)) return extent;
  const center = cube.pivot ?? ORIGIN;
  return { kind: 'sphere', center, radius: radiusAbout(extent, center) };
};

const indexSkeleton = (bones: readonly BoundsBone[]): BoundsBranch[] => {
  const branches: BoundsBranch[] = bones.map((bone) => ({
    bone,
    children: [],
    inheritedRotation: undefined,
  }));
  const byName = new Map(branches.map((branch) => [branch.bone.name, branch]));
  const roots: BoundsBranch[] = [];
  for (const branch of branches) {
    const parent = branch.bone.parent;
    const owner = parent === undefined ? undefined : byName.get(parent);
    if (owner) owner.children.push(branch);
    else roots.push(branch);
  }
  return roots;
};

type IncludePoint = (point: Point, radius: number) => void;

const includeCubes = (
  bone: BoundsBone,
  rotation: BoneRotation | undefined,
  include: IncludePoint,
): void => {
  for (const cube of bone.cubes ?? []) {
    const extent = cubeExtent(cube, bone.inflate ?? 0);
    if (rotation) rotation.radius = Math.max(rotation.radius, radiusAbout(extent, rotation.pivot));
    else if (extent.kind === 'sphere') include(extent.center, extent.radius);
    else for (const point of extent.points) include(point, 0);
  }
};

const includeSkeleton = (bones: readonly BoundsBone[], include: IncludePoint): void => {
  const pending = indexSkeleton(bones);
  const rotations: BoneRotation[] = [];
  while (pending.length > 0) {
    const branch = pending.pop()!;
    const { bone, children, inheritedRotation } = branch;
    let rotation = inheritedRotation;
    if (rotated(bone.rotation)) {
      rotation = { pivot: bone.pivot ?? ORIGIN, parent: inheritedRotation, radius: -Infinity };
      rotations.push(rotation);
    }
    includeCubes(bone, rotation, include);
    for (const child of children) {
      child.inheritedRotation = rotation;
      pending.push(child);
    }
  }

  // Spheres at the same pivot are nested. Keep the largest radius and add
  // pivot distances from child to parent in the original floating-point order.
  for (let index = rotations.length - 1; index >= 0; index -= 1) {
    const { pivot, parent, radius } = rotations[index]!;
    if (radius === -Infinity) continue;
    if (parent) parent.radius = Math.max(parent.radius, distance(pivot, parent.pivot) + radius);
    else include(pivot, radius);
  }
};

const boundsInBlocks = (min: Point, max: Point): MinecraftVisibleBounds => {
  const radius = Math.max(Math.abs(min[0]), Math.abs(max[0]), Math.abs(min[2]), Math.abs(max[2]));
  const width = Math.max(1, Math.ceil((radius * 2) / 16));
  const bottom = Math.floor(min[1] / 16);
  const top = Math.ceil(max[1] / 16);
  const height = Math.max(1, top - bottom);
  return { width, height, offset: [0, bottom + height / 2, 0] };
};

/** Visible bounds (in blocks) for validated Bedrock/GeckoLib skeletons. */
export const computeMinecraftVisibleBounds = (
  bones: readonly BoundsBone[],
): MinecraftVisibleBounds => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const include = (point: Point, radius: number): void => {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, point[axis]! - radius);
      max[axis] = Math.max(max[axis]!, point[axis]! + radius);
    }
  };
  includeSkeleton(bones, include);
  if (!Number.isFinite(min[0])) return { width: 1, height: 1, offset: [0, 0.5, 0] };
  return boundsInBlocks(min, max);
};
