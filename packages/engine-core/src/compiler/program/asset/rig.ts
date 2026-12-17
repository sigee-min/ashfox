import { compareText } from '@ashfox/internal-contracts';
import { bakeClip } from '../../../animation/bake';
import type {
  BakedChannel,
  BakedKey,
  ClipSpec,
  JointChannelKind,
  JointTrack,
  LayerSpec,
  PoseKeyframe,
  Quat,
  RigJoint,
  RigSpec,
  TransformKeyframe as BakeKey,
  WaveTrackBinding,
} from '../../../animation/contract';
import { gaitFootLimbId } from '../../../animation/gait';
import { hasLargeEulerStep } from '../../../animation/layerSample';
import {
  conjugateQuat,
  IDENTITY_QUAT,
  mulQuat,
  normalizeQuat,
  quatAngleDeg,
  quatFromEulerXyzDeg,
} from '../../../animation/quat';
import { retargetHumanoidClip } from '../../../animation/retarget';
import { MotionBakeBudgetError } from '../../../animation/schedule';
import { MotionTimingError } from '../../../animation/timing';
import { deepFreeze, freeze } from '../../../immutable';
import type { EntityId, Vec3 } from '../../../model/identity';
import { jointBinding } from '../../../model/joint';
import {
  normalizeMotionCues,
  TRANSFORM_CHANNELS,
  type AnimationClip,
  type AnimationLoopMode,
  type MotionPurpose,
  type TransformChannel,
  type TransformChannelProperty,
  type TransformKeyframe,
} from '../../../model/motion';
import { type BoneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import {
  ASSET_BUDGET,
  compareDiagnostics,
  withinFrameBudget,
  type InstantiatedAssetIr,
  type TypedMotion,
  type TypedMotionKey,
  type TypedMotionTrack,
  type TypedPoseKey,
  type TypedWaveBinding,
} from './ir';
import { compareExactNumbers, NUMBER_BOUNDARY, type AssetExactNumber } from './value';

import {
  addIssue,
  canonicalNumber,
  exactValue,
  hashId,
  keyVector,
  lowerBones,
  lowerMotionExpressions,
  MOTION_FPS_BOUNDARY,
  registerId,
  vector,
  type BoneIndex,
  type LocatedExpression,
  type Location,
} from './rigBones';

// ── Static channel lowering ──────────────────────────────────────────────────────────────────

interface MotionTiming {
  readonly duration: number;
  readonly durationExact: AssetExactNumber;
  readonly fps: number;
  readonly loop: AnimationLoopMode;
}

interface KeyCursor {
  previousExact: AssetExactNumber | null;
  previousTime: number;
}

const lowerStaticKey = (
  key: TypedMotionKey,
  index: number,
  channelOwner: string,
  property: TransformChannelProperty,
  timing: MotionTiming,
  cursor: KeyCursor,
  path: string,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): TransformKeyframe | null => {
  const keyLocation: Location = { path, span: key.span };
  const timeExact = exactValue(key.time);
  const time = canonicalNumber(key.time, 'second', NUMBER_BOUNDARY, keyLocation, diagnostics);
  const value = keyVector(key, property, keyLocation, diagnostics);
  if (timeExact === null || time === null || value === null) return null;
  const endCmp = compareExactNumbers(timeExact, timing.durationExact);
  if (time < 0 || time > timing.duration || endCmp === null || endCmp > 0) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-key-range',
      'Motion key time must lie within the declared duration.',
    );
  }
  if (cursor.previousExact !== null && compareExactNumbers(cursor.previousExact, timeExact)! >= 0) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-key-order',
      'Motion key times must be strictly increasing.',
    );
  }
  if (cursor.previousTime !== -Infinity && time <= cursor.previousTime) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-key-precision',
      'Motion key times cannot collapse at the canonical numeric boundary.',
    );
  }
  cursor.previousExact = timeExact;
  cursor.previousTime = time;
  const keyOwner = `${channelOwner}\u0000${index}`;
  const keyId = hashId('key', keyOwner);
  if (!registerId(seenIds, keyId, keyOwner, keyLocation, 'key', diagnostics)) return null;
  if (
    key.interpolation !== 'linear' &&
    key.interpolation !== 'step' &&
    key.interpolation !== 'catmullrom'
  ) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-interpolation',
      'Motion key interpolation must be linear, step, or catmullrom.',
    );
  }
  return freeze({
    id: keyId,
    timeSeconds: time,
    value,
    interpolation: key.interpolation,
  });
};

