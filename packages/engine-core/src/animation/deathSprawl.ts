import { add3, length3, mul3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { BoneNode } from '../model/scene';
import type { Quat } from './contract';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  normalizeQuat,
  quatFromAxisAngle,
  rotateVec3ByQuat,
} from './quat';
import { composeWorldPose, type WorldPose } from './skinBounds';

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

const buildChildrenMap = (bones: readonly BoneNode[]): ReadonlyMap<string, readonly BoneNode[]> => {
  const map = new Map<string, BoneNode[]>();
  for (const b of bones) {
    if (!b.parentId) continue;
    const list = map.get(b.parentId);
    if (list) list.push(b);
    else map.set(b.parentId, [b]);
  }
  return map;
};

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

const refreshSubtreeWorld = (
  rootId: string,
  boneMap: ReadonlyMap<string, BoneNode>,
  childrenMap: ReadonlyMap<string, readonly BoneNode[]>,
  frame: SprawlFrameState,
): void => {
  const stack: string[] = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    const bone = boneMap.get(id);
    if (!bone) continue;
    const lPos = frame.localPos.get(id) ?? [0, 0, 0];
    const lQuat = frame.localQuat.get(id) ?? IDENTITY_QUAT;
    const lScale = frame.localScale.get(id) ?? [1, 1, 1];
    const parentPose = bone.parentId ? frame.world.get(bone.parentId) : undefined;
    frame.world.set(
      id,
      parentPose
        ? composeWorldPose(parentPose, lPos, lQuat, lScale)
        : { pos: lPos, quat: lQuat, scale: lScale },
    );
    for (const child of childrenMap.get(id) ?? []) stack.push(child.id);
  }
};

const findLowestVertex = (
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
      const wp = add3(pose.pos, rotateVec3ByQuat(mul3(pt, pose.scale), pose.quat));
      if (wp[1] < minY) {
        minY = wp[1];
        point = wp;
      }
    }
  }
  return { minY, point };
};

const horizontalLocalX = (worldQuat: Quat, sign: number): Vec3 => {
  const lx = rotateVec3ByQuat([sign, 0, 0], worldQuat);
  const hx = Math.hypot(lx[0], lx[2]);
  return hx > 1e-3 ? [lx[0] / hx, 0, lx[2] / hx] : [sign, 0, 0];
};

const anatomicalLiftAxis = (jointId: string, worldQuat: Quat): Vec3 => {
  if (/(?:shin|hock|lower)/i.test(jointId)) return horizontalLocalX(worldQuat, -1);
  if (/(?:leg|thigh|foot|paw|upper)/i.test(jointId)) return horizontalLocalX(worldQuat, 1);
  if (/(?:left|arm_upper_l|rider_arm_l)/i.test(jointId)) return [0, 0, -1];
  if (/(?:right|arm_upper_r|rider_arm_r)/i.test(jointId)) return [0, 0, 1];
  return horizontalLocalX(worldQuat, 1);
};

const alignWithPrevHorizontal = (cand: Vec3, prevWorld: Vec3 | null): Vec3 => {
  if (!prevWorld) return cand;
  const dot = cand[0] * prevWorld[0] + cand[2] * prevWorld[2];
  return dot < 0 ? [-cand[0], 0, -cand[2]] : cand;
};

const resolvePrevWorldAxis = (
  jointId: string,
  parentQuat: Quat,
  prevLocalAxis: ReadonlyMap<string, Vec3>,
): Vec3 | null => {
  const local = prevLocalAxis.get(jointId);
  if (!local) return null;
  const w = rotateVec3ByQuat(local, parentQuat);
  const h = Math.hypot(w[0], w[2]);
  return h > 1e-3 ? [w[0] / h, 0, w[2] / h] : null;
};

