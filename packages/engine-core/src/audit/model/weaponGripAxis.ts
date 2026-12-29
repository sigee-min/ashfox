import { compareText } from '@ashfox/internal-contracts';
import {
  buildChannelLookup,
  localVectorOf,
  prepareBonePoseSampler,
  type WorldPose,
} from '../../animation/worldPose';
import { cross3, normalize3, dot3, sub3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { BoneNode } from '../../model/scene';
import type { AssetAuthoringTelemetry, RigSocketAuthoringTelemetry } from '../../model/telemetry';
import { rotateVec3ByQuat } from '../../model/transform';
import type { AuditGateIssue } from '../contract';
import { boneIsOrDescendsFrom, type AuditSceneGeometry } from './geometry';
import { collectClipSampleTimes } from './poseObb';

export const checksAim = (purpose: import('../../model/motion').MotionPurpose | undefined) =>
  purpose === 'aim' || purpose === 'aim_rest';
export const MAX_STANCE_TIP_BACKWARD_Z = 0.2;

interface GripFrame {
  readonly origin: Vec3;
  readonly xAxis: Vec3;
  readonly yAxis: Vec3;
  readonly zAxis: Vec3;
  readonly jointPose: WorldPose | undefined;
}

const IDENTITY_AXES = {
  xAxis: [1, 0, 0] as Vec3,
  yAxis: [0, 1, 0] as Vec3,
  zAxis: [0, 0, 1] as Vec3,
};

export interface Equipment {
  readonly sockets: readonly BoneNode[];
  readonly primary: string | undefined;
  readonly rigGrip: RigSocketAuthoringTelemetry | undefined;
  readonly grip: AssetAuthoringTelemetry['grip'];
  readonly standalone: boolean;
  readonly mounted: boolean;
  readonly conflict: boolean;
  readonly aimBone: string | undefined;
}

export const resolveEquipment = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  rawTelemetry?: AssetAuthoringTelemetry,
): Equipment => {
  const nodes = model.scene.nodes;
  const sockets: BoneNode[] = [];
  for (const socket of rawTelemetry?.sockets ?? []) {
    const bone = nodes[socket.boneId];
    if (bone?.kind === 'bone' && socket.role === 'grip') sockets.push(bone);
  }
  sockets.sort((a, b) => compareText(a.id, b.id));
  const ownsGeometry = (id: string) =>
    scene.obbs.some((o) => boneIsOrDescendsFrom(o.parentId, id, scene.boneParents));
  const held = Object.values(nodes).find(
    (n) => n.kind === 'bone' && n.role === 'prop' && n.attachment === 'held' && ownsGeometry(n.id),
  );
  const rigGrip = rawTelemetry?.rigSockets?.find(
    (s) => s.role === 'grip' && (held ? s.jointId === held.id : ownsGeometry(s.jointId)),
  );
  // An assisting socket can sort before the held item in a two-hand assembly.
  const mount = held && sockets.find((b) => boneIsOrDescendsFrom(b.id, held.id, scene.boneParents));
  const primary = mount?.id ?? held?.id ?? sockets[0]?.id ?? rigGrip?.jointId;
  const standalone = model.profile === 'prop' && Boolean(rawTelemetry?.grip || primary);
  const worn =
    rawTelemetry?.armor ||
    (scene.obbs.length > 0 &&
      scene.obbs.every((o) => o.jointRole && o.jointRole !== 'root' && o.jointRole !== 'prop'));
  return {
    sockets,
    primary,
    rigGrip: rigGrip?.jointId === primary ? rigGrip : undefined,
    grip: rawTelemetry?.grip,
    standalone,
    mounted: model.profile === 'prop' && (standalone || worn),
    conflict: Boolean(rawTelemetry?.armor && rawTelemetry.grip),
    aimBone: model.profile !== 'prop' && (sockets.length || held) ? primary : undefined,
  };
};

