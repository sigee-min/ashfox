import { freeze } from '../immutable';
import type { ChannelId, KeyframeId, Vec3 } from '../model/identity';
import type { AnimationClip, TransformChannel, TransformKeyframe } from '../model/motion';
import type { BoneNode } from '../model/scene';
import type { BakedKey, Quat } from './contract';
import type { SprawlFrameState } from './deathSprawl';
import { quaternionToEulerXyzDegrees } from './numericChannel';
import { IDENTITY_QUAT, conjugateQuat, mulQuat, normalizeQuat, quatFromEulerXyzDeg } from './quat';

const EPS = 1e-6;
const STEP_PRE_SAMPLE_SEC = 4e-5;

export type DecimateVec3Fn = (
  s: readonly { readonly time: number; readonly val: Vec3 }[],
  stepBounds: readonly number[],
) => readonly BakedKey[];

export type DecimateQuatFn = (
  s: readonly { readonly time: number; readonly val: Quat }[],
  stepBounds: readonly number[],
) => readonly BakedKey[];

export const fallbackQuatDecimate: DecimateQuatFn = (samples) =>
  samples.map((s) => ({ time: s.time, value: s.val, interpolation: 'linear' as const }));

const sortedExistingKeys = (ch: TransformChannel | undefined): readonly TransformKeyframe[] =>
  ch ? [...ch.keys].sort((a, b) => a.timeSeconds - b.timeSeconds) : [];

const collectStepBounds = (
  keys: readonly TransformKeyframe[],
  duration: number,
): readonly number[] => {
  const marks: number[] = [];
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (keys[i]!.interpolation !== 'step') continue;
    const tNext = keys[i + 1]!.timeSeconds;
    if (tNext > 2e-4 && tNext <= duration + EPS && tNext - keys[i]!.timeSeconds > 2e-4) {
      marks.push(Number((tNext - STEP_PRE_SAMPLE_SEC).toFixed(6)));
    }
  }
  return marks;
};

const addChannelBoundaryTimes = (
  ch: TransformChannel,
  duration: number,
  times: Set<number>,
): void => {
  const existingKeys = sortedExistingKeys(ch);
  for (let i = 0; i < existingKeys.length; i += 1) {
    const k = existingKeys[i]!;
    if (k.timeSeconds >= 0 && k.timeSeconds <= duration) times.add(k.timeSeconds);
    if (k.interpolation === 'step' && i + 1 < existingKeys.length) {
      const tNext = existingKeys[i + 1]!.timeSeconds;
      if (tNext > 2e-4 && tNext <= duration + EPS && tNext - k.timeSeconds > 2e-4) {
        times.add(Number((tNext - STEP_PRE_SAMPLE_SEC).toFixed(6)));
      }
    }
  }
};

/** Collect dense deterministic sample times preserving keyframe & step boundaries across channels. */
export const collectClipTimes = (clip: AnimationClip): readonly number[] => {
  const steps = Math.max(40, Math.ceil(clip.durationSeconds * Math.max(48, clip.fps * 2)));
  const times = new Set<number>([
    0,
    0.78 * clip.durationSeconds,
    0.8 * clip.durationSeconds,
    clip.durationSeconds,
  ]);
  for (let i = 0; i <= steps; i += 1) {
    times.add(Number(((i / steps) * clip.durationSeconds).toFixed(6)));
  }
  for (const ch of Object.values(clip.channels)) {
    addChannelBoundaryTimes(ch, clip.durationSeconds, times);
  }
  return [...times].sort((a, b) => a - b);
};

const cleanNum = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

const buildPinnedPositionChannel = (
  clip: AnimationClip,
  pinBone: BoneNode,
  existing: TransformChannel | undefined,
  samples: readonly { readonly time: number; readonly value: Vec3 }[],
  decimateFn: DecimateVec3Fn,
): TransformChannel => {
  const channelId = (existing?.id ?? `${clip.id}:${pinBone.id}:position`) as ChannelId;
  const existingKeys = sortedExistingKeys(existing);
  const bakedKeys = decimateFn(
    samples.map((s) => ({ time: s.time, val: s.value })),
    collectStepBounds(existingKeys, clip.durationSeconds),
  );
  const endIsStep = existingKeys.at(-1)?.interpolation === 'step';
  const keys: TransformKeyframe[] = bakedKeys.map((k, idx) => {
    const v = k.value as Vec3;
    const interp = idx === bakedKeys.length - 1 && endIsStep ? ('step' as const) : k.interpolation;
    return freeze({
      id: `${clip.id}:${channelId}:${idx}` as KeyframeId,
      timeSeconds: cleanNum(k.time),
      value: freeze([cleanNum(v[0]), cleanNum(v[1]), cleanNum(v[2])] as const),
      interpolation: interp,
    });
  });
  return freeze({
    id: channelId,
    targetNodeId: pinBone.id,
    property: 'position',
    keys: freeze(keys),
  });
};

