import { TRANSFORM_CHANNELS } from '../model/motion';
import { add3, mul3 } from '../math/vec3';
import type {
  CurveSpec,
  JointTrack,
  LayerSpec,
  MotionPose,
  PoseKeyframe,
  Quat,
  RigJoint,
  TransformKeyframe,
  WaveSpec,
  WaveTrackBinding,
} from './contract';
import type { Vec3 } from '../model/identity';
import { evaluateCurve, prepareVec3Curve, type Vec3Sampler } from './curves';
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

const ZERO_VEC3: Vec3 = [0, 0, 0];
const ONE_VEC3: Vec3 = [1, 1, 1];

export interface PreparedJointTracks {
  readonly position?: Vec3Sampler;
  readonly rotation?: QuatSampler;
  readonly scale?: Vec3Sampler;
  readonly mirrored: boolean;
  readonly antiphase: boolean;
}

export interface PreparedJointPose {
  readonly position?: Vec3Sampler;
  readonly rotation?: QuatSampler;
  readonly scale?: Vec3Sampler;
}

interface PreparedWaveEntry {
  readonly spec: WaveSpec;
  readonly axis: WaveTrackBinding['axis'];
  readonly scale: number;
  readonly applyValue: boolean;
  readonly applyComLift: boolean;
}

export interface PreparedJointWaves {
  readonly position?: readonly PreparedWaveEntry[];
  readonly rotation?: readonly PreparedWaveEntry[];
  readonly scale?: readonly PreparedWaveEntry[];
}

/** Pre-indexed layer tracks, prepared samplers, waves, joint mask, and touched channels. */
export interface PreparedLayer {
  readonly spec: LayerSpec;
  readonly tracksByKey: ReadonlyMap<string, JointTrack>;
  readonly jointTracksById: ReadonlyMap<string, PreparedJointTracks>;
  readonly posesByJoint: ReadonlyMap<string, PreparedJointPose>;
  readonly wavesByJoint: ReadonlyMap<string, PreparedJointWaves>;
  readonly maskSet: ReadonlySet<string> | null;
  /** `joint:property` pairs this layer animates; replacing blends touch nothing else. */
  readonly touched: ReadonlySet<string>;
}

/** Canonical map key for a `(jointId, property)` channel pair. */
export const trackKey = (jointId: string, prop: JointTrack['property']): string =>
  `${jointId}:${prop}`;

const appendGrouped = <T>(map: Map<string, T[]>, id: string, item: T): void => {
  const list = map.get(id);
  if (list) list.push(item);
  else map.set(id, [item]);
};

interface PoseChannelBuckets {
  readonly pos: Map<string, TransformKeyframe[]>;
  readonly rot: Map<string, QuatKey[]>;
  readonly scale: Map<string, TransformKeyframe[]>;
  readonly joints: Set<string>;
}

const collectPoseKeyframe = (
  pk: PoseKeyframe,
  posesById: ReadonlyMap<string, MotionPose>,
  buckets: PoseChannelBuckets,
): void => {
  const joints = posesById.get(pk.poseId)?.joints;
  if (!joints) return;
  for (const [jointId, entry] of Object.entries(joints)) {
    const pos = entry.position;
    const rot = entry.rotationDeg;
    const scl = entry.scale;
    if (pos) {
      appendGrouped(buckets.pos, jointId, { time: pk.time, value: pos, curve: pk.curve });
      buckets.joints.add(jointId);
    }
    if (rot) {
      appendGrouped(buckets.rot, jointId, {
        time: pk.time,
        quat: quatFromEulerXyzDeg(rot),
        curve: pk.curve,
      });
      buckets.joints.add(jointId);
    }
    if (scl) {
      appendGrouped(buckets.scale, jointId, { time: pk.time, value: scl, curve: pk.curve });
      buckets.joints.add(jointId);
    }
  }
};

