import { compareText } from '@ashfox/internal-contracts';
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
import { keySample, trackClock } from './timing';
import {
  IDENTITY_QUAT,
  mirrorQuatAcrossX,
  mulQuat,
  quatFromEulerXyzDeg,
  prepareQuatCurve,
  type QuatKey,
  type QuatSampler,
} from './quat';
import { evaluateWave, flapComLiftAmp } from './wave';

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
  readonly touched: ReadonlySet<string>;
}

export const trackKey = (jointId: string, prop: JointTrack['property']): string =>
  `${jointId}:${prop}`;

type RoleJoint = Pick<RigJoint, 'id' | 'role' | 'channels'>;

export const isRootOrHipsRole = (role: RoleJoint['role']): boolean =>
  role === 'root' || role === 'hips';

/** Single deterministic position-capable target by role (`root`, else `hips`). */
export const resolveRootPositionJointId = (joints: readonly RoleJoint[]): string | undefined => {
  let rootId: string | undefined;
  let hipsId: string | undefined;
  for (const joint of joints) {
    if (!joint.channels.includes('position')) continue;
    if (joint.role === 'root' && (rootId === undefined || compareText(joint.id, rootId) < 0))
      rootId = joint.id;
    else if (joint.role === 'hips' && (hipsId === undefined || compareText(joint.id, hipsId) < 0))
      hipsId = joint.id;
  }
  return rootId ?? hipsId;
};

const pushMap = <T>(map: Map<string, T[]>, id: string, item: T): void => {
  const list = map.get(id);
  if (list) list.push(item);
  else map.set(id, [item]);
};

/** Prepare authored pose position, rotation, and scale samplers once per layer. */
export const preparePoseChannels = (
  poseKeys: readonly PoseKeyframe[],
  posesById: ReadonlyMap<string, MotionPose>,
  loop: boolean,
  duration: number,
): ReadonlyMap<string, PreparedJointPose> => {
  if (poseKeys.length === 0) return new Map();
  const posMap = new Map<string, TransformKeyframe[]>();
  const rotMap = new Map<string, QuatKey[]>();
  const scaleMap = new Map<string, TransformKeyframe[]>();
  const joints = new Set<string>();
  for (const pk of [...poseKeys].sort((a, b) => a.time - b.time)) {
    const entryJoints = posesById.get(pk.poseId)?.joints;
    if (!entryJoints) continue;
    for (const [jointId, entry] of Object.entries(entryJoints)) {
      if (entry.position) {
        pushMap(posMap, jointId, { time: pk.time, value: entry.position, curve: pk.curve });
        joints.add(jointId);
      }
      if (entry.rotationDeg) {
        pushMap(rotMap, jointId, {
          time: pk.time,
          quat: quatFromEulerXyzDeg(entry.rotationDeg),
          curve: pk.curve,
        });
        joints.add(jointId);
      }
      if (entry.scale) {
        pushMap(scaleMap, jointId, { time: pk.time, value: entry.scale, curve: pk.curve });
        joints.add(jointId);
      }
    }
  }
  const prepared = new Map<string, PreparedJointPose>();
  for (const jointId of joints) {
    const pos = posMap.get(jointId);
    const rot = rotMap.get(jointId);
    const scl = scaleMap.get(jointId);
    prepared.set(jointId, {
      ...(pos ? { position: prepareVec3Curve(pos, ZERO_VEC3, loop, duration) } : {}),
      ...(rot ? { rotation: prepareQuatCurve(rot, loop, duration) } : {}),
      ...(scl ? { scale: prepareVec3Curve(scl, ONE_VEC3, loop, duration) } : {}),
    });
  }
  return prepared;
};

