import { cross3, normalize3, sub3 } from '../math/vec3';
import {
  cylinderBarrelS,
  cylinderCapWeight,
  cylinderFrameToLocal,
  cylinderSegmentDirection,
} from './cylinderLayout';
import { FACE_UV_WEIGHTS, cubeFaceCorners, faceLocalToWeight } from './faceTexel';
import type { UvRect, Vec2, Vec3 } from './identity';
import type { CubeFaceDirection, CylinderNode, TaperNode, WedgeNode } from './scene';

interface PrimitivePolygon {
  readonly direction: CubeFaceDirection;
  readonly vertices: readonly Vec3[];
  readonly normal: Vec3;
  readonly uvWeights: readonly Vec2[];
}

const polyNormal = (vertices: readonly Vec3[], fallback: Vec3): Vec3 => {
  if (vertices.length < 3) return fallback;
  return normalize3(
    cross3(sub3(vertices[1]!, vertices[0]!), sub3(vertices[2]!, vertices[0]!)),
    1e-8,
    fallback,
  );
};

const scaleAxisPair = (min: number, max: number, scale: number): readonly [number, number] => {
  const mid = (min + max) * 0.5;
  const half = (max - min) * 0.5 * scale;
  return [mid - half, mid + half];
};

const inflatedBounds = (node: TaperNode | WedgeNode): readonly [Vec3, Vec3] => {
  const inf = node.inflate;
  return [
    [node.bounds.from[0] - inf, node.bounds.from[1] - inf, node.bounds.from[2] - inf],
    [node.bounds.to[0] + inf, node.bounds.to[1] + inf, node.bounds.to[2] + inf],
  ];
};

/** Taper axis index plus the two perpendicular axes scaled by `topScale[0]` / `topScale[1]`. */
const TAPER_AXES: Readonly<Record<TaperNode['axis'], readonly [number, number, number]>> = {
  y: [1, 0, 2],
  x: [0, 1, 2],
  z: [2, 0, 1],
};

/** Move a box corner of the taper's top end (`to`, or `from` when reversed) onto the scaled cap. */
const taperPoint = (node: TaperNode, f: Vec3, t: Vec3, corner: Vec3): Vec3 => {
  const [along, first, second] = TAPER_AXES[node.axis];
  const topValue = node.reversed === true ? f[along] : t[along];
  if (corner[along] !== topValue) return corner;
  const out: [number, number, number] = [corner[0], corner[1], corner[2]];
  for (const [axis, scale] of [
    [first, node.topScale[0]],
    [second, node.topScale[1]],
  ] as const) {
    const [lo, hi] = scaleAxisPair(f[axis], t[axis], scale);
    out[axis] = corner[axis] === f[axis] ? lo : hi;
  }
  return out;
};

const taperCorners = (node: TaperNode): readonly Vec3[] => {
  const [f, t] = inflatedBounds(node);
  const box: readonly Vec3[] = [
    [f[0], f[1], f[2]],
    [t[0], f[1], f[2]],
    [t[0], t[1], f[2]],
    [f[0], t[1], f[2]],
    [f[0], f[1], t[2]],
    [t[0], f[1], t[2]],
    [t[0], t[1], t[2]],
    [f[0], t[1], t[2]],
  ];
  return box.map((corner) => taperPoint(node, f, t, corner));
};

const FACE_FALLBACK_NORMALS: Readonly<Record<CubeFaceDirection, Vec3>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

/** Outward polygons for a TaperNode: each box face's corners moved onto the taper, so the face
 * keeps the cube face frame and its full face rect. */
const buildTaperPolygons = (node: TaperNode): readonly PrimitivePolygon[] => {
  const [f, t] = inflatedBounds(node);
  return (['north', 'south', 'east', 'west', 'up', 'down'] as const).map((direction) => {
    const vertices = cubeFaceCorners(direction, f, t).map((corner) =>
      taperPoint(node, f, t, corner),
    );
    return {
      direction,
      vertices,
      normal: polyNormal(vertices, FACE_FALLBACK_NORMALS[direction]),
      uvWeights: FACE_UV_WEIGHTS,
    };
  });
};

