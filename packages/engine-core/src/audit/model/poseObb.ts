import { sampleComposedNumericTransformChannel } from '../../animation/numericChannel';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  quatFromEulerXyzDeg,
  slerpQuat,
} from '../../animation/quat';
import type { Quat } from '../../animation/contract';
import { add3, mul3, scale3, sub3 } from '../../math/vec3';
import type { Vec3 } from '../../model/identity';
import type { AnimationClip, TransformChannel } from '../../model/motion';
import type { SceneNode } from '../../model/scene';
import type { AuditObb } from './geometry';
import { obbCornersAndBounds } from './primObb';

export interface PosedTransform {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
}

const IDENTITY_POSE: PosedTransform = { pos: [0, 0, 0], quat: IDENTITY_QUAT, scale: [1, 1, 1] };

/** Rotate a 3D vector by a unit quaternion. */
export const rotateVec = (q: Quat, v: Vec3): Vec3 => {
  const [qx, qy, qz, qw] = q;
  const cx = qy * v[2] - qz * v[1];
  const cy = qz * v[0] - qx * v[2];
  const cz = qx * v[1] - qy * v[0];
  const sx = qy * cz - qz * cy;
  const sy = qz * cx - qx * cz;
  const sz = qx * cy - qy * cx;
  return [v[0] + 2 * (qw * cx + sx), v[1] + 2 * (qw * cy + sy), v[2] + 2 * (qw * cz + sz)];
};

const round2Clean = (v: number): number => Math.round(v * 100) / 100 || 0;

const unscaleAxis = (v: number, s: number): number => (Math.abs(s) > 1e-6 ? v / s : v);

const inversePoseRaw = (worldDelta: Vec3, pose: PosedTransform | undefined): Vec3 => {
  if (!pose) return worldDelta;
  const unrot = rotateVec(conjugateQuat(pose.quat), worldDelta);
  return [
    unscaleAxis(unrot[0], pose.scale[0]),
    unscaleAxis(unrot[1], pose.scale[1]),
    unscaleAxis(unrot[2], pose.scale[2]),
  ];
};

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
  return roundVec2(rotateVec(conjugateQuat(quatFromEulerXyzDeg(obb.primRotation)), inParent));
};

const sampleComposedVec = (ch: TransformChannel | undefined, t: number, restValue: Vec3): Vec3 => {
  if (!ch || ch.keys.length === 0) return restValue;
  const sampled = sampleComposedNumericTransformChannel(ch, t, { restValue });
  return sampled ? [sampled[0], sampled[1], sampled[2]] : restValue;
};

const interpolateQuatKeys = (keys: TransformChannel['keys'], t: number): Quat => {
  if (t <= keys[0]!.timeSeconds) return keys[0]!.quaternion ?? IDENTITY_QUAT;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (t > b.timeSeconds) continue;
    const qa = a.quaternion ?? IDENTITY_QUAT;
    if (a.interpolation === 'step' || b.timeSeconds <= a.timeSeconds) return qa;
    const qb = b.quaternion ?? IDENTITY_QUAT;
    const u = (t - a.timeSeconds) / (b.timeSeconds - a.timeSeconds);
    return slerpQuat(qa, qb, u);
  }
  return keys[keys.length - 1]!.quaternion ?? IDENTITY_QUAT;
};

const sampleQuatChannel = (ch: TransformChannel | undefined, t: number, restEuler: Vec3): Quat => {
  const restQ = quatFromEulerXyzDeg(restEuler);
  if (!ch || ch.keys.length === 0) return restQ;
  if (ch.keys.some((k) => k.quaternion !== undefined)) {
    return mulQuat(restQ, interpolateQuatKeys(ch.keys, t));
  }
  const sampled = sampleComposedNumericTransformChannel(ch, t, { restValue: restEuler });
  return sampled ? quatFromEulerXyzDeg([sampled[0], sampled[1], sampled[2]]) : restQ;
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

const nodeOrigin = (node: SceneNode): Vec3 => add3(node.transform.pivot, node.transform.position);

const resolveBoneWorld = (
  id: string,
  nodes: Readonly<Record<string, SceneNode>>,
  chMap: ReadonlyMap<string, TransformChannel>,
  t: number,
  world: Map<string, PosedTransform>,
  visiting: Set<string>,
): PosedTransform => {
  const cached = world.get(id);
  if (cached) return cached;
  const node = nodes[id];
  if (visiting.has(id) || !node || node.kind !== 'bone') return IDENTITY_POSE;
  visiting.add(id);
  const parentNode = node.parentId ? nodes[node.parentId] : undefined;
  const p = parentNode
    ? resolveBoneWorld(parentNode.id, nodes, chMap, t, world, visiting)
    : IDENTITY_POSE;
  const restLocalPos = parentNode
    ? sub3(nodeOrigin(node), nodeOrigin(parentNode))
    : nodeOrigin(node);
  const lPos = sampleComposedVec(chMap.get(`${id}:position`), t, restLocalPos);
  const lQuat = sampleQuatChannel(chMap.get(`${id}:rotation`), t, node.transform.rotation);
  const lScale = sampleComposedVec(chMap.get(`${id}:scale`), t, node.transform.scale);
  const out: PosedTransform = {
    pos: add3(p.pos, rotateVec(p.quat, mul3(lPos, p.scale))),
    quat: mulQuat(p.quat, lQuat),
    scale: mul3(p.scale, lScale),
  };
  visiting.delete(id);
  world.set(id, out);
  return out;
};

/** Compute world-space transforms for all bone nodes at clip time `t`. */
export const poseBonesAt = (
  nodes: Readonly<Record<string, SceneNode>>,
  chMap: ReadonlyMap<string, TransformChannel>,
  t: number,
): ReadonlyMap<string, PosedTransform> => {
  const world = new Map<string, PosedTransform>();
  const visiting = new Set<string>();
  for (const n of Object.values(nodes)) {
    if (n.kind === 'bone') resolveBoneWorld(n.id, nodes, chMap, t, world, visiting);
  }
  return world;
};

const safeRatio = (posed: number, rest: number): number =>
  Math.abs(rest) <= 1e-6 ? 1 : posed / rest;

const transformBasisAxis = (
  axis: Vec3,
  half: number,
  invR: Quat,
  relScale: Vec3,
  posedQ: Quat,
): { readonly dir: Vec3; readonly half: number } => {
  const localVec = mul3(
    rotateVec(invR, [axis[0] * half, axis[1] * half, axis[2] * half]),
    relScale,
  );
  const worldVec = rotateVec(posedQ, localVec);
  const len = Math.hypot(worldVec[0], worldVec[1], worldVec[2]);
  if (len <= 1e-6) return { dir: axis, half: 0 };
  return { dir: [worldVec[0] / len, worldVec[1] / len, worldVec[2] / len], half: len };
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
  const invR = conjugateQuat(rw.quat);
  const relScale: Vec3 = [
    safeRatio(pw.scale[0], rw.scale[0]),
    safeRatio(pw.scale[1], rw.scale[1]),
    safeRatio(pw.scale[2], rw.scale[2]),
  ];
  const localCenter = mul3(rotateVec(invR, sub3(obb.center, rw.pos)), relScale);
  const ax = transformBasisAxis(obb.ax, obb.half[0], invR, relScale, pw.quat);
  const ay = transformBasisAxis(obb.ay, obb.half[1], invR, relScale, pw.quat);
  const az = transformBasisAxis(obb.az, obb.half[2], invR, relScale, pw.quat);
  const center = add3(pw.pos, rotateVec(pw.quat, localCenter));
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
    volume: Math.max(0, ax.half * ay.half * az.half * 8),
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
