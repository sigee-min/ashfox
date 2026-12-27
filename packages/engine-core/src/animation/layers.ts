import { TRANSFORM_CHANNELS } from '../model/motion';
import { add3, mul3 } from '../math/vec3';
import type {
  ClipSpec,
  ContactCue,
  FootLockWindow,
  IkLimbSpec,
  JointTrack,
  LayerSpec,
  Quat,
  RigJoint,
  RigSpec,
} from './contract';
import type { Vec3 } from '../model/identity';
import { compileGait, type FootTrajectory } from './gait';
import { length3 } from '../math/vec3';
import { buildRigJointIndex, computeWorldTransforms } from './rigIndex';
import {
  applyPreparedWaves,
  prepareJointTrackSamplers,
  prepareLayerWaves,
  preparePoseChannels,
  resolveRootPositionJointId,
  samplePreparedTracks,
  trackKey,
  type PreparedJointPose,
  type PreparedJointTracks,
  type PreparedJointWaves,
  type PreparedLayer,
} from './layerSample';
import { flapComLiftAmp } from './wave';
import {
  quatFromAxisAngle,
  IDENTITY_QUAT,
  composeJointQuat,
  mulQuat,
  scaleQuatPower,
  slerpQuat,
} from './quat';

export interface EvaluatedJointTransform {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
}

export type LocalPose = Readonly<Record<string, EvaluatedJointTransform>>;

interface PreparedJointLayerBinding {
  readonly lookAhead?: Quat;
  readonly weight: number;
  readonly additive: boolean;
  readonly tracks: PreparedJointTracks | undefined;
  readonly pose: PreparedJointPose | undefined;
  readonly waves: PreparedJointWaves | undefined;
  readonly touchesPos: boolean;
  readonly touchesRot: boolean;
  readonly touchesScale: boolean;
}

interface PreparedStackLayer extends PreparedLayer {
  readonly weight: number;
  readonly gait: ReturnType<typeof compileGait> | null;
}

export type LimbConstraint =
  | {
      readonly kind: 'explicit';
      readonly windows: readonly FootLockWindow[];
      readonly groundVelocity?: Vec3;
    }
  | {
      readonly kind: 'gait';
      readonly weight: number;
      readonly windows: readonly FootLockWindow[];
      readonly bodyId?: string;
      readonly trajectory: FootTrajectory;
      readonly groundVelocity: Vec3;
      readonly yawRate: number;
    };

const includesJoint = (layer: PreparedLayer, id: string): boolean =>
  layer.maskSet === null || layer.maskSet.has(id);

const lerpVec3 = (a: Vec3, b: Vec3, w: number): Vec3 => [
  a[0] + (b[0] - a[0]) * w,
  a[1] + (b[1] - a[1]) * w,
  a[2] + (b[2] - a[2]) * w,
];

const collectLayerTouched = (
  layer: LayerSpec,
  map: ReadonlyMap<string, JointTrack>,
  joints: readonly RigJoint[],
  posesByJoint: ReadonlyMap<string, PreparedJointPose>,
  comLiftJointId: string | undefined,
): ReadonlySet<string> => {
  const touched = new Set(map.keys());
  if (layer.mirrorMode) {
    for (const joint of joints) {
      if (!joint.mirror || TRANSFORM_CHANNELS.some((p) => map.has(trackKey(joint.id, p)))) continue;
      for (const p of TRANSFORM_CHANNELS) {
        if (map.has(trackKey(joint.mirror, p))) touched.add(trackKey(joint.id, p));
      }
    }
  }
  for (const wave of layer.waves ?? []) {
    touched.add(trackKey(wave.jointId, wave.property));
    if (comLiftJointId !== undefined && flapComLiftAmp(wave.spec) !== 0) {
      touched.add(trackKey(comLiftJointId, 'position'));
    }
  }
  for (const [jointId, pose] of posesByJoint) {
    if (pose.position) touched.add(trackKey(jointId, 'position'));
    if (pose.rotation) touched.add(trackKey(jointId, 'rotation'));
    if (pose.scale) touched.add(trackKey(jointId, 'scale'));
  }
  return touched;
};

const evaluateBinding = (
  b: PreparedJointLayerBinding,
  time: number,
  dur: number,
): {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
} => {
  const raw = samplePreparedTracks(b.tracks, time);
  if (b.lookAhead) raw.rotation = mulQuat(b.lookAhead, raw.rotation);
  if (b.pose) {
    if (b.pose.position) raw.position = add3(raw.position, b.pose.position(time));
    if (b.pose.scale) raw.scale = mul3(raw.scale, b.pose.scale(time));
    if (b.pose.rotation) raw.rotation = mulQuat(raw.rotation, b.pose.rotation(time));
  }
  return applyPreparedWaves(b.waves, time, dur, raw);
};