/** Six unique corners of a wedge in local unrotated coordinates. */
const wedgeCornerSet = (node: WedgeNode): readonly Vec3[] => {
  const [f, t] = inflatedBounds(node);
  // First 4 are the rectangular base; last 2 are the top ridge corners.
  if (node.slope === 'north') {
    return [
      [f[0], f[1], f[2]],
      [t[0], f[1], f[2]],
      [t[0], f[1], t[2]],
      [f[0], f[1], t[2]],
      [f[0], t[1], t[2]],
      [t[0], t[1], t[2]],
    ];
  }
  if (node.slope === 'south') {
    return [
      [f[0], f[1], f[2]],
      [t[0], f[1], f[2]],
      [t[0], f[1], t[2]],
      [f[0], f[1], t[2]],
      [f[0], t[1], f[2]],
      [t[0], t[1], f[2]],
    ];
  }
  if (node.slope === 'east') {
    return [
      [f[0], f[1], f[2]],
      [t[0], f[1], f[2]],
      [t[0], f[1], t[2]],
      [f[0], f[1], t[2]],
      [f[0], t[1], f[2]],
      [f[0], t[1], t[2]],
    ];
  }
  return [
    [f[0], f[1], f[2]],
    [t[0], f[1], f[2]],
    [t[0], f[1], t[2]],
    [f[0], f[1], t[2]],
    [t[0], t[1], f[2]],
    [t[0], t[1], t[2]],
  ];
};

const makePoly = (
  direction: CubeFaceDirection,
  vertices: readonly Vec3[],
  fallback: Vec3,
  uvWeights: readonly Vec2[],
): PrimitivePolygon => ({
  direction,
  vertices,
  normal: polyNormal(vertices, fallback),
  uvWeights,
});

/** A polygon on box face `direction` whose UV weights are its vertices projected onto that
 * face of `[from, to]` (the cube face frame), so no per-shape weight tables exist. */
const projectedPoly = (
  direction: CubeFaceDirection,
  vertices: readonly Vec3[],
  fallback: Vec3,
  from: Vec3,
  to: Vec3,
): PrimitivePolygon =>
  makePoly(
    direction,
    vertices,
    fallback,
    vertices.map((vertex) => faceLocalToWeight(direction, from, to, vertex)),
  );

/** Outward polygons (3 quads + 2 triangles = 8 triangles, 6 unique vertices) for a WedgeNode. */
const buildWedgePolygons = (node: WedgeNode): readonly PrimitivePolygon[] => {
  const c = wedgeCornerSet(node);
  const [f, t] = inflatedBounds(node);
  const poly = (direction: CubeFaceDirection, idx: readonly number[], fallback: Vec3) =>
    projectedPoly(
      direction,
      idx.map((index) => c[index]!),
      fallback,
      f,
      t,
    );
  const down = poly('down', [0, 1, 2, 3], [0, -1, 0]);
  if (node.slope === 'north') {
    return [
      down,
      poly('south', [3, 2, 5, 4], [0, 0, 1]),
      poly('up', [4, 5, 1, 0], [0, 1, -1]),
      poly('east', [2, 1, 5], [1, 0, 0]),
      poly('west', [0, 3, 4], [-1, 0, 0]),
    ];
  }
  if (node.slope === 'south') {
    return [
      down,
      poly('north', [1, 0, 4, 5], [0, 0, -1]),
      poly('up', [3, 2, 5, 4], [0, 1, 1]),
      poly('east', [2, 1, 5], [1, 0, 0]),
      poly('west', [0, 3, 4], [-1, 0, 0]),
    ];
  }
  if (node.slope === 'east') {
    return [
      down,
      poly('west', [0, 3, 5, 4], [-1, 0, 0]),
      poly('up', [2, 1, 4, 5], [1, 1, 0]),
      poly('north', [1, 0, 4], [0, 0, -1]),
      poly('south', [3, 2, 5], [0, 0, 1]),
    ];
  }
  return [
    down,
    poly('east', [2, 1, 4, 5], [1, 0, 0]),
    poly('up', [0, 3, 5, 4], [-1, 1, 0]),
    poly('north', [1, 0, 4], [0, 0, -1]),
    poly('south', [3, 2, 5], [0, 0, 1]),
  ];
};

/** A ring vertex in the cylinder frame: `(r cos a, along, r sin a)`. */
const ringFrame = (along: number, radius: number, angle: number): Vec3 => [
  radius * Math.cos(angle),
  along,
  radius * Math.sin(angle),
];

const frameToNode = (node: CylinderNode, frame: Vec3): Vec3 => {
  const local = cylinderFrameToLocal(node.axis, frame);
  return [node.origin[0] + local[0], node.origin[1] + local[1], node.origin[2] + local[2]];
};

