import { length3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { BoneNode } from '../model/scene';
import { rotateVec3ByQuat } from '../model/transform';
import type { Quat } from './contract';
import { IDENTITY_QUAT, conjugateQuat, mulQuat, normalizeQuat, quatFromAxisAngle } from './quat';
import { composeWorldPose, worldPointOf, worldPoseFromTrs, type WorldPose } from './worldPose';

const SPRAWL_TARGET_Y_U = 0.02;
const SPRAWL_REST_TRIGGER_U = -0.12;
const SPRAWL_COLLAPSE_TRIGGER_U = -0.06;
const MAX_ITERS = 6;

export interface SprawlFrameState {
  readonly time: number;
  readonly collapseWeight: number;
  readonly localPos: ReadonlyMap<string, Vec3>;
  readonly localQuat: Map<string, Quat>;
  readonly localScale: ReadonlyMap<string, Vec3>;
  readonly world: Map<string, WorldPose>;
}

interface SprawlBoneRoles {
  readonly isCore: (id: string) => boolean;
  readonly isWeapon: (id: string) => boolean;
  readonly isGear: (id: string) => boolean;
}

const collectSubtreeIds = (
  rootId: string,
  childrenMap: ReadonlyMap<string, readonly BoneNode[]>,
  stopPredicate?: (id: string) => boolean,
): readonly string[] => {
  const out: string[] = [];
  const stack: string[] = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id !== rootId && stopPredicate?.(id)) continue;
    out.push(id);
    for (const child of childrenMap.get(id) ?? []) stack.push(child.id);
  }
  return out;
};

export const findLowestVertex = (
  boneIds: readonly string[],
  boundsByBone: ReadonlyMap<string, readonly Vec3[]>,
  world: ReadonlyMap<string, WorldPose>,
): { readonly minY: number; readonly point: Vec3 | null } => {
  let minY = Infinity;
  let point: Vec3 | null = null;
  for (const boneId of boneIds) {
    const pts = boundsByBone.get(boneId);
    const pose = world.get(boneId);
    if (!pts || !pose) continue;
    for (const pt of pts) {
      const wp = worldPointOf(pose, pt);
      if (wp[1] < minY) {
        minY = wp[1];
        point = wp;
      }
    }
  }
  return { minY, point };
};

const computeLiftRotation = (
  bone: BoneNode,
  jointPose: WorldPose,
  lowestPt: Vec3,
  targetY: number,
  allowOrthoSwitch: boolean,
  iterAxis: Vec3 | null,
  prevWorld: Vec3 | null,
): { readonly quat: Quat; readonly axis: Vec3 } | null => {
  const r = sub3(lowestPt, jointPose.pos);
  const len = length3(r);
  if (len <= 0.25 || jointPose.pos[1] <= lowestPt[1] + 0.04) return null;
  const h = Math.hypot(r[0], r[2]);
  let axis: Vec3;
  let nearVertical: boolean;
  if (h <= 0.3 * len) {
    let anat: Vec3;
    if (bone.limb === 'arm' && bone.side === 'left') anat = [0, 0, -1];
    else if (bone.limb === 'arm' && bone.side === 'right') anat = [0, 0, 1];
    else {
      const sign = bone.role === 'lower_limb' ? -1 : 1;
      const lx = rotateVec3ByQuat([sign, 0, 0], jointPose.quat);
      const hx = Math.hypot(lx[0], lx[2]);
      anat = hx > 1e-3 ? [lx[0] / hx, 0, lx[2] / hx] : [sign, 0, 0];
    }
    axis =
      prevWorld && anat[0] * prevWorld[0] + anat[2] * prevWorld[2] < 0
        ? [-anat[0], 0, -anat[2]]
        : anat;
    nearVertical = true;
  } else {
    const cand: Vec3 = [-r[2] / h, 0, r[0] / h];
    if (allowOrthoSwitch && iterAxis && cand[0] * iterAxis[0] + cand[2] * iterAxis[2] < -0.3) {
      const ortho: Vec3 = [-iterAxis[2], 0, iterAxis[0]];
      const sign = ortho[0] * cand[0] + ortho[2] * cand[2] >= 0 ? 1 : -1;
      axis = [ortho[0] * sign, 0, ortho[2] * sign];
      nearVertical = false;
    } else {
      axis = cand;
      nearVertical = h <= 0.45 * len;
    }
  }
  const rDotA = r[0] * axis[0] + r[2] * axis[2];
  const rPerp: Vec3 = [r[0] - rDotA * axis[0], r[1], r[2] - rDotA * axis[2]];
  const lenPerp = length3(rPerp);
  if (lenPerp <= 0.2) return null;
  let tangY = axis[2] * rPerp[0] - axis[0] * rPerp[2];
  if (tangY < 0 && !(nearVertical && prevWorld !== null && tangY >= -0.35 * lenPerp)) {
    axis = [-axis[0], 0, -axis[2]];
    tangY = -tangY;
  }
  const sinTarget = Math.max(-1, Math.min(1, (targetY - jointPose.pos[1]) / lenPerp));
  const deltaAngle = Math.min(
    Math.PI * 0.85,
    Math.max(0, Math.asin(sinTarget) - Math.atan2(rPerp[1], tangY)),
  );
  return deltaAngle <= 1e-4 ? null : { quat: quatFromAxisAngle(axis, deltaAngle), axis };
};