export const deriveGaitRigMetrics = (rig: RigSpec) => {
  const legs = (rig.ikLimbs ?? []).filter((ik) => {
    const end = rig.joints.find((j) => j.id === ik.endEffectorId);
    return end?.limb === 'leg' && end.role === 'end_limb';
  });
  if (legs.length === 0) return undefined;
  const rigIndex = buildRigJointIndex(rig.joints);
  const restPose: Record<
    string,
    { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 }
  > = {};
  for (const j of rig.joints) {
    restPose[j.id] = {
      position: j.restPosition,
      rotation: j.restRotation,
      scale: j.restScale,
    };
  }
  const restWorld = computeWorldTransforms(rigIndex, restPose);
  let sumLen = 0;
  let reference = 0;
  let sumHipX = 0;
  let sumHipH = 0;
  let minTotal = Infinity;
  let maxDiff = 0;
  for (const ik of legs) {
    const lower = rigIndex.byId.get(ik.chain[1]);
    const end = rigIndex.byId.get(ik.endEffectorId);
    const upper = rigIndex.byId.get(ik.chain[0]);
    if (!lower || !end || !upper) continue;
    const uLen = length3(lower.restPosition);
    const lLen = length3(end.restPosition);
    const total = uLen + lLen;
    sumLen += total;
    reference += ik.referenceLength ?? total;
    minTotal = Math.min(minTotal, total);
    maxDiff = Math.max(maxDiff, Math.abs(uLen - lLen));
    const upperPos = restWorld.get(upper.id)?.pos;
    const endPos = restWorld.get(end.id)?.pos;
    sumHipX += Math.abs(upperPos?.[0] ?? 0);
    sumHipH += Math.max(0.1, (upperPos?.[1] ?? 0) - (endPos?.[1] ?? 0));
  }
  if (!Number.isFinite(minTotal)) return undefined;
  return {
    legLength: sumLen / legs.length,
    legScale: sumLen / reference,
    hipHalfWidth: sumHipX / legs.length,
    maxReach: minTotal,
    minReach: maxDiff,
    hipHeight: sumHipH / legs.length,
  };
};

const resolveOptionalGaitMetrics = (clip: ClipSpec) =>
  clip.layers.some((l) => l.gait) ? deriveGaitRigMetrics(clip.rig) : undefined;

// Look a quarter-cycle into a turn, on the torso and authored look joints.
const turnLook = (gait: LayerSpec['gait'], joint: RigJoint) => {
  if (!gait?.turn || (joint.id !== gait.joints.torso && !joint.lookWeight)) return;
  return quatFromAxisAngle([0, 1, 0], (gait.turn * Math.PI) / 180 / 8);
};

/** Pre-compile gait tracks, prepared channel samplers, waves, and per-joint layer plans once. */
export const prepareLayerEvaluator = (clip: ClipSpec) => {
  const jointsById = new Map(clip.rig.joints.map((j) => [j.id, j]));
  const posesById = new Map((clip.poses ?? []).map((p) => [p.id, p]));
  const gaitCues: ContactCue[] = [];
  const loop = clip.loop === 'loop';
  const comLiftJointId = resolveRootPositionJointId(clip.rig.joints);
  const gaitRig = resolveOptionalGaitMetrics(clip);

  const layers: PreparedStackLayer[] = clip.layers.map((layer) => {
    const map = new Map<string, JointTrack>();
    for (const t of layer.tracks ?? []) map.set(trackKey(t.jointId, t.property), t);
    const gait = layer.gait
      ? compileGait(layer.gait, clip.duration, clip.fps, loop, gaitRig)
      : null;
    if (gait) {
      for (const t of gait.tracks) {
        const key = trackKey(t.jointId, t.property);
        if (!map.has(key)) map.set(key, t);
      }
      gaitCues.push(...gait.cues);
    }
    const posesByJoint = preparePoseChannels(layer.poseKeys ?? [], posesById, loop, clip.duration);
    const touched = collectLayerTouched(layer, map, clip.rig.joints, posesByJoint, comLiftJointId);
    return {
      spec: layer,
      weight: Math.max(0, Math.min(1, layer.weight ?? 1)),
      gait,
      tracksByKey: map,
      jointTracksById: prepareJointTrackSamplers(layer, map, clip.rig.joints, loop, clip.duration),
      posesByJoint,
      wavesByJoint: prepareLayerWaves(layer.waves, comLiftJointId),
      maskSet: layer.mask ? new Set(layer.mask) : null,
      touched,
    };
  });

  const jointPlans = clip.rig.joints.map((joint: RigJoint) => {
    const bindings: PreparedJointLayerBinding[] = [];
    for (const layer of layers) {
      if (layer.weight === 0 || !includesJoint(layer, joint.id)) continue;
      const touchesPos = layer.touched.has(trackKey(joint.id, 'position'));
      const touchesRot = layer.touched.has(trackKey(joint.id, 'rotation'));
      const touchesScale = layer.touched.has(trackKey(joint.id, 'scale'));
      if (!touchesPos && !touchesRot && !touchesScale) continue;
      bindings.push({
        lookAhead: turnLook(layer.spec.gait, joint),
        weight: layer.weight,
        additive: layer.spec.mode === 'additive',
        tracks: layer.jointTracksById.get(joint.id),
        pose: layer.posesByJoint.get(joint.id),
        waves: layer.wavesByJoint.get(joint.id),
        touchesPos,
        touchesRot,
        touchesScale,
      });
    }
    return {
      joint,
      rest: {
        position: joint.restPosition,
        rotation: composeJointQuat(joint.restRotation, IDENTITY_QUAT, undefined, 0, IDENTITY_QUAT),
        scale: joint.restScale,
      },
      bindings,
    };
  });

  return { gaitRig, clip, jointsById, posesById, layers, jointPlans, gaitCues };
};