const resolveStandaloneGripFrame = (
  { grip, rigGrip, primary }: Equipment,
  restWorld: ReadonlyMap<string, WorldPose>,
): GripFrame => {
  if (grip) {
    const { origin, normal } = grip;
    const zAxis = normalize3(normal);
    const up: Vec3 = Math.abs(zAxis[1]) > 0.99 ? [0, 0, -1] : [0, 1, 0];
    const xAxis = normalize3(cross3(up, zAxis));
    return { origin, xAxis, yAxis: cross3(zAxis, xAxis), zAxis, jointPose: undefined };
  }
  if (rigGrip) {
    return {
      origin: rigGrip.origin,
      xAxis: rigGrip.xAxis ?? IDENTITY_AXES.xAxis,
      yAxis: rigGrip.upAxis ?? IDENTITY_AXES.yAxis,
      zAxis: rigGrip.zAxis ?? IDENTITY_AXES.zAxis,
      jointPose: restWorld.get(rigGrip.jointId),
    };
  }
  return { origin: [0, 0, 0], ...IDENTITY_AXES, jointPose: restWorld.get(primary!) };
};

/** Enforce canonical -Z extent on the held subtree, independently of worn geometry. */
export const checkStandaloneWeaponAxis = (
  model: CompiledModel,
  equipment: Equipment,
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, WorldPose>,
): AuditGateIssue | null => {
  if (!equipment.standalone) return null;
  const { primary } = equipment;
  const solids = scene.obbs.filter(
    (o) => !o.isPlane && (!primary || boneIsOrDescendsFrom(o.parentId, primary, scene.boneParents)),
  );
  const gripFrame = resolveStandaloneGripFrame(equipment, restWorld);
  let maxNegZ = 0;
  let maxPosZ = 0;
  let maxAbsXY = 0;
  for (const obb of solids) {
    for (const c of obb.corners) {
      const local = gripFrame.jointPose
        ? localVectorOf(gripFrame.jointPose, sub3(c, gripFrame.jointPose.pos))
        : c;
      const rel = sub3(local, gripFrame.origin);
      const gx = dot3(rel, gripFrame.xAxis);
      const gy = dot3(rel, gripFrame.yAxis);
      const gz = dot3(rel, gripFrame.zAxis);
      if (-gz > maxNegZ) maxNegZ = -gz;
      if (gz > maxPosZ) maxPosZ = gz;
      const xy = Math.max(Math.abs(gx), Math.abs(gy));
      if (xy > maxAbsXY) maxAbsXY = xy;
    }
  }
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

/** Enforce forward/upright -Z weapon tip orientation (dir.z <= +0.20) in stance/cast/aim clips. */
export const checkWeaponForwardInStanceClips = (
  model: CompiledModel,
  weaponBoneId: string | undefined,
): AuditGateIssue | null => {
  if (!weaponBoneId) return null;
  for (const clip of Object.values(model.animations)) {
    if (!checksAim(clip.purpose)) continue;
    const samplePose = prepareBonePoseSampler(model.scene.nodes, buildChannelLookup(clip));
    for (const t of collectClipSampleTimes(clip)) {
      const posed = samplePose(t);
      const q = posed.get(weaponBoneId)?.quat;
      if (!q) continue;
      const dir = rotateVec3ByQuat([0, 0, -1], q);
      if (dir[2] > MAX_STANCE_TIP_BACKWARD_Z + 1e-4) {
        return {
          message: `${clip.name}@${t.toFixed(2)}s: weapon tip points backward (dir.z=${dir[2].toFixed(2)} > +${MAX_STANCE_TIP_BACKWARD_Z.toFixed(2)}).`,
          suggestedFix: {
            target: weaponBoneId,
            field: 'rotate',
            hint: `Adjust held attachment pitch in "${clip.name}" so weapon -Z tip faces forward/up (dir.z <= +0.20).`,
          },
        };
      }
    }
  }
  return null;
};