/** Pre-index wave bindings by target `(jointId, property)` so unrelated waves are never evaluated. */
export const prepareLayerWaves = (
  waves: readonly WaveTrackBinding[] | undefined,
  comLiftJointId: string | undefined,
): ReadonlyMap<string, PreparedJointWaves> => {
  if (!waves || waves.length === 0) return new Map();
  const byJoint = new Map<
    string,
    { position?: PreparedWaveEntry[]; rotation?: PreparedWaveEntry[]; scale?: PreparedWaveEntry[] }
  >();
  const add = (jointId: string, prop: JointTrack['property'], entry: PreparedWaveEntry) => {
    let bucket = byJoint.get(jointId);
    if (!bucket) byJoint.set(jointId, (bucket = {}));
    (bucket[prop] ??= []).push(entry);
  };
  for (const w of waves) {
    const scale = w.scale ?? 1;
    const lifts = comLiftJointId !== undefined && flapComLiftAmp(w.spec) !== 0;
    const merged = lifts && w.jointId === comLiftJointId && w.property === 'position';
    if (lifts) {
      add(comLiftJointId, 'position', {
        spec: w.spec,
        axis: w.axis,
        scale,
        applyValue: merged,
        applyComLift: true,
      });
    }
    if (!merged) {
      add(w.jointId, w.property, {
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

/** True when any adjacent rotation key pair changes by >= 120 degrees on any axis. */
export const hasLargeEulerStep = (
  keys: readonly Pick<JointTrack['keys'][number], 'value'>[],
): boolean => {
  for (let i = 0; i < keys.length - 1; i += 1) {
    const [a, b] = [keys[i]!.value, keys[i + 1]!.value];
    if ([0, 1, 2].some((k) => Math.abs(b[k]! - a[k]!) >= 120)) return true;
  }
  return false;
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
      const sorted: readonly {
        readonly time: number;
        readonly value: Vec3;
        readonly curve?: CurveSpec;
      }[] = track.keys
        .map((k) => ({
          time: k.time,
          value: [k.value[0], k.value[1], k.value[2]] as Vec3,
          curve: k.curve,
        }))
        .sort((a, b) => a.time - b.time);
      if (hasLargeEulerStep(sorted)) {
        const directClock = trackClock(duration, loop);
        const mirroredClock = trackClock(duration, loop, true);
        rotationsByKey.set(key, (time, antiphase) => {
          if (sorted.length === 0) return IDENTITY_QUAT;
          const { index, progress } = keySample(
            sorted,
            (antiphase ? mirroredClock : directClock).sample(time),
          );
          const a = sorted[index]!;
          if (progress === 0 || a.curve?.kind === 'step') return quatFromEulerXyzDeg(a.value);
          const b = sorted[index + 1]!;
          const eased = evaluateCurve(a.curve, progress);
          return quatFromEulerXyzDeg([
            a.value[0] + (b.value[0] - a.value[0]) * eased,
            a.value[1] + (b.value[1] - a.value[1]) * eased,
            a.value[2] + (b.value[2] - a.value[2]) * eased,
          ]);
        });
      } else {
        rotationsByKey.set(
          key,
          prepareQuatCurve(
            sorted.map((k) => ({
              time: k.time,
              quat: quatFromEulerXyzDeg(k.value),
              curve: k.curve,
            })),
            loop,
            duration,
          ),
        );
      }
    } else {
      vec3ByKey.set(
        key,
        prepareVec3Curve(
          track.keys,
          track.property === 'position' ? ZERO_VEC3 : ONE_VEC3,
          loop,
          duration,
        ),
      );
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
  return {
    position: entry.mirrored ? [-rawPos[0], rawPos[1], rawPos[2]] : rawPos,
    rotation: entry.mirrored ? mirrorQuatAcrossX(rawRot) : rawRot,
    scale: entry.scale ? entry.scale(time, entry.antiphase) : ONE_VEC3,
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
  let [x, y, z, comLift] = [0, 0, 0, 0];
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
): { readonly position: Vec3; readonly rotation: Quat; readonly scale: Vec3 } => {
  if (!jointWaves) return acc;
  let { position, rotation, scale } = acc;
  if (jointWaves.position) {
    const w = evalWaveEntries(jointWaves.position, time, dur);
    position = add3(position, [w.vec[0], w.vec[1] + w.comLift, w.vec[2]]);
  }
  if (jointWaves.rotation) {
    rotation = mulQuat(
      rotation,
      quatFromEulerXyzDeg(evalWaveEntries(jointWaves.rotation, time, dur).vec),
    );
  }
  if (jointWaves.scale) {
    const w = evalWaveEntries(jointWaves.scale, time, dur).vec;
    scale = mul3(scale, [1 + w[0], 1 + w[1], 1 + w[2]]);
  }
  return { position, rotation, scale };
};