const pushCylinderSide = (polys: PrimitivePolygon[], node: CylinderNode, i: number): void => {
  const next = (i + 1) % node.sides;
  const angle = (index: number): number => (index / node.sides) * Math.PI * 2;
  const midA = ((i + 0.5) / node.sides) * Math.PI * 2;
  const dir = cylinderSegmentDirection(node.sides, i);
  const s0 = cylinderBarrelS(node.sides, dir, angle(i));
  const s1 = cylinderBarrelS(node.sides, dir, angle(i + 1));
  const sMid = cylinderBarrelS(node.sides, dir, midA);
  const bottom = (index: number): Vec3 =>
    frameToNode(node, ringFrame(0, node.radius, angle(index)));
  const top = (index: number): Vec3 =>
    frameToNode(node, ringFrame(node.height, node.radiusTop, angle(index)));
  const fallback = cylinderFrameToLocal(node.axis, [Math.cos(midA), 0, Math.sin(midA)]);
  if (node.radius <= 1e-6) {
    polys.push(
      makePoly(dir, [bottom(i), top(i), top(next)], fallback, [
        [sMid, 1],
        [s0, 0],
        [s1, 0],
      ]),
    );
    return;
  }
  if (node.radiusTop <= 1e-6) {
    polys.push(
      makePoly(dir, [bottom(next), bottom(i), top(i)], fallback, [
        [s1, 1],
        [s0, 1],
        [sMid, 0],
      ]),
    );
    return;
  }
  polys.push(
    makePoly(dir, [bottom(next), bottom(i), top(i), top(next)], fallback, [
      [s1, 1],
      [s0, 1],
      [s0, 0],
      [s1, 0],
    ]),
  );
};

/** Outward cap + barrel polygons for a CylinderNode, charted by the shared cylinder layout. */
const buildCylinderPolygons = (node: CylinderNode): readonly PrimitivePolygon[] => {
  const polys: PrimitivePolygon[] = [];
  const bottomFrame: Vec3[] = [];
  const topFrame: Vec3[] = [];
  for (let i = 0; i < node.sides; i += 1) {
    const a = (i / node.sides) * Math.PI * 2;
    bottomFrame.push(ringFrame(0, node.radius, a));
    topFrame.push(ringFrame(node.height, node.radiusTop, a));
  }
  const cap = (direction: 'up' | 'down', frames: readonly Vec3[]): PrimitivePolygon =>
    makePoly(
      direction,
      frames.map((frame) => frameToNode(node, frame)),
      cylinderFrameToLocal(node.axis, [0, direction === 'up' ? 1 : -1, 0]),
      frames.map((frame) => cylinderCapWeight(node, direction, frame)),
    );
  if (node.radius > 1e-6) polys.push(cap('down', bottomFrame));
  if (node.radiusTop > 1e-6) polys.push(cap('up', [...topFrame].reverse()));
  for (let i = 0; i < node.sides; i += 1) pushCylinderSide(polys, node, i);
  return polys;
};

/** Dispatch polygon generation for taper, wedge, or cylinder primitives. */
export const buildPrimitivePolygons = (
  node: TaperNode | WedgeNode | CylinderNode,
): readonly PrimitivePolygon[] => {
  if (node.kind === 'taper') return buildTaperPolygons(node);
  if (node.kind === 'wedge') return buildWedgePolygons(node);
  return buildCylinderPolygons(node);
};

/** Unrotated local vertex cloud for measurement and collider bounds. */
export const primitiveLocalVertices = (
  node: TaperNode | WedgeNode | CylinderNode,
): readonly Vec3[] => {
  if (node.kind === 'taper') return taperCorners(node);
  if (node.kind === 'wedge') return wedgeCornerSet(node);
  return buildCylinderPolygons(node)
    .slice(0, 2)
    .flatMap((cap) => cap.vertices);
};

/** Rotate a normalized UV weight `(s, t)` inside `[0..1]` by cube face rotation steps. */
const rotateUvWeight = (weight: Vec2, rotation: 0 | 90 | 180 | 270): Vec2 => {
  const steps = (rotation / 90) % 4;
  let u = weight[0];
  let v = weight[1];
  for (let i = 0; i < steps; i += 1) {
    const nextU = v;
    const nextV = 1 - u;
    u = nextU;
    v = nextV;
  }
  return [u, v];
};

/** Evaluate texel UV coordinates in `[0..1]` for glTF/RenderCore from face rect + weights. */
export const evalPolygonFaceUvs = (
  weights: readonly Vec2[],
  rect: UvRect,
  rotation: 0 | 90 | 180 | 270,
  texWidth: number,
  texHeight: number,
  flipV = false,
): readonly Vec2[] =>
  weights.map((weight) => {
    const [s, t] = rotateUvWeight(weight, rotation);
    const u = (rect[0] + s * (rect[2] - rect[0])) / texWidth;
    const vRaw = (rect[1] + t * (rect[3] - rect[1])) / texHeight;
    return [u, flipV ? 1 - vRaw : vRaw];
  });
