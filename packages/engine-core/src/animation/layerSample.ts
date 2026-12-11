import { add3, mul3 } from '../math/vec3';
import type {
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
import { evaluateCurve, sampleVec3Keys, wrapLoopTime } from './curves';
import {
  IDENTITY_QUAT,
  mirrorQuatAcrossX,
  mulQuat,
  quatFromEulerXyzDeg,
  prepareQuatCurve,
  type QuatKey,
  type QuatSampler,
} from './quat';
import { evaluateWave } from './wave';

/** Pre-indexed layer tracks, joint mask, and touched-channel set for stack evaluation. */
export interface PreparedLayer {
  readonly spec: LayerSpec;
  readonly tracksByKey: ReadonlyMap<string, JointTrack>;
  readonly rotationsByKey: ReadonlyMap<string, QuatSampler>;
  readonly poseRotationsByJoint: ReadonlyMap<string, QuatSampler>;
  readonly maskSet: ReadonlySet<string> | null;
  /** `joint:property` pairs this layer animates; replacing blends touch nothing else. */
  readonly touched: ReadonlySet<string>;
}

/** Canonical map key for a `(jointId, property)` channel pair. */
export const trackKey = (jointId: string, prop: JointTrack['property']): string =>
  `${jointId}:${prop}`;

/** Samples blended position and scale across pose keyframes for one joint. */
export const sampleJointPose = (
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
  const scaleKeys = sorted
    .map((pk) => {
      const val = posesById.get(pk.poseId)?.joints[jointId]?.scale;
      return val ? { time: pk.time, value: val, curve: pk.curve } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  if (posKeys.length === 0 && scaleKeys.length === 0) return null;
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

/** Index authored pose rotations once, independently of position and scale. */
export const preparePoseRotations = (
  poseKeys: readonly PoseKeyframe[],
  posesById: ReadonlyMap<string, MotionPose>,
  loop: boolean,
  duration: number,
): ReadonlyMap<string, QuatSampler> => {
  const grouped = new Map<string, QuatKey[]>();
  for (const pk of poseKeys) {
    for (const [jointId, pose] of Object.entries(posesById.get(pk.poseId)?.joints ?? {})) {
      if (!pose.rotationDeg) continue;
      const keys = grouped.get(jointId) ?? [];
      keys.push({
        time: pk.time,
        quat: quatFromEulerXyzDeg(pose.rotationDeg),
        curve: pk.curve,
      });
      grouped.set(jointId, keys);
    }
  }
  return new Map([...grouped].map(([id, keys]) => [id, prepareQuatCurve(keys, loop, duration)]));
};

const sampleWaveVec = (
  waves: readonly WaveTrackBinding[] | undefined,
  jointId: string,
  prop: JointTrack['property'],
  time: number,
  duration: number,
): {
  readonly vec: Vec3;
  readonly hasWave: boolean;
  readonly comLift: number;
} => {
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

/**
 * Source-track time a mirrored layer channel reads at clip `time`. The bake transition
 * schedule resolves mirrored discontinuities through this same mapping.
 */
export const mirrorTime = (
  layer: LayerSpec,
  time: number,
  duration: number,
  loop: boolean,
): number => {
  if (layer.mirrorMode !== 'antiphase') return time;
  const shifted = time + 0.5 * duration;
  if (loop && duration > 1e-6) return shifted % duration;
  return Math.min(duration, shifted);
};

/**
 * The one rule deciding how authored rotation keys interpolate: a track with
 * any per-axis step of 120 degrees or more follows its declared Euler winding
 * (continuous Euler), otherwise keys blend by quaternion SLERP/Hermite.  The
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
  return wrapLoopTime(time, total, 1e-8);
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
    if (sorted[i + 1]!.time > t) {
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

const prepareRotationTrack = (track: JointTrack, loop: boolean, duration: number): QuatSampler => {
  const sorted = [...track.keys].sort((a, b) => a.time - b.time);
  if (hasLargeEulerStep(sorted)) {
    return (time) => sampleContinuousEulerQuat(sorted, time, loop, duration);
  }
  return prepareQuatCurve(
    sorted.map((k) => ({
      time: k.time,
      quat: quatFromEulerXyzDeg(k.value),
      curve: k.curve,
    })),
    loop,
    duration,
  );
};

export const prepareTrackRotations = (
  tracks: ReadonlyMap<string, JointTrack>,
  loop: boolean,
  duration: number,
): ReadonlyMap<string, QuatSampler> => {
  const rotations = new Map<string, QuatSampler>();
  for (const [key, track] of tracks) {
    if (track.property === 'rotation')
      rotations.set(key, prepareRotationTrack(track, loop, duration));
  }
  return rotations;
};

/** Samples position, rotation, and scale tracks for one joint, applying mirror mode when needed. */
export const sampleLayerTracks = (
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
  const srcRot = layer.rotationsByKey.get(trackKey(srcId, 'rotation'));
  const srcScale = layer.tracksByKey.get(trackKey(srcId, 'scale'));
  const rawPos: Vec3 = srcPos
    ? sampleVec3Keys(srcPos.keys, evalTime, [0, 0, 0], { loop, duration: dur })
    : [0, 0, 0];
  const rawRot = srcRot ? srcRot(evalTime) : IDENTITY_QUAT;
  const scl: Vec3 = srcScale
    ? sampleVec3Keys(srcScale.keys, evalTime, [1, 1, 1], {
        loop,
        duration: dur,
      })
    : [1, 1, 1];

  return {
    position: useMirror ? [-rawPos[0], rawPos[1], rawPos[2]] : rawPos,
    rotation: useMirror ? mirrorQuatAcrossX(rawRot) : rawRot,
    scale: scl,
  };
};

/** Applies procedural wave bindings onto a joint's accumulated position, rotation, and scale. */
export const applyLayerWaves = (
  waves: readonly WaveTrackBinding[] | undefined,
  jointId: string,
  time: number,
  dur: number,
  acc: { position: Vec3; rotation: Quat; scale: Vec3 },
): {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
} => {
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
