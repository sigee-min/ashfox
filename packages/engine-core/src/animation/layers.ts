import { add3, mul3 } from '../math/vec3';
import type {
  ClipSpec,
  CueEvent,
  FootLockWindow,
  IkLimbSpec,
  JointTrack,
  LayerSpec,
  MotionPose,
  Quat,
  RigJoint,
} from './contract';
import type { Vec3 } from '../model/identity';
import { compileGait, type FootTargetSample } from './gait';
import {
  applyPreparedWaves,
  prepareJointTrackSamplers,
  prepareLayerWaves,
  preparePoseChannels,
  samplePreparedTracks,
  trackKey,
  type PreparedJointPose,
  type PreparedJointTracks,
  type PreparedJointWaves,
  type PreparedLayer,
} from './layerSample';
import { IDENTITY_QUAT, composeJointQuat, mulQuat, scaleQuatPower, slerpQuat } from './quat';

export interface EvaluatedJointTransform {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
}

interface PreparedJointLayerBinding {
  readonly weight: number;
  readonly additive: boolean;
  readonly tracks: PreparedJointTracks | undefined;
  readonly pose: PreparedJointPose | undefined;
  readonly waves: PreparedJointWaves | undefined;
  readonly touchesPos: boolean;
  readonly touchesRot: boolean;
  readonly touchesScale: boolean;
}

interface PreparedJointPlan {
  readonly joint: RigJoint;
  readonly rest: EvaluatedJointTransform;
  readonly bindings: readonly PreparedJointLayerBinding[];
}

interface PreparedClipEvaluator {
  readonly clip: ClipSpec;
  readonly jointsById: ReadonlyMap<string, RigJoint>;
  readonly posesById: ReadonlyMap<string, MotionPose>;
  readonly layers: readonly PreparedStackLayer[];
  readonly jointPlans: readonly PreparedJointPlan[];
  readonly gaitCues: readonly CueEvent[];
}

interface PreparedStackLayer extends PreparedLayer {
  readonly weight: number;
  readonly gait: ReturnType<typeof compileGait> | null;
}

export type LimbConstraint =
  | { readonly kind: 'explicit'; readonly windows: readonly FootLockWindow[] }
  | {
      readonly kind: 'gait';
      readonly weight: number;
      readonly windows: readonly FootLockWindow[];
      readonly targets: readonly FootTargetSample[];
    };

const buildTrackMap = (tracks: readonly JointTrack[]): Map<string, JointTrack> => {
  const map = new Map<string, JointTrack>();
  for (const t of tracks) {
    map.set(trackKey(t.jointId, t.property), t);
  }
  return map;
};

const addMirroredTouched = (
  tracks: ReadonlyMap<string, JointTrack>,
  joints: readonly RigJoint[],
  touched: Set<string>,
): void => {
  for (const joint of joints) {
    if (!joint.mirror) continue;
    const own = (['position', 'rotation', 'scale'] as const).some((p) =>
      tracks.has(trackKey(joint.id, p)),
    );
    if (own) continue;
    for (const p of ['position', 'rotation', 'scale'] as const) {
      if (tracks.has(trackKey(joint.mirror, p))) touched.add(trackKey(joint.id, p));
    }
  }
};

const collectTouched = (
  layer: LayerSpec,
  tracks: ReadonlyMap<string, JointTrack>,
  joints: readonly RigJoint[],
  posesByJoint: ReadonlyMap<string, PreparedJointPose>,
): ReadonlySet<string> => {
  const touched = new Set(tracks.keys());
  if (layer.mirrorMode) addMirroredTouched(tracks, joints, touched);
  for (const wave of layer.waves ?? []) {
    touched.add(trackKey(wave.jointId, wave.property));
    if (wave.spec.kind === 'flap') {
      touched.add(trackKey('pelvis', 'position'));
      touched.add(trackKey('root', 'position'));
    }
  }
  for (const [jointId, pose] of posesByJoint) {
    if (pose.position) touched.add(trackKey(jointId, 'position'));
    if (pose.rotation) touched.add(trackKey(jointId, 'rotation'));
    if (pose.scale) touched.add(trackKey(jointId, 'scale'));
  }
  return touched;
};

const addGaitTracks = (
  map: Map<string, JointTrack>,
  gait: NonNullable<PreparedStackLayer['gait']>,
): void => {
  for (const t of gait.tracks) {
    const key = trackKey(t.jointId, t.property);
    if (!map.has(key)) map.set(key, t);
  }
};

const includesJoint = (layer: PreparedLayer, id: string): boolean =>
  layer.maskSet === null || layer.maskSet.has(id);