interface SprawlContext {
  readonly boneMap: ReadonlyMap<string, BoneNode>;
  readonly childrenMap: ReadonlyMap<string, readonly BoneNode[]>;
  readonly boundsByBone: ReadonlyMap<string, readonly Vec3[]>;
  readonly modifiedJoints: Set<string>;
  readonly prevLocalAxis: Map<string, Vec3>;
}

const clampJointSubtreeToFloor = (
  jointId: string,
  checkBoneIds: readonly string[],
  triggerY: number,
  ctx: SprawlContext,
  frame: SprawlFrameState,
  allowOrthoSwitch: boolean,
): void => {
  const bone = ctx.boneMap.get(jointId);
  if (!bone || !bone.parentId) return;
  const first = findLowestVertex(checkBoneIds, ctx.boundsByBone, frame.world);
  if (!first.point || first.minY >= triggerY) {
    ctx.prevLocalAxis.delete(jointId);
    return;
  }
  const pQuat = frame.world.get(bone.parentId)?.quat ?? IDENTITY_QUAT;
  const localPrev = ctx.prevLocalAxis.get(jointId);
  let prevWorld: Vec3 | null = null;
  if (localPrev) {
    const w = rotateVec3ByQuat(localPrev, pQuat);
    const h = Math.hypot(w[0], w[2]);
    if (h > 1e-3) prevWorld = [w[0] / h, 0, w[2] / h];
  }
  let iterAxis: Vec3 | null = null;
  for (let iter = 0; iter < MAX_ITERS; iter += 1) {
    const { minY, point } = findLowestVertex(checkBoneIds, ctx.boundsByBone, frame.world);
    if (!point || minY >= SPRAWL_TARGET_Y_U - 1e-3) break;
    const jPose = frame.world.get(jointId);
    if (!jPose) break;
    const solved = computeLiftRotation(
      bone,
      jPose,
      point,
      SPRAWL_TARGET_Y_U,
      allowOrthoSwitch,
      iterAxis,
      prevWorld,
    );
    if (!solved) break;
    iterAxis = solved.axis;
    frame.localQuat.set(
      jointId,
      normalizeQuat(mulQuat(conjugateQuat(pQuat), mulQuat(solved.quat, jPose.quat))),
    );
    ctx.modifiedJoints.add(jointId);
    const stack: string[] = [jointId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      const b = ctx.boneMap.get(id);
      if (!b) continue;
      const lPos = frame.localPos.get(id) ?? [0, 0, 0];
      const lQuat = frame.localQuat.get(id) ?? IDENTITY_QUAT;
      const lScale = frame.localScale.get(id) ?? [1, 1, 1];
      const parentPose = b.parentId ? frame.world.get(b.parentId) : undefined;
      frame.world.set(
        id,
        parentPose
          ? composeWorldPose(parentPose, lPos, lQuat, lScale)
          : worldPoseFromTrs(lPos, lQuat, lScale),
      );
      for (const child of ctx.childrenMap.get(id) ?? []) stack.push(child.id);
    }
  }
  if (iterAxis) ctx.prevLocalAxis.set(jointId, rotateVec3ByQuat(iterAxis, conjugateQuat(pQuat)));
};

