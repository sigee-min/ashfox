import { add3, mul3 } from '../math/vec3';
import type {
  ClipSpec,
  CueEvent,
  FootLockWindow,
  IkLimbSpec,
  JointTrack,
  LayerSpec,
  MotionPose,
  PoseKeyframe,
  Quat,
  RigJoint,
} from './contract';
import type { Vec3 } from '../model/identity';
import { compileGait, type FootTargetSample } from './gait';
import {
  applyLayerWaves,
  sampleJointPose,
  sampleLayerTracks,
  preparePoseRotations,
  prepareTrackRotations,
  trackKey,
  type PreparedLayer,
} from './layerSample';
import { IDENTITY_QUAT, composeJointQuat, mulQuat, scaleQuatPower, slerpQuat } from './quat';

export interface EvaluatedJointTransform {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
}

interface PreparedClipEvaluator {
  readonly clip: ClipSpec;
  readonly jointsById: ReadonlyMap<string, RigJoint>;
  readonly posesById: ReadonlyMap<string, MotionPose>;
  readonly layers: readonly PreparedStackLayer[];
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

const POSE_PROPS = [
  ['position', 'position'],
  ['rotationDeg', 'rotation'],
  ['scale', 'scale'],
] as const;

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

const addPoseTouched = (
  poseKeys: readonly PoseKeyframe[],
  posesById: ReadonlyMap<string, MotionPose>,
  touched: Set<string>,
): void => {
  for (const key of poseKeys) {
    const joints = posesById.get(key.poseId)?.joints ?? {};
    for (const [jointId, entry] of Object.entries(joints)) {
      for (const [field, prop] of POSE_PROPS) {
        if (entry[field]) touched.add(trackKey(jointId, prop));
      }
    }
  }
};

const collectTouched = (
  layer: LayerSpec,
  tracks: ReadonlyMap<string, JointTrack>,
  joints: readonly RigJoint[],
  posesById: ReadonlyMap<string, MotionPose>,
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
  addPoseTouched(layer.poseKeys ?? [], posesById, touched);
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

/** Pre-compile gait tracks, pose lookup, and layer track indexes once for fast 120Hz sampling. */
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
    return {
      spec: layer,
      weight: Math.max(0, Math.min(1, layer.weight ?? 1)),
      gait,
      tracksByKey: map,
      rotationsByKey: prepareTrackRotations(map, loop, clip.duration),
      poseRotationsByJoint: preparePoseRotations(
        layer.poseKeys ?? [],
        posesById,
        loop,
        clip.duration,
      ),
      maskSet: layer.mask ? new Set(layer.mask) : null,
      touched: collectTouched(layer, map, clip.rig.joints, posesById),
    };
  });

  return {
    clip,
    jointsById,
    posesById,
    layers,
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

const includesJoint = (layer: PreparedLayer, id: string): boolean =>
  layer.maskSet === null || layer.maskSet.has(id);

const sampleLayerJointRaw = (
  ctx: PreparedClipEvaluator,
  layer: PreparedLayer,
  joint: RigJoint,
  time: number,
): { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 } => {
  const loop = ctx.clip.loop === 'loop';
  const dur = ctx.clip.duration;
  const acc = sampleLayerTracks(layer, joint, time, dur, loop);

  if (layer.spec.poseKeys) {
    const poseVec = sampleJointPose(layer.spec.poseKeys, ctx.posesById, joint.id, time, loop, dur);
    const poseRot = layer.poseRotationsByJoint.get(joint.id)?.(time);
    if (poseVec?.position) acc.position = add3(acc.position, poseVec.position);
    if (poseVec?.scale) acc.scale = mul3(acc.scale, poseVec.scale);
    if (poseRot) acc.rotation = mulQuat(acc.rotation, poseRot);
  }
  return applyLayerWaves(layer.spec.waves, joint.id, time, dur, acc);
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

const accumulateJointLayer = (
  ctx: PreparedClipEvaluator,
  layer: PreparedStackLayer,
  joint: RigJoint,
  time: number,
  acc: JointAcc,
): void => {
  if (layer.weight === 0 || !includesJoint(layer, joint.id)) return;
  const w = layer.weight;
  const s = sampleLayerJointRaw(ctx, layer, joint, time);
  if (layer.spec.mode === 'additive') {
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
  if (layer.touched.has(trackKey(joint.id, 'position')))
    acc.basePos = lerpVec3(acc.basePos, s.position, w);
  if (layer.touched.has(trackKey(joint.id, 'rotation')))
    acc.baseRot = slerpQuat(acc.baseRot, s.rotation, w);
  if (layer.touched.has(trackKey(joint.id, 'scale')))
    acc.baseScale = lerpVec3(acc.baseScale, s.scale, w);
};

/** Evaluate the full layer stack (`base`, masked `override`, `additive`) for all joints at `time`. */
export const evaluateLayerStack = (
  ctx: PreparedClipEvaluator,
  time: number,
): Readonly<Record<string, EvaluatedJointTransform>> => {
  const result: Record<string, EvaluatedJointTransform> = {};
  for (const joint of ctx.clip.rig.joints) {
    const acc: JointAcc = {
      basePos: [0, 0, 0],
      baseRot: IDENTITY_QUAT,
      baseScale: [1, 1, 1],
      addPos: [0, 0, 0],
      addRot: IDENTITY_QUAT,
      addScale: [1, 1, 1],
    };
    for (const layer of ctx.layers) accumulateJointLayer(ctx, layer, joint, time, acc);
    result[joint.id] = {
      position: add3(joint.restPosition, add3(acc.basePos, acc.addPos)),
      rotation: composeJointQuat(joint.restRotation, acc.baseRot, undefined, 0, acc.addRot),
      scale: mul3(joint.restScale, mul3(acc.baseScale, acc.addScale)),
    };
  }
  return result;
};
