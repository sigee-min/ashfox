import type { CubeFaceDirection, PlaneFaceDirection, PlaneNode, Vec2, Vec3 } from '../../model';
import { canonicalPlaneTextureUvCorners } from './plane';

/** Java element lowering of one canonical plane.  The chart frame comes from
 * PlaneNode.basis (the same authority Bedrock and glTF consume); a basis-less
 * plane is the legacy +X/+Y chart facing +Z. */
interface JavaPlaneBox {
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  /** Chart origin plus axes, in model units. */
  readonly origin: Vec3;
  readonly uAxis: Vec3;
  readonly vAxis: Vec3;
  readonly normal: Vec3;
}

interface JavaPlaneFace {
  readonly direction: CubeFaceDirection;
  /** Pixel-space rectangle in Java's u1,v1,u2,v2 order (may be flipped). */
  readonly uv: [number, number, number, number];
  readonly rotation: 0 | 90 | 180 | 270;
}

const add = (a: Vec3, b: Vec3, s: number): Vec3 => [
  a[0] + b[0] * s,
  a[1] + b[1] * s,
  a[2] + b[2] * s,
];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clean = (value: number): number => (Object.is(value, -0) ? 0 : value);
const key = (u: number, v: number): string =>
  `${Math.round(u * 1e6) / 1e6 + 0},${Math.round(v * 1e6) / 1e6 + 0}`;

export const javaPlaneBox = (plane: PlaneNode): JavaPlaneBox => {
  const basis = plane.basis;
  const uAxis: Vec3 = basis?.uAxis ?? [1, 0, 0];
  const vAxis: Vec3 = basis?.vAxis ?? [0, 1, 0];
  const normal: Vec3 = basis?.normal ?? [0, 0, 1];
  const pivot = plane.transform.pivot;
  const origin =
    basis === undefined
      ? plane.transform.position
      : add(
          add(add(plane.transform.position, uAxis, -pivot[0]), vAxis, -pivot[1]),
          normal,
          -pivot[2],
        );
  const far = add(add(origin, uAxis, plane.size[0]), vAxis, plane.size[1]);
  const from = [0, 1, 2].map((axis) => clean(Math.min(origin[axis]!, far[axis]!)));
  const to = [0, 1, 2].map((axis) => clean(Math.max(origin[axis]!, far[axis]!)));
  return {
    from: from as [number, number, number],
    to: to as [number, number, number],
    origin,
    uAxis,
    vAxis,
    normal,
  };
};

/** Java FaceInfo vertex order per direction: 0 selects the element minimum and
 * 1 the maximum on each axis.  Vertex i receives uv corner (i + rotation/90) % 4
 * of [(u1,v1), (u1,v2), (u2,v2), (u2,v1)]. */
const JAVA_FACE_VERTICES: Readonly<Record<CubeFaceDirection, readonly (readonly number[])[]>> = {
  down: [
    [0, 0, 1],
    [0, 0, 0],
    [1, 0, 0],
    [1, 0, 1],
  ],
  up: [
    [0, 1, 0],
    [0, 1, 1],
    [1, 1, 1],
    [1, 1, 0],
  ],
  north: [
    [1, 1, 0],
    [1, 0, 0],
    [0, 0, 0],
    [0, 1, 0],
  ],
  south: [
    [0, 1, 1],
    [0, 0, 1],
    [1, 0, 1],
    [1, 1, 1],
  ],
  west: [
    [0, 1, 0],
    [0, 0, 0],
    [0, 0, 1],
    [0, 1, 1],
  ],
  east: [
    [1, 1, 1],
    [1, 0, 1],
    [1, 0, 0],
    [1, 1, 0],
  ],
};

const javaFaceDirection = (normal: Vec3): CubeFaceDirection => {
  if (normal[0] > 0) return 'east';
  if (normal[0] < 0) return 'west';
  if (normal[1] > 0) return 'up';
  if (normal[1] < 0) return 'down';
  return normal[2] < 0 ? 'north' : 'south';
};

const solveJavaUv = (
  desired: readonly Vec2[],
): { uv: [number, number, number, number]; rotation: 0 | 90 | 180 | 270 } | undefined => {
  for (const steps of [0, 1, 2, 3] as const) {
    const t = [0, 1, 2, 3].map((k) => desired[(k - steps + 4) % 4]!);
    if (t[0]![0] === t[1]![0] && t[2]![0] === t[3]![0] && t[0]![1] === t[3]![1]) {
      if (t[1]![1] === t[2]![1]) {
        return {
          uv: [t[0]![0], t[0]![1], t[2]![0], t[2]![1]],
          rotation: (steps * 90) as 0 | 90 | 180 | 270,
        };
      }
    }
  }
  return undefined;
};

/** Lower one plane face to the Java face that reproduces the canonical chart
 * corners exactly.  Returns undefined only for a disabled or unmapped face. */
export const lowerJavaPlaneFace = (
  plane: PlaneNode,
  box: JavaPlaneBox,
  side: PlaneFaceDirection,
): JavaPlaneFace | undefined => {
  const corners = canonicalPlaneTextureUvCorners(plane, plane.faces[side], side);
  if (corners === undefined) return undefined;
  const [w, h] = plane.size;
  const points: readonly Vec2[] =
    side === 'front'
      ? [
          [0, 0],
          [w, 0],
          [w, h],
          [0, h],
        ]
      : [
          [w, 0],
          [0, 0],
          [0, h],
          [w, h],
        ];
  const uvAt = new Map(points.map((point, index) => [key(point[0], point[1]), corners[index]!]));
  const normal: Vec3 =
    side === 'front' ? box.normal : [-box.normal[0], -box.normal[1], -box.normal[2]];
  const direction = javaFaceDirection(normal);
  const desired = JAVA_FACE_VERTICES[direction].map((select) => {
    const pick = (axis: number): number => (select[axis] === 0 ? box.from[axis]! : box.to[axis]!);
    const world: Vec3 = [pick(0), pick(1), pick(2)];
    const offset: Vec3 = [
      world[0] - box.origin[0],
      world[1] - box.origin[1],
      world[2] - box.origin[2],
    ];
    return uvAt.get(key(dot(offset, box.uAxis), dot(offset, box.vAxis)));
  });
  if (desired.some((entry) => entry === undefined)) {
    throw new RangeError(`Plane "${plane.id}" has no exact Java face lowering.`);
  }
  const solved = solveJavaUv(desired as Vec2[]);
  if (solved === undefined) {
    throw new RangeError(`Plane "${plane.id}" texture chart has no Java uv equivalent.`);
  }
  return { direction, ...solved };
};