/** Prepare authored pose position, rotation, and scale samplers once per layer. */
export const preparePoseChannels = (
  poseKeys: readonly PoseKeyframe[],
  posesById: ReadonlyMap<string, MotionPose>,
  loop: boolean,
  duration: number,
): ReadonlyMap<string, PreparedJointPose> => {
  if (poseKeys.length === 0) return new Map();
  const buckets: PoseChannelBuckets = {
    pos: new Map(),
    rot: new Map(),
    scale: new Map(),
    joints: new Set(),
  };
  for (const pk of [...poseKeys].sort((a, b) => a.time - b.time)) {
    collectPoseKeyframe(pk, posesById, buckets);
  }
  const prepared = new Map<string, PreparedJointPose>();
  for (const jointId of buckets.joints) {
    const pos = buckets.pos.get(jointId);
    const rot = buckets.rot.get(jointId);
    const scl = buckets.scale.get(jointId);
    prepared.set(jointId, {
      ...(pos ? { position: prepareVec3Curve(pos, ZERO_VEC3, loop, duration) } : {}),
      ...(rot ? { rotation: prepareQuatCurve(rot, loop, duration) } : {}),
      ...(scl ? { scale: prepareVec3Curve(scl, ONE_VEC3, loop, duration) } : {}),
    });
  }
  return prepared;
};

interface MutableJointWaves {
  position?: PreparedWaveEntry[];
  rotation?: PreparedWaveEntry[];
  scale?: PreparedWaveEntry[];
}

const pushWaveEntry = (
  byJoint: Map<string, MutableJointWaves>,
  jointId: string,
  prop: JointTrack['property'],
  entry: PreparedWaveEntry,
): void => {
  let bucket = byJoint.get(jointId);
  if (!bucket) {
    bucket = {};
    byJoint.set(jointId, bucket);
  }
  const list = bucket[prop];
  if (list) list.push(entry);
  else bucket[prop] = [entry];
};

/** Pre-index wave bindings by target `(jointId, property)` so unrelated waves are never evaluated. */
export const prepareLayerWaves = (
  waves: readonly WaveTrackBinding[] | undefined,
): ReadonlyMap<string, PreparedJointWaves> => {
  if (!waves || waves.length === 0) return new Map();
  const byJoint = new Map<string, MutableJointWaves>();
  for (const w of waves) {
    const scale = w.scale ?? 1;
    if (w.spec.kind !== 'flap') {
      pushWaveEntry(byJoint, w.jointId, w.property, {
        spec: w.spec,
        axis: w.axis,
        scale,
        applyValue: true,
        applyComLift: false,
      });
      continue;
    }
    for (const liftJoint of ['pelvis', 'root'] as const) {
      pushWaveEntry(byJoint, liftJoint, 'position', {
        spec: w.spec,
        axis: w.axis,
        scale,
        applyValue: w.jointId === liftJoint && w.property === 'position',
        applyComLift: true,
      });
    }
    const targetsLiftJoint =
      (w.jointId === 'pelvis' || w.jointId === 'root') && w.property === 'position';
    if (!targetsLiftJoint) {
      pushWaveEntry(byJoint, w.jointId, w.property, {
        spec: w.spec,
        axis: w.axis,
        scale,
        applyValue: true,
        applyComLift: false,
      });
    }
  }
  return byJoint;
};