const buildJointPlans = (
  joints: readonly RigJoint[],
  layers: readonly PreparedStackLayer[],
): readonly PreparedJointPlan[] =>
  joints.map((joint) => {
    const bindings: PreparedJointLayerBinding[] = [];
    for (const layer of layers) {
      if (layer.weight === 0 || !includesJoint(layer, joint.id)) continue;
      const touchesPos = layer.touched.has(trackKey(joint.id, 'position'));
      const touchesRot = layer.touched.has(trackKey(joint.id, 'rotation'));
      const touchesScale = layer.touched.has(trackKey(joint.id, 'scale'));
      if (!touchesPos && !touchesRot && !touchesScale) continue;
      bindings.push({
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

/** Pre-compile gait tracks, prepared channel samplers, waves, and per-joint layer plans once. */
export const prepareLayerEvaluator = (clip: ClipSpec): PreparedClipEvaluator => {
  const jointsById = new Map(clip.rig.joints.map((j) => [j.id, j]));
  const posesById = new Map((clip.poses ?? []).map((p) => [p.id, p]));
  const gaitCues: CueEvent[] = [];
  const loop = clip.loop === 'loop';

  const layers: PreparedStackLayer[] = clip.layers.map((layer) => {
    const map = buildTrackMap(layer.tracks ?? []);
    const gait = layer.gait ? compileGait(layer.gait, clip.duration, clip.fps) : null;
    if (gait) {
      addGaitTracks(map, gait);
      gaitCues.push(...gait.cues);
    }
    const posesByJoint = preparePoseChannels(layer.poseKeys ?? [], posesById, loop, clip.duration);
    return {
      spec: layer,
      weight: Math.max(0, Math.min(1, layer.weight ?? 1)),
      gait,
      tracksByKey: map,
      jointTracksById: prepareJointTrackSamplers(layer, map, clip.rig.joints, loop, clip.duration),
      posesByJoint,
      wavesByJoint: prepareLayerWaves(layer.waves),
      maskSet: layer.mask ? new Set(layer.mask) : null,
      touched: collectTouched(layer, map, clip.rig.joints, posesByJoint),
    };
  });

  return {
    clip,
    jointsById,
    posesById,
    layers,
    jointPlans: buildJointPlans(clip.rig.joints, layers),
    gaitCues,
  };
};

/** A limb constraint owns both chain rotations, so a mask must include both joints.
 * Explicit IK runs first; gait constraints then blend the current rotation toward their
 * own solve in declaration order. Constraints are absolute goals even on additive layers
 * (the synthesized joint tracks still use the declared blend mode).
 */
export const resolveLimbConstraints = (
  ctx: PreparedClipEvaluator,
  limb: IkLimbSpec,
): readonly LimbConstraint[] => {
  // Presence (including []) is the independent explicit IK opt-in; omission supplies
  // only limb geometry for gait constraints, never implicit ground correction.
  const constraints: LimbConstraint[] =
    limb.footLockWindows === undefined ? [] : [{ kind: 'explicit', windows: limb.footLockWindows }];
  for (const layer of ctx.layers) {
    if (!layer.gait || layer.weight === 0) continue;
    const targets = layer.gait.footTargets[limb.id];
    if (!targets || !limb.chain.every((id) => includesJoint(layer, id))) continue;
    constraints.push({
      kind: 'gait',
      weight: layer.weight,
      windows: layer.gait.footContacts[limb.id]!,
      targets,
    });
  }
  return constraints;
};

const sampleBindingRaw = (
  binding: PreparedJointLayerBinding,
  time: number,
  dur: number,
): { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 } => {
  const acc = samplePreparedTracks(binding.tracks, time);
  const pose = binding.pose;
  if (pose) {
    if (pose.position) acc.position = add3(acc.position, pose.position(time));
    if (pose.scale) acc.scale = mul3(acc.scale, pose.scale(time));
    if (pose.rotation) acc.rotation = mulQuat(acc.rotation, pose.rotation(time));
  }
  return applyPreparedWaves(binding.waves, time, dur, acc);
};

const lerpVec3 = (a: Vec3, b: Vec3, w: number): Vec3 => [
  a[0] + (b[0] - a[0]) * w,
  a[1] + (b[1] - a[1]) * w,
  a[2] + (b[2] - a[2]) * w,
];

interface JointAcc {
  basePos: Vec3;
  baseRot: Quat;
  baseScale: Vec3;
  addPos: Vec3;
  addRot: Quat;
  addScale: Vec3;
}

const accumulateJointBinding = (
  binding: PreparedJointLayerBinding,
  time: number,
  dur: number,
  acc: JointAcc,
): void => {
  const w = binding.weight;
  const s = sampleBindingRaw(binding, time, dur);
  if (binding.additive) {
    acc.addPos = add3(acc.addPos, [s.position[0] * w, s.position[1] * w, s.position[2] * w]);
    acc.addRot = mulQuat(acc.addRot, scaleQuatPower(s.rotation, w));
    acc.addScale = mul3(acc.addScale, [
      1 + (s.scale[0] - 1) * w,
      1 + (s.scale[1] - 1) * w,
      1 + (s.scale[2] - 1) * w,
    ]);
    return;
  }
  // Replacing layers only own the channels they animate; untracked joints keep the stack.
  if (binding.touchesPos) acc.basePos = lerpVec3(acc.basePos, s.position, w);
  if (binding.touchesRot) acc.baseRot = slerpQuat(acc.baseRot, s.rotation, w);
  if (binding.touchesScale) acc.baseScale = lerpVec3(acc.baseScale, s.scale, w);
};

/** Evaluate the full layer stack (`base`, masked `override`, `additive`) for all joints at `time`. */
export const evaluateLayerStack = (
  ctx: PreparedClipEvaluator,
  time: number,
): Readonly<Record<string, EvaluatedJointTransform>> => {
  const result: Record<string, EvaluatedJointTransform> = {};
  const dur = ctx.clip.duration;
  for (const plan of ctx.jointPlans) {
    if (plan.bindings.length === 0) {
      result[plan.joint.id] = plan.rest;
      continue;
    }
    const acc: JointAcc = {
      basePos: [0, 0, 0],
      baseRot: IDENTITY_QUAT,
      baseScale: [1, 1, 1],
      addPos: [0, 0, 0],
      addRot: IDENTITY_QUAT,
      addScale: [1, 1, 1],
    };
    for (const binding of plan.bindings) accumulateJointBinding(binding, time, dur, acc);
    result[plan.joint.id] = {
      position: add3(plan.joint.restPosition, add3(acc.basePos, acc.addPos)),
      rotation: composeJointQuat(plan.joint.restRotation, acc.baseRot, undefined, 0, acc.addRot),
      scale: mul3(plan.joint.restScale, mul3(acc.baseScale, acc.addScale)),
    };
  }
  return result;
};
