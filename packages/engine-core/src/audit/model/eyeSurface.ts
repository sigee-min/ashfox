import { cubeFaceCorners, FACE_UV_WEIGHTS } from '../../model/faceTexel';
import { CUBE_FACE_DIRECTIONS } from '../../model/scene';
import { cross3, dot3, scale3, sub3 } from '../../math/vec3';
import type { UvRect, Vec2, Vec3 } from '../../model/identity';
import { buildPrimitivePolygons, evalPolygonFaceUvs } from '../../model/primitives';
import type { CanonicalTextureRaster } from '../../textures/textureRecipe/raster';
import { primitivePointToModel, type AuditObb } from './primObb';

export type RasterLookup = (id: string) => CanonicalTextureRaster | undefined;
type Blocker = (point: Vec3) => boolean;

const texel = (a: number, b: number, value: number) =>
  Math.max(Math.min(a, b), Math.min(Math.max(a, b) - 1, Math.floor(value)));

export const opaqueSample = (
  raster: CanonicalTextureRaster,
  rect: UvRect,
  u: number,
  v: number,
) => {
  const x = texel(rect[0], rect[2], u);
  const y = texel(rect[1], rect[3], v);
  return (raster.rgba.at((y * raster.width + x) * 4 + 3) ?? 0) >= 128;
};

// All stamp rays are parallel. Precompute the three rows of the inverse
// [edge B, edge C, -ray] matrix once per triangle.
const triangle = (
  ray: Vec3,
  a: Vec3,
  b: Vec3,
  c: Vec3,
  opaque: (s: number, t: number) => boolean,
): Blocker | undefined => {
  const ab = sub3(b, a),
    ac = sub3(c, a);
  const n = cross3(ab, ac);
  const det = dot3(ray, n);
  if (Math.abs(det) < 1e-10) return;
  const sAxis = scale3(cross3(ac, ray), 1 / det);
  const tAxis = scale3(cross3(ray, ab), 1 / det);
  const depth = scale3(n, -1 / det);
  return (point) => {
    const offset = sub3(point, a);
    if (dot3(offset, depth) <= 1e-8) return false;
    const s = dot3(offset, sAxis),
      t = dot3(offset, tAxis);
    return s >= -1e-9 && t >= -1e-9 && s + t <= 1 + 1e-9 && opaque(s, t);
  };
};

const polygonSampler =
  (lookup: RasterLookup, id: string, rect: UvRect, uv: readonly Vec2[]) => (i: number) => {
    const a = uv[0]!,
      b = uv[i]!,
      c = uv[i + 1]!;
    return (s: number, t: number) => {
      const raster = lookup(id);
      return (
        !raster ||
        opaqueSample(
          raster,
          rect,
          a[0] + s * (b[0] - a[0]) + t * (c[0] - a[0]),
          a[1] + s * (b[1] - a[1]) + t * (c[1] - a[1]),
        )
      );
    };
  };

const surfacePolygons = (surface: NonNullable<AuditObb['eyeSurface']>) => {
  if (!('from' in surface)) return buildPrimitivePolygons(surface.node);
  return CUBE_FACE_DIRECTIONS.map((direction) => ({
    direction,
    vertices: cubeFaceCorners(direction, surface.from, surface.to),
    uvWeights: FACE_UV_WEIGHTS,
  }));
};

const buildSurface = (
  surface: NonNullable<AuditObb['eyeSurface']>,
  ray: Vec3,
  lookup: RasterLookup,
): Blocker => {
  const triangles: Blocker[] = [];
  const { node, chain } = surface;
  for (const poly of surfacePolygons(surface)) {
    const face = node.faces[poly.direction];
    if (!face.enabled) continue;

    const rect = face.uv;
    const sample =
      rect && face.textureId
        ? polygonSampler(
            lookup,
            face.textureId,
            rect,
            evalPolygonFaceUvs(poly.uvWeights, rect, face.rotation ?? 0, 1, 1),
          )
        : () => () => true;
    const vertices = poly.vertices.map((point) => primitivePointToModel(node, chain, point));
    for (let i = 1; i + 1 < vertices.length; i++) {
      const hit = triangle(ray, vertices[0]!, vertices[i]!, vertices[i + 1]!, sample(i));
      if (hit) triangles.push(hit);
    }
  }
  return (point) => triangles.some((hit) => hit(point));
};

// Reject only rays moving away from a separating slab. Preserve boundary hits
// and defer polygon projection and raster lookup until a ray can reach the box.
export const surfaceBlocker = (
  box: AuditObb,
  surface: NonNullable<AuditObb['eyeSurface']>,
  ray: Vec3,
  lookup: RasterLookup,
): Blocker => {
  let test: Blocker | undefined;
  return (point) => {
    for (const i of [0, 1, 2] as const) {
      if (point[i] < box.aabbMin[i] && ray[i] <= 0) return false;
      if (point[i] > box.aabbMax[i] && ray[i] >= 0) return false;
    }
    test ??= buildSurface(surface, ray, lookup);
    return test(point);
  };
};
