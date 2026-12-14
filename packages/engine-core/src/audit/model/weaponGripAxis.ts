import { localVectorOf } from '../../animation/worldPose';
import { cross3, normalize3, dot3, sub3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { BoneNode } from '../../model/scene';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import type { AuditSuggestedFix } from '../contract';
import type { AuditObb } from './primObb';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  prepareBonePoseSampler,
  rotateVec,
  type PosedTransform,
} from './poseObb';

export interface HandheldSocket {
  readonly bone: BoneNode;
  readonly fromPort: string;
  readonly toPort: string;
}

export interface GripIssue {
  readonly message: string;
  readonly suggestedFix: AuditSuggestedFix;
}

export const gripSocket = (telemetry?: AssetAuthoringTelemetry) =>
  telemetry?.rigSockets?.find((s) => s.role === 'grip');

const STANCE_CAST_AIM_CLIP_RE =
  /^(?:.*_)?(?:idle|stance|cast|channel|aim|brace|heal|ready|guard)(?:_.*)?$/i;
const BOW_OR_SHIELD_CLIP_RE = /(?:^|_)(?:bow|shield)(?:_|$)/i;
export const checksAim = (name: string) =>
  STANCE_CAST_AIM_CLIP_RE.test(name) && !BOW_OR_SHIELD_CLIP_RE.test(name);
export const MAX_STANCE_TIP_BACKWARD_Z = 0.2;

interface GripFrame {
  readonly origin: Vec3;
  readonly xAxis: Vec3;
  readonly yAxis: Vec3;
  readonly zAxis: Vec3;
  readonly jointPose: PosedTransform | undefined;
}

const IDENTITY_AXES = {
  xAxis: [1, 0, 0] as Vec3,
  yAxis: [0, 1, 0] as Vec3,
  zAxis: [0, 0, 1] as Vec3,
};

const worldToJointLocal = (point: Vec3, pose: PosedTransform | undefined): Vec3 =>
  pose ? localVectorOf(pose, sub3(point, pose.pos)) : point;

const toGripFramePoint = (point: Vec3, frame: GripFrame): Vec3 => {
  const rel = sub3(worldToJointLocal(point, frame.jointPose), frame.origin);
  return [dot3(rel, frame.xAxis), dot3(rel, frame.yAxis), dot3(rel, frame.zAxis)];
};

const resolveStandaloneGripFrame = (
  sockets: readonly HandheldSocket[],
  rawTelemetry: AssetAuthoringTelemetry | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): GripFrame => {
  if (rawTelemetry?.grip) {
    const { origin, normal } = rawTelemetry.grip;
    const zAxis = normalize3(normal);
    const up: Vec3 = Math.abs(zAxis[1]) > 0.99 ? [0, 0, -1] : [0, 1, 0];
    const xAxis = normalize3(cross3(up, zAxis));
    return { origin, xAxis, yAxis: cross3(zAxis, xAxis), zAxis, jointPose: undefined };
  }
  if (sockets.length > 0) {
    const first = sockets[0]!;
    const jointPose = restWorld.get(first.bone.id);
    return {
      origin: jointPose ? [0, 0, 0] : first.bone.transform.pivot,
      ...IDENTITY_AXES,
      jointPose,
    };
  }
  const rigGrip = gripSocket(rawTelemetry);
  if (rigGrip) {
    return {
      origin: rigGrip.origin,
      xAxis: rigGrip.xAxis ?? IDENTITY_AXES.xAxis,
      yAxis: rigGrip.upAxis ?? IDENTITY_AXES.yAxis,
      zAxis: rigGrip.zAxis ?? IDENTITY_AXES.zAxis,
      jointPose: restWorld.get(rigGrip.jointId),
    };
  }
  throw new Error('Standalone item requires a declared grip anchor with an axis.');
};

export const isPrimaryAxisMainHandWeapon = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
  rawTelemetry?: AssetAuthoringTelemetry,
): boolean =>
  model.profile === 'prop' &&
  !sockets.some((s) => {
    const owner = s.bone.parentId && model.scene.nodes[s.bone.parentId];
    return owner && owner.kind === 'bone' && owner.limb === 'arm';
  }) &&
  Boolean(rawTelemetry?.grip || gripSocket(rawTelemetry) || sockets.length);