const pickHorizontalAxis = (
  jointId: string,
  jointPose: WorldPose,
  r: Vec3,
  len: number,
  allowOrthoSwitch: boolean,
  iterAxis: Vec3 | null,
  prevWorld: Vec3 | null,
): { readonly axis: Vec3; readonly nearVertical: boolean } => {
  const h = Math.hypot(r[0], r[2]);
  if (h <= 0.3 * len) {
    const anat = anatomicalLiftAxis(jointId, jointPose.quat);
    return { axis: alignWithPrevHorizontal(anat, prevWorld), nearVertical: true };
  }
  const cand: Vec3 = [-r[2] / h, 0, r[0] / h];
  if (allowOrthoSwitch && iterAxis && cand[0] * iterAxis[0] + cand[2] * iterAxis[2] < -0.3) {
    const ortho: Vec3 = [-iterAxis[2], 0, iterAxis[0]];
    const sign = ortho[0] * cand[0] + ortho[2] * cand[2] >= 0 ? 1 : -1;
    return { axis: [ortho[0] * sign, 0, ortho[2] * sign], nearVertical: false };
  }
  return { axis: cand, nearVertical: h <= 0.45 * len };
};

const computeLiftRotation = (
  jointId: string,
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
  const picked = pickHorizontalAxis(
    jointId,
    jointPose,
    r,
    len,
    allowOrthoSwitch,
    iterAxis,
    prevWorld,
  );
  let axis = picked.axis;
  const rDotA = r[0] * axis[0] + r[2] * axis[2];
  const rPerp: Vec3 = [r[0] - rDotA * axis[0], r[1], r[2] - rDotA * axis[2]];
  const lenPerp = length3(rPerp);
  if (lenPerp <= 0.2) return null;
  let tangY = axis[2] * rPerp[0] - axis[0] * rPerp[2];
  const preserveSign = picked.nearVertical && prevWorld !== null && tangY >= -0.35 * lenPerp;
  if (tangY < 0 && !preserveSign) {
    axis = [-axis[0], 0, -axis[2]];
    tangY = -tangY;
  }
  const theta = Math.atan2(rPerp[1], tangY);
  const sinTarget = Math.max(-1, Math.min(1, (targetY - jointPose.pos[1]) / lenPerp));
  const deltaAngle = Math.min(Math.PI * 0.85, Math.max(0, Math.asin(sinTarget) - theta));
  if (deltaAngle <= 1e-4) return null;
  return { quat: quatFromAxisAngle(axis, deltaAngle), axis };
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
  targetY: number,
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
  const prevWorld = resolvePrevWorldAxis(jointId, pQuat, ctx.prevLocalAxis);
  let iterAxis: Vec3 | null = null;
  for (let iter = 0; iter < MAX_ITERS; iter += 1) {
    const { minY, point } = findLowestVertex(checkBoneIds, ctx.boundsByBone, frame.world);
    if (!point || minY >= targetY - 1e-3) break;
    const jPose = frame.world.get(jointId);
    if (!jPose) break;
    const solved = computeLiftRotation(
      jointId,
      jPose,
      point,
      targetY,
      allowOrthoSwitch,
      iterAxis,
      prevWorld,
    );
    if (!solved) break;
    iterAxis = solved.axis;
    const nextLocal = normalizeQuat(
      mulQuat(conjugateQuat(pQuat), mulQuat(solved.quat, jPose.quat)),
    );
    frame.localQuat.set(jointId, nextLocal);
    ctx.modifiedJoints.add(jointId);
    refreshSubtreeWorld(jointId, ctx.boneMap, ctx.childrenMap, frame);
  }
  if (iterAxis) {
    ctx.prevLocalAxis.set(jointId, rotateVec3ByQuat(iterAxis, conjugateQuat(pQuat)));
  }
};