const lowerStaticChannel = (
  channel: TypedMotionTrack,
  symbolKey: string,
  timing: MotionTiming,
  path: string,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): TransformChannel | null => {
  const loc: Location = { path, span: channel.span };
  const target = typeof channel.target === 'string' ? semanticToId.get(channel.target) : undefined;
  if (target === undefined) {
    addIssue(
      diagnostics,
      loc,
      'asset.motion-target-missing',
      `Motion channel targets missing semantic joint "${channel.target}".`,
    );
    return null;
  }
  if (!TRANSFORM_CHANNELS.includes(channel.property)) {
    addIssue(
      diagnostics,
      loc,
      'asset.motion-channel',
      'Canonical motion channels may only translate, rotate, or scale bones.',
    );
    return null;
  }
  const channelOwner = `${symbolKey}\u0000${channel.target}\u0000${channel.property}`;
  const channelId = hashId('channel', channelOwner);
  if (!registerId(seenIds, channelId, channelOwner, loc, 'channel', diagnostics)) return null;
  if (!Array.isArray(channel.keyframes) || channel.keyframes.length === 0) {
    addIssue(
      diagnostics,
      loc,
      'asset.motion-keys',
      'Every canonical motion channel requires at least one key.',
    );
    return null;
  }
  const keys: TransformKeyframe[] = [];
  const cursor: KeyCursor = { previousExact: null, previousTime: -Infinity };
  for (let i = 0; i < channel.keyframes.length; i += 1) {
    const lowered = lowerStaticKey(
      channel.keyframes[i]!,
      i,
      channelOwner,
      channel.property,
      timing,
      cursor,
      path,
      seenIds,
      diagnostics,
    );
    if (lowered !== null) keys.push(lowered);
  }
  return freeze({
    id: channelId,
    targetNodeId: target,
    property: channel.property,
    ...(channel.property === 'rotation' ? { rotationSpace: 'bone' as const } : {}),
    keys: freeze(keys),
  });
};

const lowerStaticChannels = (
  motion: TypedMotion,
  timing: MotionTiming,
  location: Location,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): TransformChannel[] | null => {
  if (
    (!Array.isArray(motion.tracks) || motion.tracks.length === 0) &&
    (motion.expressions?.length ?? 0) === 0
  ) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-channels',
      'A motion requires at least one channel.',
    );
    return null;
  }
  if (!Array.isArray(motion.tracks) || motion.tracks.length === 0) return [];
  const channelIds = new Map<string, TransformChannel>();
  for (const channel of motion.tracks) {
    const lowered = lowerStaticChannel(
      channel,
      motion.symbol.key,
      timing,
      location.path,
      semanticToId,
      seenIds,
      diagnostics,
    );
    if (lowered !== null) channelIds.set(lowered.id, lowered);
  }
  return [...channelIds.values()].sort((a, b) => compareText(a.id, b.id));
};

// ── Motion baking ────────────────────────────────────────────────────────────────────────────

const RAD_TO_DEG = 180 / Math.PI;
const round6 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

