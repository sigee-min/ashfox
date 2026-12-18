import {
  prepareComposedNumericTransformChannel,
  prepareComposedQuaternionChannel,
} from '../../animation/numericChannel';
import { conjugateQuat, quatFromEulerXyzDeg, rotateVec3ByQuat } from '../../animation/quat';
import type { Quat } from '../../animation/contract';
import {
  IDENTITY_WORLD,
  composeWorldPose,
  localVectorOf,
  mulMat3Vec3,
  worldPointOf,
  worldPoseFromTrs,
  type WorldPose,
} from '../../animation/worldPose';
import { add3, cross3, dot3, scale3, sub3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { AnimationClip, TransformChannel } from '../../model/motion';
import { nodeOrigin, type SceneNode } from '../../model/scene';
import { obbCornersAndBounds, type AuditObb } from './geometry';
import { obbPenetrationDepth, obbSeparationDelta } from './shearedBox';

export type PosedTransform = WorldPose;

const round2Clean = (v: number): number => Math.round(v * 100) / 100 || 0;

const inversePoseRaw = (worldDelta: Vec3, pose: PosedTransform | undefined): Vec3 =>
  pose ? localVectorOf(pose, worldDelta) : worldDelta;

const roundVec2 = (v: Vec3): readonly [number, number, number] => [
  round2Clean(v[0]),
  round2Clean(v[1]),
  round2Clean(v[2]),
];

/** Convert a world-space delta vector into a posed joint's local space (inverse rotation and scale). */
export const inversePoseDelta = (
  worldDelta: Vec3,
  pose: PosedTransform | undefined,
): readonly [number, number, number] => roundVec2(inversePoseRaw(worldDelta, pose));

/** Convert a world-space delta vector into a primitive's authored local `origin` space (joint + primitive rotation). */
export const inverseObbOriginDelta = (
  worldDelta: Vec3,
  obb: AuditObb,
  parentPose: PosedTransform | undefined,
): readonly [number, number, number] => {
  const inParent = inversePoseRaw(worldDelta, parentPose);
  if (!obb.primRotation || obb.primRotation.every((d) => Math.abs(d) <= 1e-6)) {
    return roundVec2(inParent);
  }
  return roundVec2(
    rotateVec3ByQuat(inParent, conjugateQuat(quatFromEulerXyzDeg(obb.primRotation))),
  );
};

type LocalPoseSampler = (time: number) => {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
};

const prepareLocalPose = (
  node: SceneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  channels: ReadonlyMap<string, TransformChannel>,
): LocalPoseSampler => {
  const parentNode = node.parentId ? nodes[node.parentId] : undefined;
  const restPos = parentNode ? sub3(nodeOrigin(node), nodeOrigin(parentNode)) : nodeOrigin(node);
  const restScale = node.transform.scale;
  const restQuat = quatFromEulerXyzDeg(node.transform.rotation);
  const posCh = channels.get(`${node.id}:position`);
  const rotCh = channels.get(`${node.id}:rotation`);
  const scaleCh = channels.get(`${node.id}:scale`);
  const pos = posCh && prepareComposedNumericTransformChannel(posCh, { restValue: restPos });
  const quat = rotCh && prepareComposedQuaternionChannel(rotCh, node.transform.rotation);
  const scale =
    scaleCh && prepareComposedNumericTransformChannel(scaleCh, { restValue: restScale });
  return (time) => ({
    pos: pos?.(time) ?? restPos,
    quat: quat?.(time) ?? restQuat,
    scale: scale?.(time) ?? restScale,
  });
};

/** Index animation channels by `"<nodeId>:<property>"`. */
export const buildChannelLookup = (
  clip: AnimationClip | null,
): ReadonlyMap<string, TransformChannel> => {
  const map = new Map<string, TransformChannel>();
  if (!clip) return map;
  for (const ch of Object.values(clip.channels)) {
    map.set(`${ch.targetNodeId}:${ch.property}`, ch);
  }
  return map;
};

const resolveBoneWorld = (
  id: string,
  nodes: Readonly<Record<string, SceneNode>>,
  samplers: ReadonlyMap<string, LocalPoseSampler>,
  t: number,
  world: Map<string, PosedTransform>,
  visiting: Set<string>,
): PosedTransform => {
  const cached = world.get(id);
  if (cached) return cached;
  const node = nodes[id];
  if (visiting.has(id) || !node || node.kind !== 'bone') return IDENTITY_WORLD;
  visiting.add(id);
  const parentNode = node.parentId ? nodes[node.parentId] : undefined;
  const p = parentNode
    ? resolveBoneWorld(parentNode.id, nodes, samplers, t, world, visiting)
    : null;
  const { pos: lPos, quat: lQuat, scale: lScale } = samplers.get(id)!(t);
  const out = p ? composeWorldPose(p, lPos, lQuat, lScale) : worldPoseFromTrs(lPos, lQuat, lScale);
  visiting.delete(id);
  world.set(id, out);
  return out;
};

export type BonePoseSampler = (time: number) => ReadonlyMap<string, PosedTransform>;

/** Prepare local channels once before repeated world-space pose queries. */
export const prepareBonePoseSampler = (
  nodes: Readonly<Record<string, SceneNode>>,
  chMap: ReadonlyMap<string, TransformChannel>,
): BonePoseSampler => {
  const bones = Object.values(nodes).filter((n) => n.kind === 'bone');
  const samplers = new Map(bones.map((n) => [n.id, prepareLocalPose(n, nodes, chMap)]));
  return (time) => {
    const world = new Map<string, PosedTransform>();
    const visiting = new Set<string>();
    for (const n of bones) resolveBoneWorld(n.id, nodes, samplers, time, world, visiting);
    return world;
  };
};

/** Compute world-space transforms for all bone nodes at a single clip time. */
export const poseBonesAt = (
  nodes: Readonly<Record<string, SceneNode>>,
  chMap: ReadonlyMap<string, TransformChannel>,
  t: number,
): ReadonlyMap<string, PosedTransform> => prepareBonePoseSampler(nodes, chMap)(t);

const transformBasisAxis = (
  axis: Vec3,
  half: number,
  rw: PosedTransform,
  pw: PosedTransform,
): { readonly dir: Vec3; readonly half: number } => {
  const localVec = localVectorOf(rw, [axis[0] * half, axis[1] * half, axis[2] * half]);
  const worldVec = mulMat3Vec3(pw.linear, localVec);
  const len = Math.hypot(worldVec[0], worldVec[1], worldVec[2]);
  if (len <= 1e-6) return { dir: axis, half: 0 };
  return {
    dir: [worldVec[0] / len, worldVec[1] / len, worldVec[2] / len],
    half: len,
  };
};

/** Transform a rest-pose OBB into posed world coordinates using its owning bone transform. */
export const transformObb = (
  obb: AuditObb,
  restWorld: ReadonlyMap<string, PosedTransform>,
  posedWorld: ReadonlyMap<string, PosedTransform>,
): AuditObb => {
  if (!obb.parentId) return obb;
  const rw = restWorld.get(obb.parentId);
  const pw = posedWorld.get(obb.parentId);
  if (!rw || !pw) return obb;
  const ax = transformBasisAxis(obb.ax, obb.half[0], rw, pw);
  const ay = transformBasisAxis(obb.ay, obb.half[1], rw, pw);
  const az = transformBasisAxis(obb.az, obb.half[2], rw, pw);
  const center = worldPointOf(pw, localVectorOf(rw, sub3(obb.center, rw.pos)));
  const vx = scale3(ax.dir, ax.half * 2);
  const vy = scale3(ay.dir, ay.half * 2);
  const vz = scale3(az.dir, az.half * 2);
  const p000 = sub3(center, scale3(add3(add3(vx, vy), vz), 0.5));
  const { corners, aabbMin, aabbMax } = obbCornersAndBounds(p000, vx, vy, vz);
  return {
    ...obb,
    center,
    half: [ax.half, ay.half, az.half],
    ax: ax.dir,
    ay: ay.dir,
    az: az.dir,
    corners,
    aabbMin,
    aabbMax,
    volume: Math.abs(dot3(vx, cross3(vy, vz))),
  };
};

/** Collect sorted sample timestamps covering regular intervals and every keyframe time. */
export const collectClipSampleTimes = (clip: AnimationClip, minSteps = 8): readonly number[] => {
  const times = new Set<number>();
  const steps = Math.min(24, Math.max(minSteps, Math.ceil(clip.durationSeconds * 12)));
  for (let i = 0; i <= steps; i += 1) times.add((i / steps) * clip.durationSeconds);
  for (const ch of Object.values(clip.channels)) {
    for (const k of ch.keys) {
      if (k.timeSeconds >= 0 && k.timeSeconds <= clip.durationSeconds) times.add(k.timeSeconds);
    }
  }
  return [...times].sort((a, b) => a - b);
};

export interface PoseClearanceViolation {
  readonly label: string;
  readonly moving: AuditObb;
  readonly obstacle: AuditObb;
  readonly depth: number;
  readonly delta: readonly [number, number, number];
}

const firstPoseOverlap = (
  label: string,
  movingObbs: readonly AuditObb[],
  obstacleObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  posedWorld: ReadonlyMap<string, PosedTransform>,
  maxAllowed: number,
): PoseClearanceViolation | null => {
  const posedObstacles = obstacleObbs.map((o) => transformObb(o, restWorld, posedWorld));
  for (const m of movingObbs) {
    const pm = transformObb(m, restWorld, posedWorld);
    for (const o of posedObstacles) {
      const depth = obbPenetrationDepth(pm, o);
      if (depth > maxAllowed) {
        const delta = inverseObbOriginDelta(
          obbSeparationDelta(pm, o, depth),
          m,
          m.parentId ? posedWorld.get(m.parentId) : undefined,
        );
        return { label, moving: m, obstacle: o, depth, delta };
      }
    }
  }
  return null;
};

/** Scan rest pose and all animation clip sample times for the first OBB clearance violation. */
export const findFirstPoseClearanceViolation = (
  model: CompiledModel,
  movingObbs: readonly AuditObb[],
  obstacleObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  restMaxDepth: number,
  clipMaxDepth: number,
): PoseClearanceViolation | null => {
  if (movingObbs.length === 0 || obstacleObbs.length === 0) return null;
  const restHit = firstPoseOverlap(
    'rest',
    movingObbs,
    obstacleObbs,
    restWorld,
    restWorld,
    restMaxDepth,
  );
  if (restHit) return restHit;
  for (const clip of Object.values(model.animations)) {
    const samplePose = prepareBonePoseSampler(model.scene.nodes, buildChannelLookup(clip));
    for (const t of collectClipSampleTimes(clip)) {
      const hit = firstPoseOverlap(
        `${clip.name}@${t.toFixed(2)}s`,
        movingObbs,
        obstacleObbs,
        restWorld,
        samplePose(t),
        clipMaxDepth,
      );
      if (hit) return hit;
    }
  }
  return null;
};