const measureGripExtents = (
  solids: readonly AuditObb[],
  gripFrame: GripFrame,
): { readonly maxNegZ: number; readonly maxPosZ: number; readonly maxAbsXY: number } => {
  let maxNegZ = 0;
  let maxPosZ = 0;
  let maxAbsXY = 0;
  for (const obb of solids) {
    for (const c of obb.corners) {
      const [gx, gy, gz] = toGripFramePoint(c, gripFrame);
      if (-gz > maxNegZ) maxNegZ = -gz;
      if (gz > maxPosZ) maxPosZ = gz;
      const xy = Math.max(Math.abs(gx), Math.abs(gy));
      if (xy > maxAbsXY) maxAbsXY = xy;
    }
  }
  return { maxNegZ, maxPosZ, maxAbsXY };
};

/** Enforce canonical -Z tip extent in HandGrip space for standalone main-hand weapons. */
export const checkStandaloneWeaponAxis = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
  solids: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  rawTelemetry?: AssetAuthoringTelemetry,
): GripIssue | null => {
  if (!isPrimaryAxisMainHandWeapon(model, sockets, rawTelemetry) || solids.length === 0) {
    return null;
  }
  const gripFrame = resolveStandaloneGripFrame(sockets, rawTelemetry, restWorld);
  const { maxNegZ, maxPosZ, maxAbsXY } = measureGripExtents(solids, gripFrame);
  if (maxNegZ > 1 && maxNegZ > maxPosZ && maxNegZ >= maxAbsXY) return null;
  return {
    message: `${model.name}: standalone weapon primary tip must extend along -Z in HandGrip space (negZ=${maxNegZ.toFixed(2)}u, posZ=${maxPosZ.toFixed(2)}u, maxXY=${maxAbsXY.toFixed(2)}u).`,
    suggestedFix: {
      target: 'root',
      field: 'geometry',
      hint: 'Orient weapon shaft/blade toward -Z from grip origin (0u,0u,0u) with butt/pommel toward +Z.',
    },
  };
};

/** Resolve the primary weapon socket/aim bone id for a non-prop character rig. */
export const findWeaponAimBoneId = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
): string | null => {
  if (model.profile === 'prop') return null;
  if (sockets.length > 0) return sockets[0]!.bone.id;
  return (
    Object.values(model.scene.nodes).find(
      (n) => n.kind === 'bone' && n.role === 'prop' && n.attachment === 'held',
    )?.id ?? null
  );
};

/** Enforce forward/upright -Z weapon tip orientation (dir.z <= +0.20) in stance/cast/aim clips. */
export const checkWeaponForwardInStanceClips = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
): GripIssue | null => {
  const weaponBoneId = findWeaponAimBoneId(model, sockets);
  if (!weaponBoneId) return null;
  for (const clip of Object.values(model.animations)) {
    if (!checksAim(clip.name)) continue;
    const samplePose = prepareBonePoseSampler(model.scene.nodes, buildChannelLookup(clip));
    for (const t of collectClipSampleTimes(clip)) {
      const posed = samplePose(t);
      const q = posed.get(weaponBoneId)?.quat;
      if (!q) continue;
      const dir = rotateVec(q, [0, 0, -1]);
      if (dir[2] > MAX_STANCE_TIP_BACKWARD_Z + 1e-4) {
        return {
          message: `${clip.name}@${t.toFixed(2)}s: weapon tip points backward (dir.z=${dir[2].toFixed(2)} > +${MAX_STANCE_TIP_BACKWARD_Z.toFixed(2)}).`,
          suggestedFix: {
            target: weaponBoneId,
            field: 'rotation',
            hint: `Adjust held attachment pitch in "${clip.name}" so weapon -Z tip faces forward/up (dir.z <= +0.20).`,
          },
        };
      }
    }
  }
  return null;
};
