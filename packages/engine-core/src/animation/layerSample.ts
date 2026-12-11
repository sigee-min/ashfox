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
import { evaluateCurve, sampleVec3Keys } from './curves';
import { keySample, trackClock, type TrackSample } from './timing';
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

/** The evaluator and schedule resolve the same source tracks and playback phase. */
export const resolveTrackSource = (
  layer: Pick<PreparedLayer, 'spec' | 'tracksByKey'>,
  joint: RigJoint,
): { readonly sourceId: string; readonly mirrored: boolean; readonly antiphase: boolean } => {
  const hasOwn = (['position', 'rotation', 'scale'] as const).some((prop) =>
    layer.tracksByKey.has(trackKey(joint.id, prop)),
  );
  const mirrored = !hasOwn && Boolean(joint.mirror) && Boolean(layer.spec.mirrorMode);
  return {
    sourceId: mirrored ? joint.mirror! : joint.id,
    mirrored,
    antiphase: mirrored && layer.spec.mirrorMode === 'antiphase',
  };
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

const sampleContinuousEulerQuat = (
  sorted: readonly JointTrack['keys'][number][],
  sample: TrackSample,
): Quat => {
  if (sorted.length === 0) return IDENTITY_QUAT;
  const { index, progress } = keySample(sorted, sample);
  const a = sorted[index]!;
  if (progress === 0 || a.curve?.kind === 'step') return quatFromEulerXyzDeg(a.value);
  const b = sorted[index + 1]!;
  const eased = evaluateCurve(a.curve, progress);
  return quatFromEulerXyzDeg([
    a.value[0] + (b.value[0] - a.value[0]) * eased,
    a.value[1] + (b.value[1] - a.value[1]) * eased,
    a.value[2] + (b.value[2] - a.value[2]) * eased,
  ]);
};

const prepareRotationTrack = (track: JointTrack, loop: boolean, duration: number): QuatSampler => {
  const sorted = [...track.keys].sort((a, b) => a.time - b.time);
  if (hasLargeEulerStep(sorted)) {
    const directClock = trackClock(duration, loop);
    const mirroredClock = trackClock(duration, loop, true);
    return (time, antiphase) =>
      sampleContinuousEulerQuat(sorted, (antiphase ? mirroredClock : directClock).sample(time));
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
  const { sourceId: srcId, mirrored, antiphase } = resolveTrackSource(layer, joint);
  const options = { loop, duration: dur, antiphase };

  const srcPos = layer.tracksByKey.get(trackKey(srcId, 'position'));
  const srcRot = layer.rotationsByKey.get(trackKey(srcId, 'rotation'));
  const srcScale = layer.tracksByKey.get(trackKey(srcId, 'scale'));
  const rawPos: Vec3 = srcPos ? sampleVec3Keys(srcPos.keys, time, [0, 0, 0], options) : [0, 0, 0];
  const rawRot = srcRot ? srcRot(time, antiphase) : IDENTITY_QUAT;
  const scl: Vec3 = srcScale ? sampleVec3Keys(srcScale.keys, time, [1, 1, 1], options) : [1, 1, 1];

  return {
    position: mirrored ? [-rawPos[0], rawPos[1], rawPos[2]] : rawPos,
    rotation: mirrored ? mirrorQuatAcrossX(rawRot) : rawRot,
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
