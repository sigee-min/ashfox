import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { bakeClip } from '../../../animation/bake';
import { hasLargeEulerStep } from '../../../animation/layerSample';
import { MotionBakeBudgetError } from '../../../animation/schedule';
import { MotionTimingError } from '../../../animation/timing';
import {
  conjugateQuat,
  mulQuat,
  normalizeQuat,
  quatAngleDeg,
  IDENTITY_QUAT,
} from '../../../animation/quat';
import type {
  BakedChannel,
  BakedKey,
  ClipSpec,
  JointChannelKind,
  LayerSpec,
  Quat,
  RigJoint,
} from '../../../animation/contract';
import type { Vec3 } from '../../../model/identity';
import type {
  AnimationClip,
  AnimationLoopMode,
  TransformChannel,
  TransformKeyframe,
} from '../../../model/motion';
import type { BoneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { addIssue, hashId, registerId, vector, type Location } from './canonicalSupport';
import {
  buildRigSpec,
  quatToEulerDeg,
  toPoseKeys,
  toTracks,
  toVec3,
  toWaves,
} from './canonicalBakeSpec';
import type { InstantiatedAssetIr, InstantiatedMotion, InstantiatedMotionChannel } from './ir';

const hasChannelDeviation = (baked: BakedChannel, joint: RigJoint): boolean => {
  if (baked.property === 'rotation') {
    const invRest = conjugateQuat(joint.restRotation);
    return baked.keys.some(
      (k) => quatAngleDeg(IDENTITY_QUAT, mulQuat(invRest, k.value as Quat)) > 0.01,
    );
  }
  const rest = baked.property === 'position' ? joint.restPosition : joint.restScale;
  return baked.keys.some((k) => {
    const v = k.value as Vec3;
    return Math.hypot(v[0] - rest[0], v[1] - rest[1], v[2] - rest[2]) > 0.002;
  });
};

const round6 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

const lowerBakedKey = (
  keyId: string,
  property: BakedChannel['property'],
  k: BakedKey,
  joint: RigJoint,
  invRest: Quat,
): TransformKeyframe => {
  const timeSeconds = k.time;
  const interpolation = k.interpolation;
  if (property === 'rotation') {
    const relQuat = normalizeQuat(mulQuat(invRest, k.value as Quat));
    const euler = quatToEulerDeg(relQuat);
    return freeze({
      id: keyId,
      timeSeconds,
      value: vector(euler[0], euler[1], euler[2]),
      quaternion: freeze([
        round6(relQuat[0]),
        round6(relQuat[1]),
        round6(relQuat[2]),
        round6(relQuat[3]),
      ] as const),
      interpolation,
    });
  }
  const v = k.value as Vec3;
  if (property === 'position') {
    return freeze({
      id: keyId,
      timeSeconds,
      value: vector(
        round6(v[0] - joint.restPosition[0]),
        round6(v[1] - joint.restPosition[1]),
        round6(v[2] - joint.restPosition[2]),
      ),
      interpolation,
    });
  }
  const safeDiv = (a: number, b: number) => Math.max(1e-4, Math.abs(b) > 1e-6 ? a / b : a);
  return freeze({
    id: keyId,
    timeSeconds,
    value: vector(
      round6(safeDiv(v[0], joint.restScale[0])),
      round6(safeDiv(v[1], joint.restScale[1])),
      round6(safeDiv(v[2], joint.restScale[2])),
    ),
    interpolation,
  });
};

const lowerBakedChannel = (
  baked: BakedChannel,
  joint: RigJoint,
  symbolKey: string,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  location: Location,
  diagnostics: AssetDiagnostic[],
): TransformChannel | null => {
  const targetId = semanticToId.get(baked.jointId);
  if (targetId === undefined || baked.keys.length === 0) return null;
  const channelOwner = `${symbolKey}\u0000${baked.jointId}\u0000${baked.property}`;
  const channelId = hashId('channel', channelOwner);
  if (!registerId(seenIds, channelId, channelOwner, location, 'channel', diagnostics)) return null;
  const invRest = conjugateQuat(joint.restRotation);
  const keys: TransformKeyframe[] = [];
  for (let i = 0; i < baked.keys.length; i += 1) {
    const k = baked.keys[i]!;
    if (i > 0 && k.time <= baked.keys[i - 1]!.time) continue;
    const keyOwner = `${channelOwner}\u0000${i}`;
    const keyId = hashId('key', keyOwner);
    if (registerId(seenIds, keyId, keyOwner, location, 'key', diagnostics)) {
      keys.push(lowerBakedKey(keyId, baked.property, k, joint, invRest));
    }
  }
  if (keys.length === 0) return null;
  return freeze({
    id: channelId,
    targetNodeId: targetId,
    property: baked.property as JointChannelKind,
    ...(baked.property === 'rotation' ? { rotationSpace: 'bone' as const } : {}),
    keys: freeze(keys),
  });
};

/**
 * A static channel must lower to one interpolation mode with quaternion SLERP
 * semantics.  Channels that mix modes, or rotation channels that wind through
 * large Euler steps, are sampled by the bake instead so every target (glTF,
 * Minecraft, preview) reads the same keys regardless of unrelated tracks.  A
 * step segment holds its key, so Euler winding never matters for it.
 */
const needsBakedSampling = (channel: InstantiatedMotionChannel): boolean => {
  const { keys } = channel;
  if (keys.length === 0) return false;
  const mode = keys[0]!.interpolation;
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index]!.interpolation !== mode) return true;
  }
  if (channel.property !== 'rotation' || mode === 'step') return false;
  const scratch: AssetDiagnostic[] = [];
  const location: Location = { path: '', span: channel.span };
  return hasLargeEulerStep(
    keys.map((key) => ({ value: toVec3(key.value, 'degree', location, scratch) })),
  );
};

