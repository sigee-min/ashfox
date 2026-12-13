import { add3, dot3, scale3, sub3 } from '../../math/vec3';
import { faceTexelToLocal } from '../../model/faceTexel';
import { projectCardinalBasis, type Vec3 } from '../../model/identity';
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

const textureWeights = (binding: AuditFaceBinding, model: CompiledModel) => {
  const node = model.scene.nodes[binding.nodeId];
  const orientation = node?.kind === 'plane' ? node.basis.orientation : 'normal';
  const { uv, rotation } = binding.face;
  const turns = ((rotation ?? 0) / 90 + (orientation === 'rotate-90' ? 1 : 0)) % 4;
  return (s: number, t: number) => {
    if (uv![2] < uv![0] !== (orientation === 'mirror-u')) s = 1 - s;
    if (uv![3] < uv![1] !== (orientation === 'mirror-v')) t = 1 - t;
    // Texture corner i + turns is bound to vertex i in the emitted quad.
    for (let i = 0; i < turns; i++) [s, t] = [1 - t, s];
    return [s, t] as const;
  };
};

export const visibleTexel = (
  box: AuditObb,
  binding: AuditFaceBinding,
  model: CompiledModel,
  solids: readonly AuditObb[],
) => {
  const side = binding.direction as CubeFaceDirection;
  const frame = CUBE_FACE_FRAMES[side];
  const axes = [box.ax, box.ay, box.az];
  const normal = box.isExpression ? box.az : scale3(axes[frame.axes[0]]!, frame.normalSign);
  const [axis, sign] = projectCardinalBasis(model.forward).forward;
  if (Math.abs(normal[1]) > 0.7 || normal[axis] * sign < -0.7) return;
  if (model.faceRig?.winged && normal[axis] * sign > 0.9) return;
  const obstacles = solids.filter(
    (o) => o !== box && (o.solidOccluder || o.opaque || o.solidPlane),
  );
  const min = scale3(box.half, -1);
  const weights = textureWeights(binding, model);
  return (u: number, v: number) => {
    const [s, t] = weights(u, v);
    const [x, y, z] = box.isExpression
      ? ([(2 * s - 1) * box.half[0], (1 - 2 * t) * box.half[1], 0] as const)
      : faceTexelToLocal(side, min, box.half, s, t);
    const point = add3(
      add3(box.center, scale3(box.ax, x)),
      add3(scale3(box.ay, y), scale3(box.az, z)),
    );
    return obstacles.some((other) => blocks(point, normal, other)) ? undefined : t;
  };
};