const solveChain = (
  chainRootId: string,
  triggerY: number,
  ctx: SprawlContext,
  frame: SprawlFrameState,
  allowOrthoSwitch: boolean,
  stopPredicate?: (id: string) => boolean,
): void => {
  for (const jId of collectSubtreeIds(chainRootId, ctx.childrenMap, stopPredicate)) {
    clampJointSubtreeToFloor(
      jId,
      collectSubtreeIds(jId, ctx.childrenMap, stopPredicate),
      triggerY,
      ctx,
      frame,
      allowOrthoSwitch,
    );
  }
};

const solveWeaponAndGear = (
  bones: readonly BoneNode[],
  triggerY: number,
  ctx: SprawlContext,
  roles: SprawlBoneRoles,
  frame: SprawlFrameState,
): void => {
  for (const b of bones) {
    if (!b.parentId || !roles.isWeapon(b.id)) continue;
    const weaponBones = collectSubtreeIds(b.id, ctx.childrenMap);
    clampJointSubtreeToFloor(b.id, weaponBones, triggerY, ctx, frame, true);
    let currParent = ctx.boneMap.get(b.id)?.parentId ?? null;
    while (currParent && !roles.isCore(currParent)) {
      const check = findLowestVertex(weaponBones, ctx.boundsByBone, frame.world);
      if (!check.point || check.minY >= triggerY) break;
      clampJointSubtreeToFloor(currParent, weaponBones, triggerY, ctx, frame, false);
      currParent = ctx.boneMap.get(currParent)?.parentId ?? null;
    }
  }
  for (const b of bones) {
    if (b.parentId && !roles.isWeapon(b.id) && roles.isGear(b.id) && !roles.isGear(b.parentId)) {
      solveChain(b.id, triggerY, ctx, frame, true);
    }
  }
};

/**
 * Stage 2 Analytical Floor-Plane Limb, Weapon & Gear Sprawl Solver.
 * Prevents floor penetration below `y = 0` without lifting core torso/pelvis.
 */
export const solveFloorSprawl = (
  bones: readonly BoneNode[],
  boundsByBone: ReadonlyMap<string, readonly Vec3[]>,
  roles: SprawlBoneRoles,
  frames: readonly SprawlFrameState[],
): ReadonlySet<string> => {
  const childrenMap = new Map<string, BoneNode[]>();
  for (const b of bones) {
    if (!b.parentId) continue;
    const list = childrenMap.get(b.parentId);
    if (list) list.push(b);
    else childrenMap.set(b.parentId, [b]);
  }
  const ctx: SprawlContext = {
    boneMap: new Map(bones.map((b) => [b.id as string, b])),
    childrenMap,
    boundsByBone,
    modifiedJoints: new Set<string>(),
    prevLocalAxis: new Map<string, Vec3>(),
  };
  const boneIds = bones.map((b) => b.id);
  const isPropOrCore = (id: string) => roles.isCore(id) || roles.isWeapon(id) || roles.isGear(id);
  for (const frame of frames) {
    const triggerY =
      SPRAWL_REST_TRIGGER_U +
      (SPRAWL_COLLAPSE_TRIGGER_U - SPRAWL_REST_TRIGGER_U) * Math.min(1, frame.collapseWeight * 2);
    const initial = findLowestVertex(boneIds, boundsByBone, frame.world);
    if (!initial.point || initial.minY >= triggerY) {
      ctx.prevLocalAxis.clear();
      continue;
    }
    for (const b of bones) {
      if (!b.parentId || isPropOrCore(b.id)) continue;
      if (roles.isCore(b.parentId) || !ctx.boneMap.get(b.parentId)?.parentId) {
        solveChain(b.id, triggerY, ctx, frame, false, isPropOrCore);
      }
    }
    solveWeaponAndGear(bones, triggerY, ctx, roles, frame);
  }
  return ctx.modifiedJoints;
};
