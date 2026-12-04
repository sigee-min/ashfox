import { add3, mul3 } from '../math/vec3';
import type {
  ClipSpec,
  CueEvent,
  FootLockWindow,
  JointPose,
  JointTrack,
  LayerSpec,
  MotionPose,
  PoseKeyframe,
  Quat,
  RigJoint,
  WaveTrackBinding,
} from './contract';
import type { Vec3 } from '../model/identity';
import { evaluateCurve, sampleVec3Keys } from './curves';
import { compileGait, type FootTargetSample } from './gait';
import {
  IDENTITY_QUAT,
  composeJointQuat,
  mirrorQuatAcrossX,
  mulQuat,
  quatFromEulerXyzDeg,
  scaleQuatPower,
  sampleQuatKeys,
  slerpQuat,
} from './quat';
import { evaluateWave } from './wave';

export interface EvaluatedJointTransform {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
}

interface PreparedLayer {
  readonly spec: LayerSpec;
  readonly tracksByKey: ReadonlyMap<string, JointTrack>;
  readonly maskSet: ReadonlySet<string> | null;
  /** `joint:property` pairs this layer animates; replacing blends touch nothing else. */
  readonly touched: ReadonlySet<string>;
}

interface PreparedClipEvaluator {
  readonly clip: ClipSpec;
  readonly jointsById: ReadonlyMap<string, RigJoint>;
  readonly posesById: ReadonlyMap<string, MotionPose>;
  readonly layers: readonly PreparedLayer[];
  readonly gaitContacts: Readonly<Record<string, readonly FootLockWindow[]>>;
  readonly gaitFootTargets: Readonly<Record<string, readonly FootTargetSample[]>>;
  readonly gaitCues: readonly CueEvent[];
}

const trackKey = (jointId: string, prop: JointTrack['property']): string => `${jointId}:${prop}`;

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

/** Pre-compile gait tracks, pose lookup, and layer track indexes once for fast 120Hz sampling. */
export const prepareLayerEvaluator = (clip: ClipSpec): PreparedClipEvaluator => {
  const jointsById = new Map(clip.rig.joints.map((j) => [j.id, j]));
  const posesById = new Map((clip.poses ?? []).map((p) => [p.id, p]));
  let gaitContacts: Readonly<Record<string, readonly FootLockWindow[]>> = {};
  let gaitFootTargets: Readonly<Record<string, readonly FootTargetSample[]>> = {};
  const gaitCues: CueEvent[] = [];

  const layers: PreparedLayer[] = clip.layers.map((layer) => {
    const map = buildTrackMap(layer.tracks ?? []);
    if (layer.gait) {
      const gait = compileGait(layer.gait, clip.duration, clip.fps);
      for (const t of gait.tracks) {
        const key = trackKey(t.jointId, t.property);
        if (!map.has(key)) map.set(key, t);
      }
      gaitContacts = { ...gaitContacts, ...gait.footContacts };
      gaitFootTargets = { ...gaitFootTargets, ...gait.footTargets };
      gaitCues.push(...gait.cues);
    }
    return {
      spec: layer,
      tracksByKey: map,
      maskSet: layer.mask ? new Set(layer.mask) : null,
      touched: collectTouched(layer, map, clip.rig.joints, posesById),
    };
  });

  return {
    clip,
    jointsById,
    posesById,
    layers,
    gaitContacts,
    gaitFootTargets,
    gaitCues,
  };
};

