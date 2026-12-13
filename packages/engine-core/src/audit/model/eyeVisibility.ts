import { eyeBoundsOverlap, indexEyeBounds, indexRanges } from './eyeBounds';
import { largestSkullProjection, indexSkulls, boneIsOrDescendsFrom } from './exprAudit';
import type { AuditSceneGeometry } from './geometry';
import { cross3, add3, dot3, scale3, sub3 } from '../../math/vec3';
import { FACE_UV_WEIGHTS, faceTexelToLocal } from '../../model/faceTexel';
import { projectCardinalBasis, type Vec3 } from '../../model/identity';
import { canonicalPlaneTextureUvCorners, planeFaceOrder } from '../../model/planeUv';
import { evalPolygonFaceUvs } from '../../model/primitives';
import { opaqueSample, surfaceBlocker, type RasterLookup } from './eyeSurface';
import type { CompiledModel } from '../../model/compiled';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../model/scene';
import type { AuditFaceBinding, AuditObb } from './primObb';

// Intersect the outward ray through each painted texel with all three OBB slabs.
const blocks = (origin: Vec3, normal: Vec3, other: AuditObb) => {
  const delta = sub3(other.center, origin);
  let near = 0,
    far = Infinity;
  const axes = [other.ax, other.ay, other.az];
  for (const i of [0, 1, 2] as const) {
    const offset = dot3(delta, axes[i]!);
    const speed = dot3(normal, axes[i]!);
    const extent = other.half[i];
    if (Math.abs(speed) < 1e-10) {
      if (Math.abs(offset) >= extent) return false;
      continue;
    }
    const a = (offset - extent) / speed,
      b = (offset + extent) / speed;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return far > near + 1e-8;
};

// Invert the chart at the stamp, whose inputs are normalized atlas coordinates.
const textureWeights = (binding: AuditFaceBinding, model: CompiledModel) => {
  const node = model.scene.nodes[binding.nodeId];
  const { uv, rotation } = binding.face;
  const corners =
    node?.kind === 'plane'
      ? canonicalPlaneTextureUvCorners(node, binding.face, 'front')!
      : evalPolygonFaceUvs(FACE_UV_WEIGHTS, uv!, rotation ?? 0, 1, 1);
  const [x, y] = corners[3]!,
    [rightX, rightY] = corners[2]!,
    [bottomX, bottomY] = corners[0]!;
  const w = Math.abs(uv![2] - uv![0]),
    h = Math.abs(uv![3] - uv![1]);
  const u0 = (x - Math.min(uv![0], uv![2])) / w,
    v0 = (y - Math.min(uv![1], uv![3])) / h;
  return (u: number, v: number) =>
    [
      ((u - u0) * (rightX - x)) / w + ((v - v0) * (rightY - y)) / h,
      ((u - u0) * (bottomX - x)) / w + ((v - v0) * (bottomY - y)) / h,
    ] as const;
};

const planeBlocker = (
  plane: AuditObb,
  normal: Vec3,
  model: CompiledModel,
  lookup: RasterLookup,
) => {
  const speed = dot3(normal, plane.az);
  const node = model.scene.nodes[plane.nodeId];
  if (node?.kind !== 'plane' || Math.abs(speed) < 1e-10) return () => false;
  const direction = speed > 0 ? 'front' : 'back';
  if (direction === 'back' && node.sidedness !== 'double') return () => false;
  const face = node.faces[direction];
  if (!face.enabled) return () => false;
  const { uv, textureId } = face;
  if (!uv || !textureId) return (point: Vec3) => blocks(point, normal, plane);
  const corners = canonicalPlaneTextureUvCorners(node, face, direction)!;
  const [bottom, , right, top] = planeFaceOrder(corners, direction);
  return (point: Vec3) => {
    const delta = sub3(point, plane.center);
    const distance = -dot3(delta, plane.az) / speed;
    if (distance <= 1e-8) return false;
    const hit = add3(delta, scale3(normal, distance));
    const s = 0.5 + dot3(hit, plane.ax) / (2 * plane.half[0]);
    const t = 0.5 - dot3(hit, plane.ay) / (2 * plane.half[1]);
    if (s < 0 || s > 1 || t < 0 || t > 1) return false;
    const raster = lookup(textureId);
    if (!raster) return blocks(point, normal, plane);
    const u = top[0] + s * (right[0] - top[0]) + t * (bottom[0] - top[0]);
    const v = top[1] + s * (right[1] - top[1]) + t * (bottom[1] - top[1]);
    return opaqueSample(raster, uv, u, v);
  };
};

interface Sweep {
  readonly box: AuditObb;
  readonly normal: Vec3;
}

// Intersect the interval of forward translations that can bring the source
// bounds into each slab. Keep grazing contacts for the exact polygon test.
const reachable = ({ box, normal }: Sweep, low: readonly number[], high: readonly number[]) => {
  let near = 0,
    far = Infinity;
  for (const i of [0, 1, 2] as const) {
    const pad = 1e-8 * Math.max(1, high[i]! - low[i]!, box.aabbMax[i] - box.aabbMin[i]);
    const a = low[i]! - box.aabbMax[i] - pad,
      b = high[i]! - box.aabbMin[i] + pad;
    const speed = normal[i];
    if (speed === 0) {
      if (a > 0 || b < 0) return false;
      continue;
    }
    near = Math.max(near, Math.min(a / speed, b / speed));
    far = Math.min(far, Math.max(a / speed, b / speed));
    if (near > far) return false;
  }
  return true;
};

interface EyeScene {
  readonly parents: AuditSceneGeometry['boneParents'];
  readonly skull: ReturnType<typeof indexSkulls>;
  readonly visit: ReturnType<typeof indexRanges<AuditObb, Sweep>>;
}
export const indexEyeScene = (scene: AuditSceneGeometry): EyeScene => ({
  parents: scene.boneParents,
  skull: indexSkulls(scene),
  visit: indexRanges<AuditObb, Sweep>(
    scene.obbs.filter((o) => !o.isExpression),
    ([0, 1, 2] as const).map((i) => [(o) => o.aabbMin[i], (o) => o.aabbMax[i], 1] as const),
    reachable,
  ),
});

// Project head solids into the outward view of the stamp, retaining model up.
const stampSupport = (box: AuditObb, normal: Vec3, model: CompiledModel, scene: EyeScene) => {
  const owner =
    model.faceRig?.heads.find((id) => boneIsOrDescendsFrom(box.parentId, id, scene.parents)) ??
    box.parentId;
  const length = Math.hypot(normal[0], normal[2]);
  const ax: Vec3 = [normal[2] / length, 0, -normal[0] / length];
  const ay: Vec3 = [(-normal[0] * normal[1]) / length, length, (-normal[2] * normal[1]) / length];
  const frame = { ...box, parentId: owner, ax, ay, az: normal };
  // Without an explicit head the stamp is its own support.
  const skull = model.faceRig?.heads.length
    ? scene.skull(frame, box)
    : largestSkullProjection(frame, [box], scene.parents);
  if (!skull) return;
  return {
    area: skull.area,
    fromTop: (point: Vec3) => {
      const offset = sub3(point, box.center);
      const u = dot3(offset, ax),
        v = dot3(offset, ay);
      if (u < skull.u0 || u > skull.u1 || v < skull.v0 || v > skull.v1) return;
      return (skull.v1 - v) / (skull.v1 - skull.v0);
    },
  };
};

const project = (other: AuditObb, u: Vec3, v: Vec3, normal: Vec3) => {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity,
    near = Infinity,
    far = -Infinity;
  for (const corner of other.corners) {
    const x = dot3(corner, u),
      y = dot3(corner, v),
      z = dot3(corner, normal);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
    near = Math.min(near, z);
    far = Math.max(far, z);
  }
  const pad = 1e-8 * Math.max(1, x1 - x0, y1 - y0, far - near);
  return {
    x0: x0 - pad,
    y0: y0 - pad,
    x1: x1 + pad,
    y1: y1 + pad,
    near: near - pad,
    far: far + pad,
  };
};

const blockers = (
  scene: EyeScene,
  box: AuditObb,
  normal: Vec3,
  model: CompiledModel,
  lookup: RasterLookup,
) => {
  // Project perpendicular to the ray. The facing check excludes vertical normals.
  const u = cross3(normal, [0, 1, 0]);
  const v = cross3(normal, u);
  const source = project(box, u, v, normal);
  const entries: Array<ReturnType<typeof project> & { hit: (point: Vec3) => boolean }> = [];
  const sweep = { box, normal };
  scene.visit(sweep, (o) => {
    if (o === box || !reachable(sweep, o.aabbMin, o.aabbMax)) return false;
    const bounds = project(o, u, v, normal);
    if (bounds.far < source.near || !eyeBoundsOverlap(source, bounds)) return false;
    const hit = exactBlocker(o, normal, model, lookup);
    if (hit) entries.push({ ...bounds, hit });
    return false;
  });
  const visit = indexEyeBounds(entries);
  return (point: Vec3) => {
    const x = dot3(point, u),
      y = dot3(point, v),
      z = dot3(point, normal);
    return visit({ x0: x, x1: x, y0: y, y1: y }, (entry) => entry.far >= z && entry.hit(point));
  };
};

const exactBlocker = (o: AuditObb, normal: Vec3, model: CompiledModel, lookup: RasterLookup) => {
  if (o.eyeSurface) return surfaceBlocker(o, o.eyeSurface, normal, lookup);
  if (o.isPlane) return planeBlocker(o, normal, model, lookup);
  if (o.solidOccluder || o.opaque) return (point: Vec3) => blocks(point, normal, o);
};

export const visibleTexel = (
  box: AuditObb,
  binding: AuditFaceBinding,
  model: CompiledModel,
  scene: EyeScene,
  lookup: RasterLookup,
) => {
  const side = binding.direction as CubeFaceDirection;
  const frame = CUBE_FACE_FRAMES[side];
  const axes = [box.ax, box.ay, box.az];
  const normal = box.isExpression ? box.az : scale3(axes[frame.axes[0]]!, frame.normalSign);
  const [axis, sign] = projectCardinalBasis(model.forward).forward;
  if (Math.abs(normal[1]) > 0.7 || normal[axis] * sign < -0.7) return;
  if (model.faceRig?.winged && normal[axis] * sign > 0.9) return;
  const support = box.isExpression ? undefined : stampSupport(box, normal, model, scene);
  if (!box.isExpression && !support) return;
  const obstacles = blockers(scene, box, normal, model, lookup);
  const min = scale3(box.half, -1);
  const weights = textureWeights(binding, model);
  const visible = (u: number, v: number) => {
    const [s, t] = weights(u, v);
    const [x, y, z] = box.isExpression
      ? ([(2 * s - 1) * box.half[0], (1 - 2 * t) * box.half[1], 0] as const)
      : faceTexelToLocal(side, min, box.half, s, t);
    const point = add3(
      add3(box.center, scale3(box.ax, x)),
      add3(scale3(box.ay, y), scale3(box.az, z)),
    );
    if (obstacles(point)) return;
    return support ? support.fromTop(point) : point[1];
  };
  return { visible, skullArea: support?.area ?? 0 };
};
