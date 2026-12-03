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

const distance = (a: Point, b: Point): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const rotated = (rotation: readonly number[] | undefined): boolean =>
  rotation !== undefined && rotation.some((value) => Math.abs(value) > 0.000001);

/** A rotation about `pivot` keeps every point within its distance to the
 * pivot, so the rotated extent is bounded by a sphere around the pivot.  This
 * is exact for unrotated geometry and never under-covers rotated geometry. */
const rotateAbout = (extent: Extent, pivot: Point): Extent => ({
  kind: 'sphere',
  center: pivot,
  radius:
    extent.kind === 'sphere'
      ? distance(extent.center, pivot) + extent.radius
      : Math.max(0, ...extent.points.map((point) => distance(point, pivot))),
});

const cubeCorners = (origin: Point, size: Point, inflate: number): Point[] => {
  const from = origin.map((value) => value - inflate);
  const to = origin.map((value, axis) => value + size[axis]! + inflate);
  const corners: Point[] = [];
  for (const x of [from[0]!, to[0]!])
    for (const y of [from[1]!, to[1]!]) for (const z of [from[2]!, to[2]!]) corners.push([x, y, z]);
  return corners;
};

/** World-space extent of one cube after its own and every ancestor rotation. */
const cubeExtent = (
  bone: BoundsBone,
  cube: BoundsCube,
  byName: ReadonlyMap<string, BoundsBone>,
): Extent => {
  let extent: Extent = {
    kind: 'points',
    points: cubeCorners(cube.origin, cube.size, cube.inflate ?? bone.inflate ?? 0),
  };
  if (rotated(cube.rotation)) extent = rotateAbout(extent, cube.pivot ?? [0, 0, 0]);
  const seen = new Set<string>();
  for (let owner: BoundsBone | undefined = bone; owner && !seen.has(owner.name);) {
    seen.add(owner.name);
    if (rotated(owner.rotation)) extent = rotateAbout(extent, owner.pivot ?? [0, 0, 0]);
    owner = owner.parent === undefined ? undefined : byName.get(owner.parent);
  }
  return extent;
};

const boundsInBlocks = (min: Point, max: Point): MinecraftVisibleBounds => {
  const radius = Math.max(Math.abs(min[0]), Math.abs(max[0]), Math.abs(min[2]), Math.abs(max[2]));
  const width = Math.max(1, Math.ceil((radius * 2) / 16));
  const bottom = Math.floor(min[1] / 16);
  const top = Math.ceil(max[1] / 16);
  const height = Math.max(1, top - bottom);
  return { width, height, offset: [0, bottom + height / 2, 0] };
};

/** Visible bounds (in blocks) for exported Bedrock/GeckoLib geometry, derived
 * from the emitted bones and cubes so it covers exactly what the target draws. */
export const computeMinecraftVisibleBounds = (
  bones: readonly BoundsBone[],
): MinecraftVisibleBounds => {
  const byName = new Map(bones.map((bone) => [bone.name, bone]));
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const include = (point: Point, radius: number): void => {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, point[axis]! - radius);
      max[axis] = Math.max(max[axis]!, point[axis]! + radius);
    }
  };
  for (const bone of bones) {
    for (const cube of bone.cubes ?? []) {
      const extent = cubeExtent(bone, cube, byName);
      if (extent.kind === 'sphere') include(extent.center, extent.radius);
      else for (const point of extent.points) include(point, 0);
    }
  }
  if (!Number.isFinite(min[0])) return { width: 1, height: 1, offset: [0, 0.5, 0] };
  return boundsInBlocks(min, max);
};