/** The evaluator and schedule resolve the same source tracks and playback phase. */
export const resolveTrackSource = (
  layer: Pick<PreparedLayer, 'spec' | 'tracksByKey'>,
  joint: RigJoint,
): { readonly sourceId: string; readonly mirrored: boolean; readonly antiphase: boolean } => {
  const hasOwn = TRANSFORM_CHANNELS.some((prop) => layer.tracksByKey.has(trackKey(joint.id, prop)));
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

interface PreparedEulerKey {
  readonly time: number;
  readonly value: Vec3;
  readonly curve?: CurveSpec;
}

const sampleContinuousEulerQuat = (
  sorted: readonly PreparedEulerKey[],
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
  const sorted: readonly PreparedEulerKey[] = track.keys
    .map((k) => {
      const val = k.value;
      return { time: k.time, value: [val[0], val[1], val[2]] as Vec3, curve: k.curve };
    })
    .sort((a, b) => a.time - b.time);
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

/** Prepare immutable per-joint position, rotation, and scale samplers once per layer. */
export const prepareJointTrackSamplers = (
  spec: LayerSpec,
  tracks: ReadonlyMap<string, JointTrack>,
  joints: readonly RigJoint[],
  loop: boolean,
  duration: number,
): ReadonlyMap<string, PreparedJointTracks> => {
  const vec3ByKey = new Map<string, Vec3Sampler>();
  const rotationsByKey = new Map<string, QuatSampler>();
  for (const [key, track] of tracks) {
    if (track.property === 'rotation') {
      rotationsByKey.set(key, prepareRotationTrack(track, loop, duration));
    } else {
      const fallback = track.property === 'position' ? ZERO_VEC3 : ONE_VEC3;
      vec3ByKey.set(key, prepareVec3Curve(track.keys, fallback, loop, duration));
    }
  }
  const byJoint = new Map<string, PreparedJointTracks>();
  const sourceView = { spec, tracksByKey: tracks };
  for (const joint of joints) {
    const { sourceId, mirrored, antiphase } = resolveTrackSource(sourceView, joint);
    const position = vec3ByKey.get(trackKey(sourceId, 'position'));
    const rotation = rotationsByKey.get(trackKey(sourceId, 'rotation'));
    const scale = vec3ByKey.get(trackKey(sourceId, 'scale'));
    if (position || rotation || scale) {
      byJoint.set(joint.id, { position, rotation, scale, mirrored, antiphase });
    }
  }
  return byJoint;
};

/** Evaluate pre-resolved position, rotation, and scale samplers for one joint. */
export const samplePreparedTracks = (
  entry: PreparedJointTracks | undefined,
  time: number,
): { position: Vec3; rotation: Quat; scale: Vec3 } => {
  if (!entry) return { position: ZERO_VEC3, rotation: IDENTITY_QUAT, scale: ONE_VEC3 };
  const rawPos = entry.position ? entry.position(time, entry.antiphase) : ZERO_VEC3;
  const rawRot = entry.rotation ? entry.rotation(time, entry.antiphase) : IDENTITY_QUAT;
  const scl = entry.scale ? entry.scale(time, entry.antiphase) : ONE_VEC3;
  return {
    position: entry.mirrored ? [-rawPos[0], rawPos[1], rawPos[2]] : rawPos,
    rotation: entry.mirrored ? mirrorQuatAcrossX(rawRot) : rawRot,
    scale: scl,
  };
};

/** Samples position, rotation, and scale tracks for one joint using prepared samplers. */
export const sampleLayerTracks = (
  layer: PreparedLayer,
  joint: RigJoint,
  time: number,
): { position: Vec3; rotation: Quat; scale: Vec3 } =>
  samplePreparedTracks(layer.jointTracksById.get(joint.id), time);

const evalWaveEntries = (
  entries: readonly PreparedWaveEntry[],
  time: number,
  duration: number,
): { readonly vec: Vec3; readonly comLift: number } => {
  let x = 0;
  let y = 0;
  let z = 0;
  let comLift = 0;
  for (const entry of entries) {
    const sample = evaluateWave(entry.spec, time, duration);
    if (entry.applyComLift) comLift += sample.comLift;
    if (!entry.applyValue) continue;
    const val = sample.value * entry.scale;
    if (entry.axis === 'x') x += val;
    else if (entry.axis === 'y') y += val;
    else z += val;
  }
  return { vec: [x, y, z], comLift };
};

/** Applies pre-indexed channel waves onto a joint's accumulated position, rotation, and scale. */
export const applyPreparedWaves = (
  jointWaves: PreparedJointWaves | undefined,
  time: number,
  dur: number,
  acc: { position: Vec3; rotation: Quat; scale: Vec3 },
): {
  readonly position: Vec3;
  readonly rotation: Quat;
  readonly scale: Vec3;
} => {
  if (!jointWaves) return acc;
  let position = acc.position;
  let rotation = acc.rotation;
  let scale = acc.scale;
  if (jointWaves.position) {
    const posWave = evalWaveEntries(jointWaves.position, time, dur);
    position = add3(position, [posWave.vec[0], posWave.vec[1] + posWave.comLift, posWave.vec[2]]);
  }
  if (jointWaves.rotation) {
    const rotWave = evalWaveEntries(jointWaves.rotation, time, dur);
    rotation = mulQuat(rotation, quatFromEulerXyzDeg(rotWave.vec));
  }
  if (jointWaves.scale) {
    const sclWave = evalWaveEntries(jointWaves.scale, time, dur);
    scale = mul3(scale, [1 + sclWave.vec[0], 1 + sclWave.vec[1], 1 + sclWave.vec[2]]);
  }
  return { position, rotation, scale };
};