type PreparedClipEvaluator = ReturnType<typeof prepareLayerEvaluator>;

/** A limb constraint owns both chain rotations, so a mask must include both joints. */
export const resolveLimbConstraints = (
  ctx: PreparedClipEvaluator,
  limb: IkLimbSpec,
): readonly LimbConstraint[] => {
  const gaitConstraints: LimbConstraint[] = [];
  for (const layer of ctx.layers) {
    if (!layer.gait || layer.weight === 0) continue;
    const windows = layer.gait.footContacts[limb.id];
    if (!windows || !limb.chain.every((id) => includesJoint(layer, id))) continue;
    gaitConstraints.push({
      kind: 'gait',
      weight: layer.weight,
      windows,
      bodyId:
        layer.spec.gait?.profile.operation === 'indexed'
          ? (layer.spec.gait.joints.pelvis ?? undefined)
          : undefined,
      trajectory: layer.gait.trajectory,
      groundVelocity: layer.gait.groundVelocity,
      yawRate: layer.gait.yawRate,
    });
  }
  if (gaitConstraints.length > 0) return gaitConstraints;
  return limb.footLockWindows === undefined
    ? []
    : [
        {
          kind: 'explicit',
          windows: limb.footLockWindows,
          ...(limb.groundVelocity ? { groundVelocity: limb.groundVelocity } : {}),
        },
      ];
};

/** Evaluate the full layer stack (`base`, masked `override`, `additive`) for all joints at `time`. */
export const evaluateLayerStack = (ctx: PreparedClipEvaluator, time: number): LocalPose => {
  const result: Record<string, EvaluatedJointTransform> = {};
  const dur = ctx.clip.duration;
  for (const plan of ctx.jointPlans) {
    if (plan.bindings.length === 0) {
      result[plan.joint.id] = plan.rest;
      continue;
    }
    let basePos: Vec3 = [0, 0, 0];
    let baseRot: Quat = IDENTITY_QUAT;
    let baseScale: Vec3 = [1, 1, 1];
    let addPos: Vec3 = [0, 0, 0];
    let addRot: Quat = IDENTITY_QUAT;
    let addScale: Vec3 = [1, 1, 1];
    for (const b of plan.bindings) {
      const w = b.weight;
      const s = evaluateBinding(b, time, dur);
      if (b.additive) {
        addPos = add3(addPos, [s.position[0] * w, s.position[1] * w, s.position[2] * w]);
        addRot = mulQuat(addRot, scaleQuatPower(s.rotation, w));
        addScale = mul3(addScale, [
          1 + (s.scale[0] - 1) * w,
          1 + (s.scale[1] - 1) * w,
          1 + (s.scale[2] - 1) * w,
        ]);
      } else {
        if (b.touchesPos) basePos = lerpVec3(basePos, s.position, w);
        if (b.touchesRot) baseRot = slerpQuat(baseRot, s.rotation, w);
        if (b.touchesScale) baseScale = lerpVec3(baseScale, s.scale, w);
      }
    }
    result[plan.joint.id] = {
      position: add3(plan.joint.restPosition, add3(basePos, addPos)),
      rotation: composeJointQuat(plan.joint.restRotation, baseRot, undefined, 0, addRot),
      scale: mul3(plan.joint.restScale, mul3(baseScale, addScale)),
    };
  }
  return result;
};