const buildSprawlRotationChannel = (
  clip: AnimationClip,
  bone: BoneNode,
  existing: TransformChannel | undefined,
  frames: readonly SprawlFrameState[],
  decimateQuatFn: DecimateQuatFn,
): TransformChannel => {
  const channelId = (existing?.id ?? `${clip.id}:${bone.id}:rotation`) as ChannelId;
  const existingKeys = sortedExistingKeys(existing);
  const bakedKeys = decimateQuatFn(
    frames.map((f) => ({ time: f.time, val: f.localQuat.get(bone.id) ?? IDENTITY_QUAT })),
    collectStepBounds(existingKeys, clip.durationSeconds),
  );
  const invRest = conjugateQuat(quatFromEulerXyzDeg(bone.transform.rotation));
  const endIsStep = existingKeys.at(-1)?.interpolation === 'step';
  const keys: TransformKeyframe[] = bakedKeys.map((k, idx) => {
    const relQuat = normalizeQuat(mulQuat(invRest, k.value as Quat));
    const euler = quaternionToEulerXyzDegrees(relQuat);
    const interp = idx === bakedKeys.length - 1 && endIsStep ? ('step' as const) : k.interpolation;
    return freeze({
      id: `${clip.id}:${channelId}:${idx}` as KeyframeId,
      timeSeconds: cleanNum(k.time),
      value: freeze([cleanNum(euler[0]), cleanNum(euler[1]), cleanNum(euler[2])] as const),
      quaternion: freeze([
        cleanNum(relQuat[0]),
        cleanNum(relQuat[1]),
        cleanNum(relQuat[2]),
        cleanNum(relQuat[3]),
      ] as const),
      interpolation: interp,
    });
  });
  return freeze({
    id: channelId,
    targetNodeId: bone.id,
    property: 'rotation',
    rotationSpace: 'bone',
    keys: freeze(keys),
  });
};

/** Build frozen clip copy containing modified Stage 1 position & Stage 2 rotation channels. */
export const assembleModifiedDeathClip = (opts: {
  readonly clip: AnimationClip;
  readonly boneMap: ReadonlyMap<string, BoneNode>;
  readonly chMap: ReadonlyMap<string, TransformChannel>;
  readonly pinBone: BoneNode;
  readonly posSamples: readonly { readonly time: number; readonly value: Vec3 }[];
  readonly stage1Moved: boolean;
  readonly modifiedJoints: ReadonlySet<string>;
  readonly frames: readonly SprawlFrameState[];
  readonly decimateVec3Fn: DecimateVec3Fn;
  readonly decimateQuatFn: DecimateQuatFn;
}): AnimationClip => {
  const { clip, boneMap, chMap, pinBone, posSamples, stage1Moved, modifiedJoints, frames } = opts;
  const nextChannels: Record<string, TransformChannel> = { ...clip.channels };
  if (stage1Moved) {
    const posCh = chMap.get(`${pinBone.id}:position`);
    const updatedPos = buildPinnedPositionChannel(
      clip,
      pinBone,
      posCh,
      posSamples,
      opts.decimateVec3Fn,
    );
    nextChannels[updatedPos.id] = updatedPos;
  }
  for (const jointId of modifiedJoints) {
    const bone = boneMap.get(jointId);
    if (!bone) continue;
    const updatedRot = buildSprawlRotationChannel(
      clip,
      bone,
      chMap.get(`${jointId}:rotation`),
      frames,
      opts.decimateQuatFn,
    );
    nextChannels[updatedRot.id] = updatedRot;
  }
  return freeze({ ...clip, channels: freeze(nextChannels) });
};