const channelNeedsBake = (channel: InstantiatedMotionChannel): boolean =>
  channel.property === 'position' ||
  needsBakedSampling(channel) ||
  channel.keys.some(
    (k) => k.curve !== undefined && k.curve.kind !== 'linear' && k.curve.kind !== 'step',
  );

/** Operators that blend or post-process joints, so no authored track stays independent. */
const hasMotionOperators = (motion: InstantiatedMotion): boolean =>
  (motion.layers?.length ?? 0) > 0 ||
  (motion.waves?.length ?? 0) > 0 ||
  (motion.poseKeys?.length ?? 0) > 0 ||
  (motion.iks?.length ?? 0) > 0 ||
  (motion.secondaries?.length ?? 0) > 0 ||
  (motion.combat?.squashes?.length ?? 0) > 0 ||
  (motion.combat?.smears?.length ?? 0) > 0 ||
  (motion.combat?.hitstops?.length ?? 0) > 0 ||
  (motion.combat?.recoils?.length ?? 0) > 0;

export const shouldUseMotionBake = (motion: InstantiatedMotion): boolean =>
  hasMotionOperators(motion) || motion.channels.some(channelNeedsBake);

const buildBakeLayers = (
  motion: InstantiatedMotion,
  location: Location,
  diagnostics: AssetDiagnostic[],
): LayerSpec[] => {
  const layers: LayerSpec[] = [];
  const motionWaves = motion.waves ?? [];
  const motionPoseKeys = motion.poseKeys ?? [];
  if (motion.channels.length > 0 || motionWaves.length > 0 || motionPoseKeys.length > 0) {
    layers.push({
      id: 'base',
      mode: 'base',
      tracks: toTracks(motion.channels, location, diagnostics),
      waves: toWaves(motionWaves),
      poseKeys: toPoseKeys(motionPoseKeys, location, diagnostics),
    });
  }
  for (const layer of motion.layers ?? []) {
    layers.push({
      id: layer.id,
      mode: layer.mode,
      weight: layer.weight,
      ...(layer.mask ? { mask: layer.mask } : {}),
      ...(layer.mirrorMode ? { mirrorMode: layer.mirrorMode } : {}),
      ...(layer.gait ? { gait: layer.gait } : {}),
      tracks: toTracks(layer.channels, location, diagnostics),
      waves: toWaves(layer.waves),
      poseKeys: toPoseKeys(layer.poseKeys, location, diagnostics),
    });
  }
  return layers;
};

