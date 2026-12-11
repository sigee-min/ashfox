import { conjugateQuat } from '../../animation/quat';
import { dot3, sub3 } from '../../math/vec3';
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

const PRIMARY_WEAPON_KINDS = new Set([
  'staff',
  'onehand_melee',
  'twohand_melee',
  'crossbow',
  'rifle',
  'pistol',
]);
const STANCE_CAST_AIM_CLIP_RE =
  /^(?:.*_)?(?:idle|stance|cast|channel|aim|brace|heal|ready|guard)(?:_.*)?$/i;
const BOW_OR_SHIELD_CLIP_RE = /(?:^|_)(?:bow|shield)(?:_|$)/i;
const MAX_STANCE_TIP_BACKWARD_Z = 0.2;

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

const unscaleAxis = (v: number, s: number): number => (Math.abs(s) > 1e-6 ? v / s : v);

const worldToJointLocal = (point: Vec3, pose: PosedTransform | undefined): Vec3 => {
  if (!pose) return point;
  const unrot = rotateVec(conjugateQuat(pose.quat), sub3(point, pose.pos));
  return [
    unscaleAxis(unrot[0], pose.scale[0]),
    unscaleAxis(unrot[1], pose.scale[1]),
    unscaleAxis(unrot[2], pose.scale[2]),
  ];
};

const toGripFramePoint = (point: Vec3, frame: GripFrame): Vec3 => {
  const rel = sub3(worldToJointLocal(point, frame.jointPose), frame.origin);
  return [dot3(rel, frame.xAxis), dot3(rel, frame.yAxis), dot3(rel, frame.zAxis)];
};

const resolveStandaloneGripFrame = (
  sockets: readonly HandheldSocket[],
  rawTelemetry: AssetAuthoringTelemetry | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): GripFrame => {
  if (sockets.length > 0) {
    const first = sockets[0]!;
    const jointPose = restWorld.get(first.bone.id);
    return {
      origin: jointPose ? [0, 0, 0] : first.bone.transform.pivot,
      ...IDENTITY_AXES,
      jointPose,
    };
  }
  const rigGrip = rawTelemetry?.rigSockets?.find(
    (s) => s.id === 'grip' || s.contract === 'HandGrip',
  );
  if (rigGrip) {
    return {
      origin: rigGrip.origin,
      xAxis: rigGrip.xAxis ?? IDENTITY_AXES.xAxis,
      yAxis: rigGrip.upAxis ?? IDENTITY_AXES.yAxis,
      zAxis: rigGrip.zAxis ?? IDENTITY_AXES.zAxis,
      jointPose: restWorld.get(rigGrip.jointId),
    };
  }
  const anchorGrip = rawTelemetry?.anchors?.find((a) => a.id === 'grip');
  return anchorGrip
    ? {
        origin: anchorGrip.offset,
        ...IDENTITY_AXES,
        jointPose: restWorld.get(anchorGrip.jointId),
      }
    : { origin: [0, 0, 0], ...IDENTITY_AXES, jointPose: undefined };
};

/** Return true if the compiled asset is a standalone main-hand weapon prop oriented on -Z. */
export const isPrimaryAxisMainHandWeapon = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
  rawTelemetry?: AssetAuthoringTelemetry,
): boolean => {
  if (model.profile !== 'prop') return false;
  if (rawTelemetry?.weaponMeta) {
    const { kind, socket } = rawTelemetry.weaponMeta;
    return socket === 'main_hand' && PRIMARY_WEAPON_KINDS.has(kind);
  }
  const hasTipAnchor =
    rawTelemetry?.anchors?.some((a) => a.id === 'tip' || a.id === 'muzzle') ?? false;
  const hasHandGripRig =
    rawTelemetry?.rigSockets?.some((s) => s.id === 'grip' || s.contract === 'HandGrip') ?? false;
  const hasGripSocket = sockets.some((s) => s.toPort === 'grip');
  return (
    hasHandGripRig ||
    (hasTipAnchor &&
      (hasGripSocket || Boolean(rawTelemetry?.anchors?.some((a) => a.id === 'grip'))))
  );
};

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
  const weaponNode = model.scene.nodes['weapon'];
  return weaponNode?.kind === 'bone' ? weaponNode.id : null;
};

/** Enforce forward/upright -Z weapon tip orientation (dir.z <= +0.20) in stance/cast/aim clips. */
export const checkWeaponForwardInStanceClips = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
): GripIssue | null => {
  const weaponBoneId = findWeaponAimBoneId(model, sockets);
  if (!weaponBoneId) return null;
  for (const clip of Object.values(model.animations)) {
    if (!STANCE_CAST_AIM_CLIP_RE.test(clip.name) || BOW_OR_SHIELD_CLIP_RE.test(clip.name)) continue;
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
            hint: `Adjust right_arm/right_hand/weapon pitch in "${clip.name}" so weapon -Z tip faces forward/up (dir.z <= +0.20).`,
          },
        };
      }
    }
  }
  return null;
};