const quatToEulerDeg = (q: Quat): readonly [number, number, number] => {
  const [x, y, z, w] = normalizeQuat(q);
  const sinY = Math.max(-1, Math.min(1, 2 * (w * y + x * z)));
  const ry = Math.asin(sinY);
  const rx =
    Math.abs(sinY) < 0.99999
      ? Math.atan2(2 * (w * x - y * z), 1 - 2 * (x * x + y * y))
      : Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + z * z));
  const rz =
    Math.abs(sinY) < 0.99999 ? Math.atan2(2 * (w * z - x * y), 1 - 2 * (y * y + z * z)) : 0;
  const clean = (v: number): number => {
    const deg = v * RAD_TO_DEG;
    return Math.abs(deg) < 1e-6 ? 0 : Number(deg.toFixed(4));
  };
  return [clean(rx), clean(ry), clean(rz)];
};

const toVec3 = (
  val: TypedMotionKey['value'],
  unit: 'unit' | 'degree' | 'ratio',
  loc: Location,
  diagnostics: AssetDiagnostic[],
): Vec3 => {
  const nums = val.values.map(
    (c) => canonicalNumber(c, unit, NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
  );
  return [nums[0]!, nums[1]!, nums[2]!];
};

const toBakeTracks = (
  channels: readonly TypedMotionTrack[],
  loc: Location,
  diagnostics: AssetDiagnostic[],
): JointTrack[] =>
  channels.map((ch) => {
    const unit =
      ch.property === 'position' ? 'unit' : ch.property === 'rotation' ? 'degree' : 'ratio';
    const keys: BakeKey[] = ch.keyframes.map((k) => ({
      time: canonicalNumber(k.time, 'second', NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
      value: toVec3(k.value, unit, loc, diagnostics),
      curve: k.curve,
    }));
    return { jointId: ch.target, property: ch.property, keys };
  });

const toBakeWaves = (waves: readonly TypedWaveBinding[]): WaveTrackBinding[] =>
  waves.map((w) => ({
    jointId: w.target,
    property: w.property,
    axis: w.axis,
    spec: w.spec,
    scale: w.scale,
  }));

const toBakePoseKeys = (
  poseKeys: readonly TypedPoseKey[],
  loc: Location,
  diagnostics: AssetDiagnostic[],
): PoseKeyframe[] =>
  poseKeys.map((pk) => ({
    time: canonicalNumber(pk.time, 'second', NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
    poseId: pk.poseId,
    curve: pk.curve,
  }));

const buildJointSpec = (
  bone: InstantiatedAssetIr['bones'][number],
  nodeById: Map<string, BoneNode>,
  semanticToId: ReadonlyMap<string, string>,
): RigJoint => {
  const nodeId = semanticToId.get(bone.semanticJoint);
  const node = nodeId ? nodeById.get(nodeId) : undefined;
  const parentNode = node?.parentId ? nodeById.get(node.parentId) : undefined;
  const p = node?.transform.pivot ?? [0, 0, 0];
  const pp = parentNode?.transform.pivot ?? [0, 0, 0];
  return {
    id: bone.semanticJoint,
    parentId: bone.parentId,
    ...jointBinding(bone),
    channels: bone.channels && bone.channels.length > 0 ? bone.channels : ['rotation', 'scale'],
    restPosition: [p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]],
    restRotation: quatFromEulerXyzDeg(node?.transform.rotation ?? [0, 0, 0]),
    restScale: node?.transform.scale ?? [1, 1, 1],
    ...(bone.mirror ? { mirror: bone.mirror } : {}),
    ...(bone.limits ? { limits: bone.limits } : {}),
  };
};

const candidateLimbs = (motion: TypedMotion): ReadonlySet<string> => {
  const ids = new Set(motion.iks.map((ik) => ik.limb));
  for (const layer of motion.layers) {
    if (!layer.gait) continue;
    for (const side of ['foot_l', 'foot_r'] as const) {
      const id = gaitFootLimbId(layer.gait, side);
      if (id !== null) ids.add(id);
    }
  }
  return ids;
};

const buildIkLimbSpec = (
  ik: NonNullable<InstantiatedAssetIr['ikLimbs']>[string],
  footLocks: readonly { readonly start: number; readonly end: number }[] | undefined,
) => ({
  id: ik.id,
  chain: ik.chain,
  endEffectorId: ik.endEffector,
  pole: ik.pole,
  ...(ik.ground !== null ? { ground: ik.ground } : {}),
  ...(ik.mirror ? { mirror: ik.mirror } : {}),
  ...(footLocks !== undefined ? { footLockWindows: footLocks } : {}),
});

const buildRigSpec = (
  ir: InstantiatedAssetIr,
  bones: readonly BoneNode[],
  semanticToId: ReadonlyMap<string, string>,
  motion: TypedMotion,
  duration: number,
): RigSpec => {
  const nodeById = new Map(bones.map((b) => [b.id as string, b]));
  const toPhase = (seconds: number): number => (duration > 0 ? seconds / duration : 0);
  const footLockMap = new Map(
    motion.iks.map((ik) => [
      ik.limb,
      ik.footLocks.map((w) => ({
        start: toPhase(w.start),
        end: toPhase(w.end),
      })),
    ]),
  );
  const candidates = candidateLimbs(motion);
  return {
    joints: ir.bones.map((bone) => buildJointSpec(bone, nodeById, semanticToId)),
    chains: Object.values(ir.chains ?? {}).map((c) => ({
      id: c.id,
      joints: c.joints,
    })),
    ikLimbs: Object.values(ir.ikLimbs ?? {})
      .filter((ik) => candidates.has(ik.id))
      .map((ik) => buildIkLimbSpec(ik, footLockMap.get(ik.id))),
  };
};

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

const lowerBakedKey = (
  keyId: string,
  property: BakedChannel['property'],
  k: BakedKey,
  joint: RigJoint,
  invRest: Quat,
): TransformKeyframe => {
  if (property === 'rotation') {
    const relQuat = normalizeQuat(mulQuat(invRest, k.value as Quat));
    const euler = quatToEulerDeg(relQuat);
    return freeze({
      id: keyId,
      timeSeconds: k.time,
      value: vector(euler[0], euler[1], euler[2]),
      quaternion: freeze([
        round6(relQuat[0]),
        round6(relQuat[1]),
        round6(relQuat[2]),
        round6(relQuat[3]),
      ] as const),
      interpolation: k.interpolation,
    });
  }
  const v = k.value as Vec3;
  if (property === 'position') {
    return freeze({
      id: keyId,
      timeSeconds: k.time,
      value: vector(
        round6(v[0] - joint.restPosition[0]),
        round6(v[1] - joint.restPosition[1]),
        round6(v[2] - joint.restPosition[2]),
      ),
      interpolation: k.interpolation,
    });
  }
  const safeDiv = (a: number, b: number) => Math.max(1e-4, Math.abs(b) > 1e-6 ? a / b : a);
  return freeze({
    id: keyId,
    timeSeconds: k.time,
    value: vector(
      round6(safeDiv(v[0], joint.restScale[0])),
      round6(safeDiv(v[1], joint.restScale[1])),
      round6(safeDiv(v[2], joint.restScale[2])),
    ),
    interpolation: k.interpolation,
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

const channelNeedsBake = (channel: TypedMotionTrack): boolean => {
  if (channel.property === 'position') return true;
  if (channel.keyframes.some((k) => k.curve.kind !== 'linear' && k.curve.kind !== 'step'))
    return true;
  if (channel.keyframes.length === 0) return false;
  const mode = channel.keyframes[0]!.interpolation;
  if (channel.keyframes.some((k) => k.interpolation !== mode)) return true;
  if (channel.property !== 'rotation' || mode === 'step') return false;
  const scratch: AssetDiagnostic[] = [];
  const loc: Location = { path: '', span: channel.span };
  return hasLargeEulerStep(
    channel.keyframes.map((k) => ({
      value: toVec3(k.value, 'degree', loc, scratch),
    })),
  );
};

const shouldUseMotionBake = (motion: TypedMotion): boolean =>
  motion.layers.length > 0 ||
  motion.waves.length > 0 ||
  motion.poseKeys.length > 0 ||
  motion.iks.length > 0 ||
  motion.secondaries.length > 0 ||
  (motion.combat.squashes?.length ?? 0) > 0 ||
  (motion.combat.smears?.length ?? 0) > 0 ||
  (motion.combat.hitstops?.length ?? 0) > 0 ||
  (motion.combat.recoils?.length ?? 0) > 0 ||
  motion.tracks.some(channelNeedsBake);

const buildBakeLayers = (
  motion: TypedMotion,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): LayerSpec[] => {
  const layers: LayerSpec[] = [];
  if (motion.tracks.length > 0 || motion.waves.length > 0 || motion.poseKeys.length > 0) {
    layers.push({
      id: 'base',
      mode: 'base',
      tracks: toBakeTracks(motion.tracks, loc, diagnostics),
      waves: toBakeWaves(motion.waves),
      poseKeys: toBakePoseKeys(motion.poseKeys, loc, diagnostics),
    });
  }
  for (const layer of motion.layers) {
    layers.push({
      id: layer.id,
      mode: layer.mode,
      weight: layer.weight,
      ...(layer.mask ? { mask: layer.mask } : {}),
      ...(layer.mirrorMode ? { mirrorMode: layer.mirrorMode } : {}),
      ...(layer.gait ? { gait: layer.gait } : {}),
      tracks: toBakeTracks(layer.tracks, loc, diagnostics),
      waves: toBakeWaves(layer.waves),
      poseKeys: toBakePoseKeys(layer.poseKeys, loc, diagnostics),
    });
  }
  return layers;
};

const buildBakePoses = (motion: TypedMotion, location: Location, diagnostics: AssetDiagnostic[]) =>
  motion.poses.map((p) => {
    const joints: Record<string, { position?: Vec3; rotationDeg?: Vec3; scale?: Vec3 }> = {};
    for (const e of p.entries) {
      const curr = (joints[e.target] ??= {});
      const unit =
        e.property === 'position' ? 'unit' : e.property === 'rotation' ? 'degree' : 'ratio';
      curr[e.property === 'rotation' ? 'rotationDeg' : e.property] = toVec3(
        e.value,
        unit,
        location,
        diagnostics,
      );
    }
    return { id: p.id, joints };
  });

const collectBakedChannels = (
  baked: ReturnType<typeof bakeClip>,
  rigSpec: RigSpec,
  motion: TypedMotion,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  location: Location,
  diagnostics: AssetDiagnostic[],
): TransformChannel[] => {
  const jointById = new Map(rigSpec.joints.map((j) => [j.id, j]));
  const authored = new Set(motion.tracks.map((c) => `${c.target}:${c.property}`));
  const channels: TransformChannel[] = [];
  for (const ch of baked.channels) {
    const joint = jointById.get(ch.jointId);
    if (
      !joint ||
      (!authored.has(`${ch.jointId}:${ch.property}`) && !hasChannelDeviation(ch, joint))
    )
      continue;
    const lowered = lowerBakedChannel(
      ch,
      joint,
      motion.symbol.key,
      semanticToId,
      seenIds,
      location,
      diagnostics,
    );
    if (lowered) channels.push(lowered);
  }
  return channels.sort((a, b) => compareText(a.id, b.id));
};

const bakeMotion = (
  ir: InstantiatedAssetIr,
  bones: readonly BoneNode[],
  motion: TypedMotion,
  location: Location,
  clipId: string,
  timing: MotionTiming,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): AnimationClip | null => {
  const rigSpec = buildRigSpec(ir, bones, semanticToId, motion, timing.duration);
  const clipSpec: ClipSpec = {
    id: clipId,
    name: motion.symbol.name,
    duration: timing.duration,
    fps: timing.fps,
    loop: timing.loop === 'loop' ? 'loop' : 'once',
    rig: rigSpec,
    layers: buildBakeLayers(motion, location, diagnostics),
    poses: buildBakePoses(motion, location, diagnostics),
    secondaries: motion.secondaries,
    combat: motion.combat,
    cues: motion.cues,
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
    durationSeconds: timing.duration,
    fps: timing.fps,
    loop: timing.loop,
    channels: freeze(Object.fromEntries(channels.map((c) => [c.id, c]))),
    triggers: freeze({}),
    ...(baked.cues.length > 0 ? { cues: baked.cues } : {}),
  });
};

// ── Top-level rig & motion lowering ──────────────────────────────────────────────────────────

type CanonicalRigLoweringResult =
  | Readonly<{
      readonly ok: true;
      readonly boneIndex: BoneIndex;
      readonly bones: readonly BoneNode[];
      readonly motionPurposes: Readonly<Record<string, MotionPurpose>>;
      readonly solverBones: readonly BoneNode[];
      readonly roots: readonly EntityId[];
      readonly animations: Readonly<Record<string, AnimationClip>>;
      readonly expressionSpecsByClipId: Readonly<Record<string, readonly LocatedExpression[]>>;
    }>
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly AssetDiagnostic[];
    }>;

const readMotionTiming = (
  motion: TypedMotion,
  location: Location,
  diagnostics: AssetDiagnostic[],
): MotionTiming | null => {
  const durationExact = exactValue(motion.duration);
  const fpsExact = exactValue(motion.fps);
  const duration = canonicalNumber(
    motion.duration,
    'second',
    NUMBER_BOUNDARY,
    location,
    diagnostics,
  );
  const fps = canonicalNumber(motion.fps, 'plain', MOTION_FPS_BOUNDARY, location, diagnostics);
  const restRelative =
    motion.restRelative?.kind === 'boolean' &&
    motion.restRelative.type === 'bool' &&
    motion.restRelative.value === true;
  if (duration === null || fps === null || duration <= 0 || !restRelative) {
    if (duration !== null && duration <= 0)
      addIssue(
        diagnostics,
        location,
        'asset.motion-duration',
        'Motion duration must be strictly positive.',
      );
    if (motion.restRelative?.value !== true)
      addIssue(
        diagnostics,
        location,
        'asset.motion-space',
        'Canonical rig motion must be rest-space relative.',
      );
    return null;
  }
  if (motion.loop !== 'once' && motion.loop !== 'loop' && motion.loop !== 'hold_on_last_frame') {
    addIssue(
      diagnostics,
      location,
      'asset.motion-loop',
      'Motion loop must be once, loop, or hold_on_last_frame.',
    );
    return null;
  }
  if (durationExact === null || fpsExact === null || !withinFrameBudget(durationExact, fpsExact)) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${ASSET_BUDGET.motionFrames} frames.`,
    );
    return null;
  }
  return { duration, durationExact, fps, loop: motion.loop };
};

const buildStaticMotionClip = (
  motion: TypedMotion,
  clipId: string,
  timing: MotionTiming,
  location: Location,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
  initialDiagnostics: number,
): AnimationClip | null => {
  const channels = lowerStaticChannels(
    motion,
    timing,
    location,
    semanticToId,
    seenIds,
    diagnostics,
  );
  if (!channels || diagnostics.length !== initialDiagnostics) return null;
  const cues = normalizeMotionCues(motion.cues);
  return freeze({
    id: clipId,
    name: motion.symbol.name,
    durationSeconds: timing.duration,
    fps: timing.fps,
    loop: timing.loop,
    channels: freeze(Object.fromEntries(channels.map((c) => [c.id, c]))),
    triggers: freeze({}),
    ...(cues.length > 0 ? { cues: freeze(cues) } : {}),
  });
};

const lowerSingleMotion = (
  ir: InstantiatedAssetIr,
  bones: readonly BoneNode[],
  motion: InstantiatedAssetIr['motions'][number],
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
  expressionSpecsByClipId: Record<string, readonly LocatedExpression[]>,
): AnimationClip | null => {
  const initialDiagnostics = diagnostics.length;
  const location: Location = { path: motion.sourcePath, span: motion.span };
  const sym = motion.symbol;
  if (
    typeof sym.key !== 'string' ||
    !sym.key ||
    typeof sym.name !== 'string' ||
    !sym.name ||
    sym.kind !== 'motion'
  ) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-symbol',
      'Motion output requires a complete nominal symbol identity.',
    );
    return null;
  }
  const clipId = hashId('clip', sym.key);
  if (!registerId(seenIds, clipId, sym.key, location, 'clip', diagnostics)) return null;
  const timing = readMotionTiming(motion, location, diagnostics);
  if (timing === null) return null;
  const exprSpecs = lowerMotionExpressions(motion, timing.duration, location, diagnostics);
  if (exprSpecs.length > 0) expressionSpecsByClipId[clipId] = exprSpecs;
  const clip = shouldUseMotionBake(motion)
    ? bakeMotion(ir, bones, motion, location, clipId, timing, semanticToId, seenIds, diagnostics)
    : buildStaticMotionClip(
        motion,
        clipId,
        timing,
        location,
        semanticToId,
        seenIds,
        diagnostics,
        initialDiagnostics,
      );
  if (diagnostics.length !== initialDiagnostics || clip === null) return null;
  try {
    return retargetHumanoidClip(clip, bones);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    addIssue(diagnostics, location, 'asset.canonical-lowering', error.message);
    return null;
  }
};

const failedRig = (diagnostics: AssetDiagnostic[]): CanonicalRigLoweringResult =>
  deepFreeze({
    ok: false,
    diagnostics: [...diagnostics].sort(compareDiagnostics),
  });

export const lowerAssetRigAndMotions = (ir: InstantiatedAssetIr): CanonicalRigLoweringResult => {
  const diagnostics: AssetDiagnostic[] = [];
  try {
    const plan = lowerBones(ir.bones, diagnostics);
    if (plan === null) return deepFreeze({ ok: false, diagnostics });
    const solverBones = plan.bones.map((b) => ({
      ...b,
      ...jointBinding(plan.index.byId.get(b.id)!),
    }));
    const seenIds = new Map<string, string>();
    const clips: AnimationClip[] = [];
    const motionPurposes: Record<string, MotionPurpose> = Object.create(null);
    const expressionSpecsByClipId: Record<string, readonly LocatedExpression[]> =
      Object.create(null);
    for (const motion of [...ir.motions].sort((a, b) => compareText(a.symbol.key, b.symbol.key))) {
      const clip = lowerSingleMotion(
        ir,
        solverBones,
        motion,
        plan.index.semanticToId,
        seenIds,
        diagnostics,
        expressionSpecsByClipId,
      );
      if (!clip) continue;
      if (motion.purpose) motionPurposes[clip.id] = motion.purpose;
      clips.push(clip);
    }
    if (diagnostics.length > 0) return failedRig(diagnostics);
    const entries = clips.sort((a, b) => compareText(a.id, b.id)).map((c) => [c.id, c] as const);
    return deepFreeze({
      ok: true,
      boneIndex: plan.index,
      bones: plan.bones,
      solverBones,
      roots: plan.roots,
      animations: Object.fromEntries(entries),
      motionPurposes,
      expressionSpecsByClipId,
    });
  } catch {
    const first = ir.bones[0];
    if (first !== undefined) {
      addIssue(
        diagnostics,
        { path: first.sourcePath, span: first.span },
        'asset.canonical-lowering',
        'Canonical rig lowering failed closed.',
      );
    }
    return failedRig(diagnostics);
  }
};