const buildBakePoses = (
  motion: InstantiatedMotion,
  location: Location,
  diagnostics: AssetDiagnostic[],
) =>
  (motion.poses ?? []).map((p) => {
    const joints: Record<string, { position?: Vec3; rotationDeg?: Vec3; scale?: Vec3 }> = {};
    for (const e of p.entries) {
      const curr = (joints[e.targetBoneId] ??= {});
      const unitType =
        e.property === 'position' ? 'unit' : e.property === 'rotation' ? 'degree' : 'ratio';
      curr[e.property === 'rotation' ? 'rotationDeg' : e.property] = toVec3(
        e.value,
        unitType,
        location,
        diagnostics,
      );
    }
    return { id: p.id, joints };
  });

const collectBakedChannels = (
  baked: ReturnType<typeof bakeClip>,
  rigSpec: ReturnType<typeof buildRigSpec>,
  motion: InstantiatedMotion,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  location: Location,
  diagnostics: AssetDiagnostic[],
): TransformChannel[] => {
  const jointById = new Map(rigSpec.joints.map((j) => [j.id, j]));
  const authored = new Set(motion.channels.map((c) => `${c.targetBoneId}:${c.property}`));
  const channels = baked.channels.flatMap((ch) => {
    const joint = jointById.get(ch.jointId);
    if (
      !joint ||
      (!authored.has(`${ch.jointId}:${ch.property}`) && !hasChannelDeviation(ch, joint))
    )
      return [];
    const lowered = lowerBakedChannel(
      ch,
      joint,
      motion.symbol.key,
      semanticToId,
      seenIds,
      location,
      diagnostics,
    );
    return lowered ? [lowered] : [];
  });
  return channels.sort((a, b) => compareText(a.id, b.id));
};

export const bakeInstantiatedMotion = (
  ir: InstantiatedAssetIr,
  bones: readonly BoneNode[],
  motion: InstantiatedMotion,
  clipId: string,
  duration: number,
  fps: number,
  loop: AnimationLoopMode,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): AnimationClip | null => {
  const location: Location = { path: motion.sourcePath, span: motion.span };
  const rigSpec = buildRigSpec(ir, bones, semanticToId, motion, duration);
  const clipSpec: ClipSpec = {
    id: clipId,
    name: motion.symbol.name,
    duration,
    fps,
    loop: loop === 'loop' ? 'loop' : 'once',
    rig: rigSpec,
    layers: buildBakeLayers(motion, location, diagnostics),
    poses: buildBakePoses(motion, location, diagnostics),
    secondaries: motion.secondaries ?? [],
    combat: motion.combat ?? {},
    cues: motion.cues ?? [],
  };
  let baked: ReturnType<typeof bakeClip>;
  try {
    baked = bakeClip(clipSpec);
  } catch (error) {
    if (error instanceof MotionBakeBudgetError) {
      addIssue(diagnostics, location, 'asset.motion-joint-sample-limit', error.message);
      return null;
    }
    if (!(error instanceof MotionTimingError)) throw error;
    addIssue(diagnostics, location, 'asset.motion-key-precision', error.message);
    return null;
  }
  const channels = collectBakedChannels(
    baked,
    rigSpec,
    motion,
    semanticToId,
    seenIds,
    location,
    diagnostics,
  );
  return freeze({
    id: clipId,
    name: motion.symbol.name,
    durationSeconds: duration,
    fps,
    loop,
    channels: freeze(Object.fromEntries(channels.map((c) => [c.id, c]))),
    triggers: freeze({}),
    ...(baked.cues.length > 0 ? { cues: baked.cues } : {}),
  });
};
