import {
  IDENTITY_AFFINE3,
  IDENTITY_MAT3,
  applyAffine3,
  cofactors3x3,
  composeAffine3,
  eulerXYZFromLinear,
  mulMat3,
  mulMat3Vec3,
  rotationMat3XYZ,
  type Affine3,
  type Mat3,
} from '../math/affine';
import { worldAabbFromBasis } from '../math/obb';
import type { Vec3 } from '../model/identity';
import { cleanVec3, cleanZero, length3, normalize3, scale3, sub3 } from '../math/vec3';
import type {
  CompiledAnchor,
  CompiledVolumeObb,
  HookBoneTransform,
  HookFacing,
  HookParentRef,
  HooksDocument,
  HookTransformContext,
  HookTransformStep,
} from './contract';

const v3 = (x: number, y: number, z: number): Vec3 => Object.freeze([x, y, z]);

const FACING_DIRECTIONS: Readonly<
  Record<HookFacing, { readonly normal: Vec3; readonly yaw: number }>
> = Object.freeze({
  north: { normal: v3(0, 0, -1), yaw: 180 },
  south: { normal: v3(0, 0, 1), yaw: 0 },
  east: { normal: v3(1, 0, 0), yaw: 90 },
  west: { normal: v3(-1, 0, 0), yaw: -90 },
  up: { normal: v3(0, 1, 0), yaw: 0 },
  down: { normal: v3(0, -1, 0), yaw: 0 },
});

export const HOOK_FACING_NAMES = Object.freeze(Object.keys(FACING_DIRECTIONS));

export const isHookFacing = (name: string): name is HookFacing =>
  Object.hasOwn(FACING_DIRECTIONS, name);

const HOOK_CLEAN = { epsilon: 1e-10, scale: 1e9, freeze: true } as const;

/** Convert a cardinal/vertical facing keyword to its unit normal vector. */
export const facingToNormal = (facing: HookFacing): Vec3 => FACING_DIRECTIONS[facing].normal;

/** Convert a facing keyword to its default Y-axis yaw rotation in degrees. */
export const facingToYawDegrees = (facing: HookFacing): number => FACING_DIRECTIONS[facing].yaw;

const composeSteps = (steps: readonly HookTransformStep[]): Affine3 => {
  let acc = IDENTITY_AFFINE3;
  for (const step of steps) {
    let cur: Affine3;
    if (step.kind === 'translate') {
      cur = { pos: step.offset, linear: IDENTITY_MAT3 };
    } else {
      const linear = rotationMat3XYZ(step.degrees);
      const pivot = step.pivot ?? [0, 0, 0];
      cur = { pos: sub3(pivot, mulMat3Vec3(linear, pivot)), linear };
    }
    acc = composeAffine3(cur, acc);
  }
  return acc;
};

const resolveBoneTransform = (
  id: string,
  bones: Readonly<Record<string, HookBoneTransform>>,
  visited: Set<string>,
): Affine3 => {
  if (visited.has(id)) return IDENTITY_AFFINE3;
  const bone = bones[id];
  if (!bone) return IDENTITY_AFFINE3;
  visited.add(id);
  const r = bone.rotation ? rotationMat3XYZ(bone.rotation) : IDENTITY_MAT3;
  const s = bone.scale ?? [1, 1, 1];
  const local: Affine3 = {
    pos: bone.translation,
    linear: [
      r[0] * s[0],
      r[1] * s[0],
      r[2] * s[0],
      r[3] * s[1],
      r[4] * s[1],
      r[5] * s[1],
      r[6] * s[2],
      r[7] * s[2],
      r[8] * s[2],
    ],
  };
  if (!bone.parentId) return local;
  return composeAffine3(resolveBoneTransform(bone.parentId, bones, visited), local);
};

const resolveParentAffine = (
  parent: HookParentRef | undefined,
  context: HookTransformContext,
): Affine3 => {
  if (!parent || parent.kind === 'root' || parent.kind === 'surface') return IDENTITY_AFFINE3;
  if (parent.kind === 'bone' && context.bones) {
    return resolveBoneTransform(parent.id, context.bones, new Set<string>());
  }
  if (parent.kind === 'room') {
    const room = context.rooms?.[parent.id];
    return room ? { pos: room.min, linear: IDENTITY_MAT3 } : IDENTITY_AFFINE3;
  }
  if (parent.kind === 'floor') {
    const floor = context.floors?.[parent.id];
    return floor ? { pos: [0, floor.y, 0], linear: IDENTITY_MAT3 } : IDENTITY_AFFINE3;
  }
  return IDENTITY_AFFINE3;
};

const buildTotalAffine = (
  parent: HookParentRef | undefined,
  context: HookTransformContext,
): Affine3 => {
  const base = resolveParentAffine(parent, context);
  if (!context.postTransforms || context.postTransforms.length === 0) return base;
  return composeAffine3(composeSteps(context.postTransforms), base);
};