const solveChain = (
  chainRootId: string,
  triggerY: number,
  targetY: number,
  ctx: SprawlContext,
  frame: SprawlFrameState,
  allowOrthoSwitch: boolean,
  stopPredicate?: (id: string) => boolean,
): void => {
  const chainOrder = collectSubtreeIds(chainRootId, ctx.childrenMap, stopPredicate);
  for (const jId of chainOrder) {
    const subBones = collectSubtreeIds(jId, ctx.childrenMap, stopPredicate);
    clampJointSubtreeToFloor(jId, subBones, triggerY, targetY, ctx, frame, allowOrthoSwitch);
  }
};

const liftWeaponAncestorsIfClipped = (
  weaponId: string,
  weaponBones: readonly string[],
  triggerY: number,
  targetY: number,
  ctx: SprawlContext,
  roles: SprawlBoneRoles,
  frame: SprawlFrameState,
): void => {
  let currParent = ctx.boneMap.get(weaponId)?.parentId ?? null;
  while (currParent && !roles.isCore(currParent)) {
    const check = findLowestVertex(weaponBones, ctx.boundsByBone, frame.world);
    if (!check.point || check.minY >= triggerY) break;
    clampJointSubtreeToFloor(currParent, weaponBones, triggerY, targetY, ctx, frame, false);
    currParent = ctx.boneMap.get(currParent)?.parentId ?? null;
  }
};

const solveWeaponsAndGear = (
  bones: readonly BoneNode[],
  triggerY: number,
  targetY: number,
  ctx: SprawlContext,
  roles: SprawlBoneRoles,
  frame: SprawlFrameState,
): void => {
  for (const b of bones) {
    if (!b.parentId || !roles.isWeapon(b.id)) continue;
    const weaponBones = collectSubtreeIds(b.id, ctx.childrenMap);
    clampJointSubtreeToFloor(b.id, weaponBones, triggerY, targetY, ctx, frame, true);
    liftWeaponAncestorsIfClipped(b.id, weaponBones, triggerY, targetY, ctx, roles, frame);
  }
  for (const b of bones) {
    if (!b.parentId || roles.isWeapon(b.id) || !roles.isGear(b.id)) continue;
    if (!roles.isGear(b.parentId)) {
      solveChain(b.id, triggerY, targetY, ctx, frame, true);
    }
  }
};

const solveSingleFrameSprawl = (
  bones: readonly BoneNode[],
  ctx: SprawlContext,
  roles: SprawlBoneRoles,
  frame: SprawlFrameState,
): void => {
  const blend = Math.min(1, frame.collapseWeight * 2);
  const triggerY =
    SPRAWL_REST_TRIGGER_U + (SPRAWL_COLLAPSE_TRIGGER_U - SPRAWL_REST_TRIGGER_U) * blend;
  const initial = findLowestVertex(
    bones.map((b) => b.id),
    ctx.boundsByBone,
    frame.world,
  );
  if (!initial.point || initial.minY >= triggerY) {
    ctx.prevLocalAxis.clear();
    return;
  }

  const isPropOrCore = (id: string): boolean =>
    roles.isCore(id) || roles.isWeapon(id) || roles.isGear(id);
  for (const b of bones) {
    if (!b.parentId || isPropOrCore(b.id)) continue;
    const parentIsCoreOrRoot = roles.isCore(b.parentId) || !ctx.boneMap.get(b.parentId)?.parentId;
    if (parentIsCoreOrRoot) {
      solveChain(b.id, triggerY, SPRAWL_TARGET_Y_U, ctx, frame, false, isPropOrCore);
    }
  }
  solveWeaponsAndGear(bones, triggerY, SPRAWL_TARGET_Y_U, ctx, roles, frame);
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
  const ctx: SprawlContext = {
    boneMap: new Map(bones.map((b) => [b.id as string, b])),
    childrenMap: buildChildrenMap(bones),
    boundsByBone,
    modifiedJoints: new Set<string>(),
    prevLocalAxis: new Map<string, Vec3>(),
  };
  for (const frame of frames) solveSingleFrameSprawl(bones, ctx, roles, frame);
  return ctx.modifiedJoints;
};
