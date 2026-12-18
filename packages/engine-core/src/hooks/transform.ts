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
  CompiledVolume,
  CompiledVolumeObb,
  CompiledZone,
  HookBoneTransform,
  HookFacing,
  HookFloorFrame,
  HookParentRef,
  HookRoomBounds,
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

const rotateStepToAffine = (step: Extract<HookTransformStep, { kind: 'rotate' }>): Affine3 => {
  const linear = rotationMat3XYZ(step.degrees);
  const pivot = step.pivot ?? [0, 0, 0];
  return { pos: sub3(pivot, mulMat3Vec3(linear, pivot)), linear };
};

const mirrorStepToAffine = (step: Extract<HookTransformStep, { kind: 'mirror' }>): Affine3 => {
  const axisIndex = step.axis === 'x' ? 0 : step.axis === 'y' ? 1 : 2;
  const pos: [number, number, number] = [0, 0, 0];
  pos[axisIndex] = 2 * step.center;
  const s: [number, number, number] = [1, 1, 1];
  s[axisIndex] = -1;
  return { pos, linear: [s[0], 0, 0, 0, s[1], 0, 0, 0, s[2]] };
};

const stepToAffine = (step: HookTransformStep): Affine3 => {
  if (step.kind === 'translate') return { pos: step.offset, linear: IDENTITY_MAT3 };
  return step.kind === 'rotate' ? rotateStepToAffine(step) : mirrorStepToAffine(step);
};

const composeSteps = (steps: readonly HookTransformStep[]): Affine3 => {
  let acc = IDENTITY_AFFINE3;
  for (const step of steps) acc = composeAffine3(stepToAffine(step), acc);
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

const resolveRoomTransform = (
  id: string,
  context: HookTransformContext,
  visited: Set<string>,
): Affine3 => {
  if (visited.has(`room:${id}`)) return IDENTITY_AFFINE3;
  const room: HookRoomBounds | undefined = context.rooms?.[id];
  if (!room) return IDENTITY_AFFINE3;
  visited.add(`room:${id}`);
  const local: Affine3 = { pos: room.min, linear: IDENTITY_MAT3 };
  if (!room.parentId) return local;
  const parent =
    context.floors?.[room.parentId] !== undefined
      ? resolveFloorTransform(room.parentId, context, visited)
      : resolveRoomTransform(room.parentId, context, visited);
  return composeAffine3(parent, local);
};

const resolveFloorTransform = (
  id: string,
  context: HookTransformContext,
  visited: Set<string>,
): Affine3 => {
  if (visited.has(`floor:${id}`)) return IDENTITY_AFFINE3;
  const floor: HookFloorFrame | undefined = context.floors?.[id];
  if (!floor) return IDENTITY_AFFINE3;
  visited.add(`floor:${id}`);
  const off = floor.offset ?? [0, 0, 0];
  const local: Affine3 = { pos: [off[0], floor.y + off[1], off[2]], linear: IDENTITY_MAT3 };
  if (!floor.parentId) return local;
  return composeAffine3(resolveFloorTransform(floor.parentId, context, visited), local);
};

const resolveParentAffine = (
  parent: HookParentRef | undefined,
  context: HookTransformContext,
): Affine3 => {
  if (!parent || parent.kind === 'root' || parent.kind === 'surface') return IDENTITY_AFFINE3;
  const visited = new Set<string>();
  if (parent.kind === 'bone' && context.bones) {
    return resolveBoneTransform(parent.id, context.bones, visited);
  }
  if (parent.kind === 'room') return resolveRoomTransform(parent.id, context, visited);
  if (parent.kind === 'floor') return resolveFloorTransform(parent.id, context, visited);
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

/** Transform and normalize a 3D direction vector through a sequence of hook transform steps. */
export const transformDirection = (dir: Vec3, steps: readonly HookTransformStep[]): Vec3 =>
  transformNormal(composeSteps(steps).linear, dir);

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

/** Propagate parent and post transforms onto a compiled volume's OBB and AABB bounds. */
export const transformVolume = (
  volume: CompiledVolume,
  context: HookTransformContext = {},
): CompiledVolume => transformBounded(volume, context);

/** Propagate parent and post transforms onto a compiled zone's OBB and AABB bounds. */
export const transformZone = (
  zone: CompiledZone,
  context: HookTransformContext = {},
): CompiledZone => transformBounded(zone, context);

/** Propagate deterministic parent and placement transforms across an entire compiled hooks document. */
export const propagateHooksTransforms = (
  doc: HooksDocument,
  context: HookTransformContext,
): HooksDocument =>
  Object.freeze({
    ...doc,
    anchors: Object.freeze(doc.anchors.map((a) => transformAnchor(a, context))),
    volumes: Object.freeze(doc.volumes.map((v) => transformVolume(v, context))),
    zones: Object.freeze(doc.zones.map((z) => transformZone(z, context))),
  });

/** Detect parent-chain cycles in a transform context (bones, rooms, floors). */
export const detectTransformCycles = (context: HookTransformContext): readonly string[] => {
  const cycles: string[] = [];
  const checkMap = <T extends { readonly parentId?: string }>(
    prefix: string,
    items: Readonly<Record<string, T>> | undefined,
  ): void => {
    if (!items) return;
    for (const id of Object.keys(items)) {
      const seen = new Set<string>();
      let cur: string | undefined = id;
      while (cur && items[cur]) {
        if (seen.has(cur)) {
          cycles.push(`${prefix}:${id}`);
          break;
        }
        seen.add(cur);
        cur = items[cur]!.parentId;
      }
    }
  };
  checkMap('bone', context.bones);
  checkMap('room', context.rooms);
  checkMap('floor', context.floors);
  return Object.freeze(cycles);
};