export const extractEulerDegreesFromMat = (m: readonly number[], stride: 3 | 4 = 3): Vec3 =>
  cleanVec3(eulerXYZFromLinear(m, stride), HOOK_CLEAN);

export const extractEulerDegrees = (cols: readonly [Vec3, Vec3, Vec3]): Vec3 =>
  extractEulerDegreesFromMat([...cols[0], ...cols[1], ...cols[2]]);

const transformNormal = (linear: Mat3, normal: Vec3): Vec3 => {
  const { cof, det } = cofactors3x3(linear);
  const raw = scale3(mulMat3Vec3(cof, normal), det < 0 ? -1 : 1);
  return cleanVec3(normalize3(raw), HOOK_CLEAN);
};

const transformObb = (obb: CompiledVolumeObb, xform: Affine3): CompiledVolumeObb => {
  const center = cleanVec3(applyAffine3(xform, obb.center), HOOK_CLEAN);
  const axes: [Vec3, Vec3, Vec3] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const half: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    const vec = mulMat3Vec3(xform.linear, scale3(obb.axes[i]!, obb.halfExtents[i]!));
    const len = length3(vec);
    half[i] = cleanZero(len, HOOK_CLEAN);
    axes[i] = len > 1e-9 ? cleanVec3(scale3(vec, 1 / len), HOOK_CLEAN) : obb.axes[i]!;
  }
  return Object.freeze({
    center,
    halfExtents: Object.freeze(half),
    axes: Object.freeze(axes),
    rotation: extractEulerDegrees(axes),
  });
};

const obbToAabb = (obb: CompiledVolumeObb): { readonly min: Vec3; readonly max: Vec3 } => {
  const { aabbMin, aabbMax } = worldAabbFromBasis(
    obb.center,
    obb.axes[0],
    obb.axes[1],
    obb.axes[2],
    obb.halfExtents,
  );
  return { min: cleanVec3(aabbMin, HOOK_CLEAN), max: cleanVec3(aabbMax, HOOK_CLEAN) };
};

/** Compute a local OBB from axis-aligned bounds and optional Euler rotation degrees. */
export const buildObbFromBox = (
  from: Vec3,
  to: Vec3,
  rotate: Vec3 = [0, 0, 0],
): CompiledVolumeObb => {
  const m = rotationMat3XYZ(rotate);
  return Object.freeze({
    center: cleanVec3(
      [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2, (from[2] + to[2]) / 2],
      HOOK_CLEAN,
    ),
    halfExtents: cleanVec3(
      [Math.abs(to[0] - from[0]) / 2, Math.abs(to[1] - from[1]) / 2, Math.abs(to[2] - from[2]) / 2],
      HOOK_CLEAN,
    ),
    axes: Object.freeze([
      cleanVec3([m[0], m[1], m[2]], HOOK_CLEAN),
      cleanVec3([m[3], m[4], m[5]], HOOK_CLEAN),
      cleanVec3([m[6], m[7], m[8]], HOOK_CLEAN),
    ] as const),
    rotation: cleanVec3(rotate, HOOK_CLEAN),
  });
};

export { obbToAabb };

/** Transform a 3D point through a sequence of hook transform steps. */
export const transformPoint = (point: Vec3, steps: readonly HookTransformStep[]): Vec3 =>
  cleanVec3(applyAffine3(composeSteps(steps), point), HOOK_CLEAN);

/** Propagate parent and post transforms onto a compiled anchor. */
export const transformAnchor = (
  anchor: CompiledAnchor,
  context: HookTransformContext = {},
): CompiledAnchor => {
  const xform = buildTotalAffine(anchor.parent, context);
  const m = mulMat3(xform.linear, rotationMat3XYZ(anchor.rotation));
  return Object.freeze({
    ...anchor,
    position: cleanVec3(applyAffine3(xform, anchor.position), HOOK_CLEAN),
    normal: transformNormal(xform.linear, anchor.normal),
    rotation: extractEulerDegrees([
      normalize3([m[0], m[1], m[2]]),
      normalize3([m[3], m[4], m[5]]),
      normalize3([m[6], m[7], m[8]]),
    ]),
  });
};

const transformBounded = <
  T extends { readonly parent?: HookParentRef; readonly obb: CompiledVolumeObb },
>(
  item: T,
  context: HookTransformContext,
): T => {
  const obb = transformObb(item.obb, buildTotalAffine(item.parent, context));
  const { min, max } = obbToAabb(obb);
  return Object.freeze({ ...item, obb, min, max });
};

/** Propagate deterministic parent and placement transforms across an entire compiled hooks document. */
export const propagateHooksTransforms = (
  doc: HooksDocument,
  context: HookTransformContext,
): HooksDocument =>
  Object.freeze({
    ...doc,
    anchors: Object.freeze(doc.anchors.map((a) => transformAnchor(a, context))),
    volumes: Object.freeze(doc.volumes.map((v) => transformBounded(v, context))),
    zones: Object.freeze(doc.zones.map((z) => transformBounded(z, context))),
  });