const sampleJointPose = (
  poseKeys: readonly PoseKeyframe[],
  posesById: ReadonlyMap<string, MotionPose>,
  jointId: string,
  time: number,
  loop: boolean,
  duration: number,
): JointPose | null => {
  if (poseKeys.length === 0) return null;
  const sorted = [...poseKeys].sort((a, b) => a.time - b.time);
  const posKeys = sorted
    .map((pk) => {
      const val = posesById.get(pk.poseId)?.joints[jointId]?.position;
      return val ? { time: pk.time, value: val, curve: pk.curve } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const rotKeys = sorted
    .map((pk) => {
      const val = posesById.get(pk.poseId)?.joints[jointId]?.rotationDeg;
      return val ? { time: pk.time, quat: quatFromEulerXyzDeg(val), curve: pk.curve } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const scaleKeys = sorted
    .map((pk) => {
      const val = posesById.get(pk.poseId)?.joints[jointId]?.scale;
      return val ? { time: pk.time, value: val, curve: pk.curve } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  if (posKeys.length === 0 && rotKeys.length === 0 && scaleKeys.length === 0) return null;
  return {
    position:
      posKeys.length > 0 ? sampleVec3Keys(posKeys, time, [0, 0, 0], { loop, duration }) : undefined,
    rotationDeg: undefined,
    scale:
      scaleKeys.length > 0
        ? sampleVec3Keys(scaleKeys, time, [1, 1, 1], { loop, duration })
        : undefined,
  };
};

const samplePoseRotation = (
  poseKeys: readonly PoseKeyframe[],
  posesById: ReadonlyMap<string, MotionPose>,
  jointId: string,
  time: number,
  loop: boolean,
  duration: number,
): Quat | null => {
  if (poseKeys.length === 0) return null;
  const sorted = [...poseKeys].sort((a, b) => a.time - b.time);
  const rotKeys = sorted
    .map((pk) => {
      const val = posesById.get(pk.poseId)?.joints[jointId]?.rotationDeg;
      return val ? { time: pk.time, quat: quatFromEulerXyzDeg(val), curve: pk.curve } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  if (rotKeys.length === 0) return null;
  return sampleQuatKeys(rotKeys, time, evaluateCurve, loop, duration);
};

const sampleWaveVec = (
  waves: readonly WaveTrackBinding[] | undefined,
  jointId: string,
  prop: JointTrack['property'],
  time: number,
  duration: number,
): { readonly vec: Vec3; readonly hasWave: boolean; readonly comLift: number } => {
  if (!waves) return { vec: [0, 0, 0], hasWave: false, comLift: 0 };
  let x = 0;
  let y = 0;
  let z = 0;
  let hasWave = false;
  let comLift = 0;
  for (const w of waves) {
    const sample = evaluateWave(w.spec, time, duration);
    if (
      (jointId === 'pelvis' || jointId === 'root') &&
      prop === 'position' &&
      w.spec.kind === 'flap'
    ) {
      comLift += sample.comLift;
    }
    if (w.jointId !== jointId || w.property !== prop) continue;
    hasWave = true;
    const val = sample.value * (w.scale ?? 1);
    if (w.axis === 'x') x += val;
    else if (w.axis === 'y') y += val;
    else z += val;
  }
  return { vec: [x, y, z], hasWave, comLift };
};

const mirrorTime = (layer: LayerSpec, time: number, duration: number, loop: boolean): number => {
  if (layer.mirrorMode !== 'antiphase') return time;
  const shifted = time + 0.5 * duration;
  if (loop && duration > 1e-6) return shifted % duration;
  return Math.min(duration, shifted);
};

/**
 * The one rule deciding how authored rotation keys interpolate: a track with
 * any per-axis step of 120 degrees or more follows its declared Euler winding
 * (continuous Euler), otherwise keys blend by quaternion SLERP/Squad.  The
 * compiler routes such tracks through the bake so every target reads the same
 * sampled path.
 */
export const hasLargeEulerStep = (
  keys: readonly Pick<JointTrack['keys'][number], 'value'>[],
): boolean => {
  for (let i = 0; i < keys.length - 1; i += 1) {
    const [a, b] = [keys[i]!.value, keys[i + 1]!.value];
    if ([0, 1, 2].some((k) => Math.abs(b[k]! - a[k]!) >= 120)) return true;
  }
  return false;
};

const wrapEulerTime = (
  keys: readonly JointTrack['keys'][number][],
  time: number,
  loop: boolean,
  duration: number,
): number => {
  const total = duration > 1e-8 ? duration : keys[keys.length - 1]!.time;
  if (!loop || total <= 1e-8) return time;
  if (Math.abs(time - total) <= 1e-8 && time > 0) return total;
  return ((time % total) + total) % total;
};

const sampleContinuousEulerQuat = (
  sorted: readonly JointTrack['keys'][number][],
  time: number,
  loop: boolean,
  duration: number,
): Quat => {
  if (sorted.length === 0) return IDENTITY_QUAT;
  if (sorted.length === 1) return quatFromEulerXyzDeg(sorted[0]!.value);
  const t = wrapEulerTime(sorted, time, loop, duration);
  if (t <= sorted[0]!.time + 1e-8) return quatFromEulerXyzDeg(sorted[0]!.value);
  const last = sorted[sorted.length - 1]!;
  if (t >= last.time - 1e-8) return quatFromEulerXyzDeg(last.value);
  let idx = sorted.length - 2;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    if (sorted[i + 1]!.time >= t) {
      idx = i;
      break;
    }
  }
  const a = sorted[idx]!;
  const b = sorted[idx + 1]!;
  const dt = b.time - a.time;
  if (dt <= 1e-8 || a.curve?.kind === 'step') return quatFromEulerXyzDeg(a.value);
  const u = (t - a.time) / dt;
  const eased = evaluateCurve(a.curve, u);
  return quatFromEulerXyzDeg([
    a.value[0] + (b.value[0] - a.value[0]) * eased,
    a.value[1] + (b.value[1] - a.value[1]) * eased,
    a.value[2] + (b.value[2] - a.value[2]) * eased,
  ]);
};

const sampleRotationTrack = (
  srcRot: JointTrack | undefined,
  evalTime: number,
  loop: boolean,
  dur: number,
): Quat => {
  if (!srcRot) return IDENTITY_QUAT;
  const sorted = [...srcRot.keys].sort((a, b) => a.time - b.time);
  if (hasLargeEulerStep(sorted)) {
    return sampleContinuousEulerQuat(sorted, evalTime, loop, dur);
  }
  return sampleQuatKeys(
    sorted.map((k) => ({
      time: k.time,
      quat: quatFromEulerXyzDeg(k.value),
      curve: k.curve,
    })),
    evalTime,
    evaluateCurve,
    loop,
    dur,
  );
};

const sampleLayerTracks = (
  layer: PreparedLayer,
  joint: RigJoint,
  time: number,
  dur: number,
  loop: boolean,
): { position: Vec3; rotation: Quat; scale: Vec3 } => {
  const hasOwn =
    layer.tracksByKey.has(trackKey(joint.id, 'position')) ||
    layer.tracksByKey.has(trackKey(joint.id, 'rotation')) ||
    layer.tracksByKey.has(trackKey(joint.id, 'scale'));
  const useMirror = !hasOwn && Boolean(joint.mirror) && Boolean(layer.spec.mirrorMode);
  const srcId = useMirror ? joint.mirror! : joint.id;
  const evalTime = useMirror ? mirrorTime(layer.spec, time, dur, loop) : time;

  const srcPos = layer.tracksByKey.get(trackKey(srcId, 'position'));
  const srcRot = layer.tracksByKey.get(trackKey(srcId, 'rotation'));
  const srcScale = layer.tracksByKey.get(trackKey(srcId, 'scale'));
  const rawPos: Vec3 = srcPos
    ? sampleVec3Keys(srcPos.keys, evalTime, [0, 0, 0], { loop, duration: dur })
    : [0, 0, 0];
  const rawRot = sampleRotationTrack(srcRot, evalTime, loop, dur);
  const scl: Vec3 = srcScale
    ? sampleVec3Keys(srcScale.keys, evalTime, [1, 1, 1], { loop, duration: dur })
    : [1, 1, 1];

  return {
    position: useMirror ? [-rawPos[0], rawPos[1], rawPos[2]] : rawPos,
    rotation: useMirror ? mirrorQuatAcrossX(rawRot) : rawRot,
    scale: scl,
  };
};

const applyLayerWaves = (
  waves: readonly WaveTrackBinding[] | undefined,
  jointId: string,
  time: number,
  dur: number,
  acc: { position: Vec3; rotation: Quat; scale: Vec3 },
): { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 } => {
  const posWave = sampleWaveVec(waves, jointId, 'position', time, dur);
  const rotWave = sampleWaveVec(waves, jointId, 'rotation', time, dur);
  const sclWave = sampleWaveVec(waves, jointId, 'scale', time, dur);
  const position = add3(acc.position, [
    posWave.vec[0],
    posWave.vec[1] + posWave.comLift,
    posWave.vec[2],
  ]);
  const rotation = rotWave.hasWave
    ? mulQuat(acc.rotation, quatFromEulerXyzDeg(rotWave.vec))
    : acc.rotation;
  const scale = sclWave.hasWave
    ? mul3(acc.scale, [1 + sclWave.vec[0], 1 + sclWave.vec[1], 1 + sclWave.vec[2]])
    : acc.scale;
  return { position, rotation, scale };
};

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
    const poseRot = samplePoseRotation(
      layer.spec.poseKeys,
      ctx.posesById,
      joint.id,
      time,
      loop,
      dur,
    );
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
  layer: PreparedLayer,
  joint: RigJoint,
  time: number,
  acc: JointAcc,
): void => {
  if (layer.maskSet && !layer.maskSet.has(joint.id)) return;
  const w = Math.max(0, Math.min(1, layer.spec.weight ?? 1));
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
