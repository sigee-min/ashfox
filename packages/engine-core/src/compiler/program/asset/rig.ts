import { compareText } from '@ashfox/internal-contracts';
import { bakeClipWithFootLockSpecs } from '../../../animation/bake';
import type {
  BakedChannel,
  BakedClip,
  BakedKey,
  JointChannelKind,
  LayerSpec,
  PoseKeyframe,
  Quat,
  RigJoint,
  TransformKeyframe as BakeKey,
} from '../../../animation/contract';
import { hasLargeEulerStep } from '../../../animation/layerSample';
import {
  animationClipToBakedClip,
  quaternionToEulerXyzDegrees,
} from '../../../animation/numericChannel';
import {
  conjugateQuat,
  IDENTITY_QUAT,
  mulQuat,
  normalizeQuat,
  quatAngleDeg,
  quatFromEulerXyzDeg,
} from '../../../animation/quat';
import {
  evaluateFootLockGates,
  IkConstraintError,
  type FootLockGateSpec,
} from '../../../animation/footLock';
import {
  buildRigJointIndex,
  computeRestWorldTransforms,
  type ClipSpec,
  type RigSpec,
} from '../../../animation/rigIndex';
import { bindRetarget } from '../../../animation/retarget';
import { MotionBakeBudgetError } from '../../../animation/schedule';
import { MotionTimingError } from '../../../animation/timing';
import { deepFreeze, freeze } from '../../../immutable';
import type { EntityId, Vec3 } from '../../../model/identity';
import { jointBinding } from '../../../model/joint';
import type {
  AnimationClip,
  AnimationLoopMode,
  TransformChannel,
  TransformKeyframe,
} from '../../../model/motion';
import { sealCanonicalBoneFrame, type BoneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import {
  CHANNEL_UNITS,
  compareDiagnostics,
  fractionToFloat,
  lowerAssetFrameToBoneTransform,
  motionId,
  nullRecord,
  type AssetExactFrame,
  type InstantiatedAssetIr,
  type MotionIdKind,
  type TypedAssetHir,
  type TypedMotion,
  type TypedMotionTrack,
  type TypedRigContract,
  type TypedSkeleton,
} from './ir';
import {
  lowerExpressionSchedule,
  pushRigDiagnostic as addIssue,
  type ExpressionLocation as Location,
  type LocatedExpression,
} from './rigExpression';
import {
  NUMBER_BOUNDARY,
  readExactScalar,
  type AssetNumberValue,
  type AssetVectorValue,
  type CanonicalBoundary,
} from './value';

// ── Shared canonical lowering helpers ────────────────────────────────────────────────────────

interface RigMotionCtx {
  readonly retarget?: ReturnType<typeof bindRetarget>;
  readonly referenceLengths?: Readonly<Record<string, number>>;
  readonly limbs: TypedRigContract['ikLimbs'];
  readonly bakeRig: () => RigSpec;
  readonly seenIds: Map<string, string>;
  readonly diagnostics: AssetDiagnostic[];
  readonly loc: Location;
}

interface MotionTiming {
  readonly duration: number;
  readonly fps: number;
  readonly loop: AnimationLoopMode;
}

const canonicalNumber = (
  value: AssetNumberValue,
  unit: 'plain' | 'unit' | 'second' | 'degree' | 'ratio',
  boundary: CanonicalBoundary,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): number | null =>
  readExactScalar(
    value,
    unit,
    boundary,
    loc.span,
    'asset.canonical-number',
    `Canonical output requires an exact ${unit} number.`,
    (code, msg) => addIssue(diagnostics, loc, code, msg),
  );

const claimId = (
  c: RigMotionCtx,
  kind: MotionIdKind,
  owner: string,
  loc: Location = c.loc,
): string | null => {
  const id = motionId(kind, owner);
  const prev = c.seenIds.get(id);
  if (prev === undefined) {
    c.seenIds.set(id, owner);
    return id;
  }
  addIssue(
    c.diagnostics,
    loc,
    prev === owner ? `asset.duplicate-${kind}-id` : `asset.${kind}-id-collision`,
    prev === owner
      ? `Duplicate ${kind} identifier "${id}".`
      : `Hash collision for ${kind} identifier "${id}".`,
  );
  return null;
};

const beginChannel = (
  c: RigMotionCtx,
  symbolKey: string,
  targetNodeId: string,
  property: JointChannelKind,
  loc: Location,
) => {
  const owner = `${symbolKey}\u0000${targetNodeId}\u0000${property}`;
  const id = claimId(c, 'channel', owner, loc);
  if (!id) return null;
  return {
    keyId: (i: number, keyLoc = loc) => claimId(c, 'key', `${owner}\u0000${i}`, keyLoc),
    finish: (keys: TransformKeyframe[]): TransformChannel => ({
      id,
      targetNodeId,
      property,
      keys,
    }),
  };
};

const readCanonicalVec3 = (
  raw: AssetVectorValue,
  property: JointChannelKind,
  loc: Location,
  diagnostics: AssetDiagnostic[],
  checkPositiveScale = false,
): Vec3 | null => {
  const unit = CHANNEL_UNITS[property];
  const [x, y, z] = raw.values.map((v) =>
    canonicalNumber(v, unit, NUMBER_BOUNDARY, loc, diagnostics),
  );
  if (x === null || y === null || z === null) return null;
  if (checkPositiveScale && property === 'scale' && (x <= 0 || y <= 0 || z <= 0)) {
    addIssue(
      diagnostics,
      loc,
      'asset.motion-scale',
      'Motion scale keys require strictly positive ratio components.',
    );
    return null;
  }
  return [x, y, z];
};

const toVec3 = (
  v: AssetVectorValue,
  property: JointChannelKind,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): Vec3 => readCanonicalVec3(v, property, loc, diagnostics) ?? [0, 0, 0];

// ── Bone lowering ────────────────────────────────────────────────────────────────────────────

const lowerBones = (
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  binds: InstantiatedAssetIr['binds'],
  boneLayouts: ReadonlyMap<string, AssetExactFrame>,
  rigPath: string,
  diagnostics: AssetDiagnostic[],
  shared: boolean,
) => {
  const lowered: BoneNode[] = [];
  const ids = Object.keys(rig.joints).sort(compareText);
  for (const id of ids) {
    const joint = rig.joints[id]!;
    const layout = boneLayouts.get(id);
    if (!layout) {
      addIssue(
        diagnostics,
        { path: rigPath, span: joint.span },
        'asset.invalid-rest-frame',
        `Bone "${id}" has an invalid parent-relative rest frame.`,
      );
      continue;
    }
    const transform = lowerAssetFrameToBoneTransform(layout);
    if (!transform) {
      addIssue(
        diagnostics,
        { path: rigPath, span: joint.span },
        'asset.invalid-rest-frame',
        `Bone "${id}" has no canonical transform.`,
      );
      continue;
    }
    const f = binds[id]!;
    const parentId =
      joint.parent !== null && rig.joints[joint.parent] !== undefined ? joint.parent : null;
    const node: BoneNode = {
      id: id as EntityId,
      kind: 'bone',
      ...jointBinding(joint),
      ...(shared && { motionChannels: [...joint.channels].sort(compareText) }),
      ...(parentId === null && rig.masks.length && { masks: rig.masks }),
      ...(joint.limits && { limits: joint.limits }),
      name: id,
      parentId: parentId as EntityId | null,
      transform,
      visible: true,
      canonicalFrame: freeze({
        origin: [...transform.pivot],
        xAxis: [...f.xAxis],
        yAxis: [...f.yAxis],
        zAxis: [...f.zAxis],
        determinant: f.determinant,
        rotation: [...transform.rotation],
      }),
    };
    sealCanonicalBoneFrame(node);
    lowered.push(node);
  }
  let prepared: RigSpec | undefined;
  const bakeRig = (): RigSpec => {
    if (prepared) return prepared;
    const nodes = new Map<string, BoneNode>(lowered.map((node) => [node.id, node]));
    const joints = ids.map((id) => buildRigJoint(id, rig.joints[id]!, nodes));
    const index = buildRigJointIndex(joints);
    prepared = {
      ...index,
      joints,
      chains: rig.chains,
      restWorld: computeRestWorldTransforms(index),
    };
    return prepared;
  };
  return {
    bones: lowered,
    roots: lowered.filter((b) => b.parentId === null).map((b) => b.id),
    bakeRig,
  };
};

// ── Static channel lowering ──────────────────────────────────────────────────────────────────

const lowerStaticChannel = (
  c: RigMotionCtx,
  channel: TypedMotionTrack,
  symbolKey: string,
): TransformChannel | null => {
  const ch = beginChannel(c, symbolKey, channel.target, channel.property, {
    path: c.loc.path,
    span: channel.span,
  });
  if (!ch) return null;
  const keys: TransformKeyframe[] = [];
  let previousTime = -Infinity;
  for (let i = 0; i < channel.keyframes.length; i += 1) {
    const key = channel.keyframes[i]!;
    const kloc: Location = { path: c.loc.path, span: key.span };
    const time = canonicalNumber(key.time, 'second', NUMBER_BOUNDARY, kloc, c.diagnostics);
    const value = readCanonicalVec3(key.value, channel.property, kloc, c.diagnostics, true);
    if (time === null || !value) continue;
    if (time <= previousTime)
      addIssue(
        c.diagnostics,
        kloc,
        'asset.motion-key-precision',
        'Motion key times cannot collapse at the canonical numeric boundary.',
      );
    previousTime = time;
    const keyId = ch.keyId(i, kloc);
    if (keyId)
      keys.push({
        id: keyId,
        timeSeconds: time,
        value,
        interpolation: key.curve.kind === 'step' ? 'step' : 'linear',
      });
  }
  return ch.finish(keys);
};

// ── Motion baking ────────────────────────────────────────────────────────────────────────────

const round4 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(4)));
const round6 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

const toLayerSpec = (
  id: string,
  mode: LayerSpec['mode'],
  layer: Pick<TypedMotion, 'tracks' | 'waves' | 'poseKeys'>,
  loc: Location,
  diagnostics: AssetDiagnostic[],
  extra?: Partial<LayerSpec>,
): LayerSpec => ({
  id,
  mode,
  ...extra,
  tracks: layer.tracks.map((ch) => ({
    jointId: ch.target,
    property: ch.property,
    keys: ch.keyframes.map((k): BakeKey => ({
      time: canonicalNumber(k.time, 'second', NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
      value: toVec3(k.value, ch.property, loc, diagnostics),
      curve: k.curve,
    })),
  })),
  waves: layer.waves.map((w) => ({
    jointId: w.target,
    property: w.property,
    axis: w.axis,
    spec: w.spec,
    scale: w.scale,
  })),
  poseKeys: layer.poseKeys.map((pk): PoseKeyframe => ({
    time: canonicalNumber(pk.time, 'second', NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
    poseId: pk.poseId,
    curve: pk.curve,
  })),
});

const buildRigJoint = (
  id: string,
  joint: TypedRigContract['joints'][string],
  nodeById: ReadonlyMap<string, BoneNode>,
): RigJoint => {
  const node = nodeById.get(id);
  const parentNode = node?.parentId ? nodeById.get(node.parentId) : undefined;
  const [p, pp] = [node?.transform.pivot ?? [0, 0, 0], parentNode?.transform.pivot ?? [0, 0, 0]];
  return {
    id,
    parentId: joint.parent,
    ...jointBinding(joint),
    channels: joint.channels.length ? joint.channels : ['rotation', 'scale'],
    restPosition: [p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]],
    restRotation: quatFromEulerXyzDeg(node?.transform.rotation ?? [0, 0, 0]),
    restScale: node?.transform.scale ?? [1, 1, 1],
    ...(joint.mirror ? { mirror: joint.mirror } : {}),
    ...(joint.limits ? { limits: joint.limits } : {}),
  };
};

const motionIkLimbs = (
  c: RigMotionCtx,
  motion: TypedMotion,
  duration: number,
): ClipSpec['ikLimbs'] => {
  const toPhase = (s: number) => (duration > 0 ? s / duration : 0);
  const active = new Map<string, TypedMotion['iks'][number] | undefined>();
  for (const layer of motion.layers)
    for (const foot of layer.gait?.feet ?? []) active.set(foot.limb, undefined);
  for (const ik of motion.iks) active.set(ik.limb, ik);
  return Object.values(c.limbs)
    .filter((ik) => active.has(ik.id))
    .map((ik) => {
      const footLockWindows = active.get(ik.id)?.footLocks.map((w) => ({
        start: toPhase(w.start),
        end: toPhase(w.end),
      }));
      return {
        id: ik.id,
        referenceLength: c.referenceLengths?.[ik.id],
        chain: ik.chain,
        endEffectorId: ik.endEffector,
        pole: ik.pole,
        ...(ik.ground !== null ? { ground: ik.ground } : {}),
        ...(footLockWindows ? { footLockWindows } : {}),
      };
    });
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
  property: JointChannelKind,
  k: BakedKey,
  joint: RigJoint,
  invRest: Quat,
): TransformKeyframe => {
  if (property === 'rotation') {
    const rel = normalizeQuat(mulQuat(invRest, k.value as Quat));
    const [rx, ry, rz] = quaternionToEulerXyzDegrees(rel);
    return {
      id: keyId,
      timeSeconds: k.time,
      value: [round4(rx), round4(ry), round4(rz)],
      quaternion: [round6(rel[0]), round6(rel[1]), round6(rel[2]), round6(rel[3])],
      interpolation: k.interpolation,
    };
  }
  const v = k.value as Vec3;
  const axis = (i: 0 | 1 | 2) =>
    round6(
      property === 'position'
        ? v[i] - joint.restPosition[i]
        : Math.max(1e-4, Math.abs(joint.restScale[i]) > 1e-6 ? v[i] / joint.restScale[i] : v[i]),
    );
  return {
    id: keyId,
    timeSeconds: k.time,
    value: [axis(0), axis(1), axis(2)],
    interpolation: k.interpolation,
  };
};

const channelNeedsBake = (ch: TypedMotionTrack): boolean => {
  if (ch.property === 'position') return true;
  if (ch.keyframes.some((k) => k.curve.kind !== 'linear' && k.curve.kind !== 'step')) return true;
  if (ch.keyframes.length === 0) return false;
  const mode = ch.keyframes[0]!.curve.kind;
  if (ch.keyframes.some((k) => k.curve.kind !== mode)) return true;
  if (ch.property !== 'rotation' || mode === 'step') return false;
  const scratch: AssetDiagnostic[] = [];
  return hasLargeEulerStep(
    ch.keyframes.map((k) => ({
      value: toVec3(k.value, 'rotation', { path: '', span: ch.span }, scratch),
    })),
  );
};

const shouldUseMotionBake = (m: TypedMotion): boolean =>
  !!m.source ||
  m.layers.length > 0 ||
  m.waves.length > 0 ||
  m.poseKeys.length > 0 ||
  m.iks.length > 0 ||
  m.secondaries.length > 0 ||
  Boolean(
    m.combat.squashes?.length ||
    m.combat.smears?.length ||
    m.combat.hitstops?.length ||
    m.combat.recoils?.length,
  ) ||
  m.tracks.some(channelNeedsBake);

const makeClip = (
  id: string,
  motion: TypedMotion,
  timing: MotionTiming,
  channels: readonly TransformChannel[],
  cues: NonNullable<AnimationClip['cues']>,
  travel?: AnimationClip['travel'],
): AnimationClip => ({
  id,
  name: motion.symbol.name,
  ...(motion.purpose && { purpose: motion.purpose }),
  durationSeconds: timing.duration,
  fps: timing.fps,
  loop: timing.loop,
  channels: Object.fromEntries(channels.map((c) => [c.id, c])),
  ...(cues.length > 0 ? { cues } : {}),
  ...(travel && { travel }),
});

const lowerBakedChannel = (
  c: RigMotionCtx,
  ch: BakedChannel,
  joint: RigJoint,
  symbolKey: string,
): TransformChannel | null => {
  if (ch.keys.length === 0) return null;
  const reg = beginChannel(c, symbolKey, ch.jointId, ch.property, c.loc);
  if (!reg) return null;
  const invRest = conjugateQuat(joint.restRotation);
  const keys: TransformKeyframe[] = [];
  for (let i = 0; i < ch.keys.length; i += 1) {
    const k = ch.keys[i]!;
    if (i > 0 && k.time <= ch.keys[i - 1]!.time) continue;
    const keyId = reg.keyId(i);
    if (keyId) keys.push(lowerBakedKey(keyId, ch.property, k, joint, invRest));
  }
  return keys.length ? reg.finish(keys) : null;
};

const handleBakeError = (c: RigMotionCtx, error: unknown): null => {
  if (error instanceof IkConstraintError) {
    addIssue(c.diagnostics, c.loc, error.code, error.message);
    return null;
  }
  if (error instanceof RangeError) {
    addIssue(c.diagnostics, c.loc, 'asset.invalid-travel', error.message);
    return null;
  }
  if (error instanceof MotionBakeBudgetError) {
    addIssue(c.diagnostics, c.loc, 'asset.motion-joint-sample-limit', error.message);
    return null;
  }
  if (!(error instanceof MotionTimingError)) throw error;
  addIssue(c.diagnostics, c.loc, 'asset.motion-key-precision', error.message);
  return null;
};

const lowerClipKeyValue = (
  property: JointChannelKind,
  k: TransformKeyframe,
  joint: RigJoint | undefined,
): Vec3 | Quat => {
  if (property === 'rotation') {
    return mulQuat(
      joint?.restRotation ?? IDENTITY_QUAT,
      k.quaternion ?? quatFromEulerXyzDeg(k.value),
    );
  }
  if (property === 'position') {
    const restPos = joint?.restPosition ?? [0, 0, 0];
    return [restPos[0] + k.value[0], restPos[1] + k.value[1], restPos[2] + k.value[2]];
  }
  const restScale = joint?.restScale ?? [1, 1, 1];
  return [restScale[0] * k.value[0], restScale[1] * k.value[1], restScale[2] * k.value[2]];
};

const handleLoweringError = (c: RigMotionCtx, error: unknown): null => {
  if (error instanceof IkConstraintError) {
    addIssue(c.diagnostics, c.loc, error.code, error.message);
    return null;
  }
  if (!(error instanceof Error)) throw error;
  addIssue(c.diagnostics, c.loc, 'asset.canonical-lowering', error.message);
  return null;
};

const finalizeMotionClip = (
  c: RigMotionCtx,
  motion: TypedMotion,
  clip: AnimationClip,
  initialDiagnostics: number,
  specs: readonly FootLockGateSpec[],
): AnimationClip | null => {
  try {
    const hasGait = motion.layers.some((l) => l.gait !== null && l.weight > 0);
    const finalClip = c.retarget?.(clip, motion.iks.length > 0 || hasGait) ?? clip;
    if (specs.length) verifyFinalFootLockGates(c, specs, finalClip);
    return c.diagnostics.length === initialDiagnostics ? finalClip : null;
  } catch (error) {
    return handleLoweringError(c, error);
  }
};

const bakeMotion = (
  c: RigMotionCtx,
  motion: TypedMotion,
  clipId: string,
  timing: MotionTiming,
): {
  readonly clip: AnimationClip | null;
  readonly specs: readonly FootLockGateSpec[];
} => {
  const rig = c.bakeRig();
  const layers: LayerSpec[] = [
    ...(motion.tracks.length || motion.waves.length || motion.poseKeys.length
      ? [toLayerSpec('base', 'base', motion, c.loc, c.diagnostics)]
      : []),
    ...motion.layers.map((layer) =>
      toLayerSpec(layer.id, layer.mode, layer, c.loc, c.diagnostics, {
        weight: layer.weight,
        ...(layer.mask ? { mask: layer.mask } : {}),
        ...(layer.mirrorMode ? { mirrorMode: layer.mirrorMode } : {}),
        ...(layer.gait ? { gait: layer.gait } : {}),
      }),
    ),
  ];
  const clipSpec: ClipSpec = {
    id: clipId,
    name: motion.symbol.name,
    duration: timing.duration,
    fps: timing.fps,
    loop: timing.loop === 'loop' ? 'loop' : 'once',
    rig,
    ikLimbs: motionIkLimbs(c, motion, timing.duration),
    source: motion.source,
    layers,
    poses: motion.poses.map((p) => {
      const joints: Record<string, { position?: Vec3; rotationDeg?: Vec3; scale?: Vec3 }> = {};
      for (const e of p.entries)
        (joints[e.target] ??= {})[e.property === 'rotation' ? 'rotationDeg' : e.property] = toVec3(
          e.value,
          e.property,
          c.loc,
          c.diagnostics,
        );
      return { id: p.id, joints };
    }),
    secondaries: motion.secondaries,
    combat: motion.combat,
    cues: motion.cues,
  };
  let baked: BakedClip;
  let footLockSpecs: readonly FootLockGateSpec[];
  try {
    ({ baked, footLockSpecs } = bakeClipWithFootLockSpecs(clipSpec));
  } catch (error) {
    return { clip: handleBakeError(c, error), specs: [] };
  }
  const authored = new Set(motion.tracks.map((t) => `${t.target}:${t.property}`));
  const channels: TransformChannel[] = [];
  for (const ch of baked.channels) {
    const joint = rig.byId.get(ch.jointId);
    if (
      !joint ||
      (!authored.has(`${ch.jointId}:${ch.property}`) && !hasChannelDeviation(ch, joint))
    )
      continue;
    const lowered = lowerBakedChannel(c, ch, joint, motion.symbol.key);
    if (lowered) channels.push(lowered);
  }
  return {
    clip: makeClip(
      clipId,
      motion,
      timing,
      channels.sort((a, b) => compareText(a.id, b.id)),
      baked.cues,
      baked.travel,
    ),
    specs: footLockSpecs,
  };
};

// ── Top-level rig & motion lowering ──────────────────────────────────────────────────────────

type CanonicalRigLoweringResult =
  | Readonly<{
      ok: true;
      bones: readonly BoneNode[];
      roots: readonly EntityId[];
      animations: Readonly<Record<string, AnimationClip>>;
      expressionSpecsByClipId: Readonly<Record<string, readonly LocatedExpression[]>>;
    }>
  | Readonly<{ ok: false; diagnostics: readonly AssetDiagnostic[] }>;

const verifyFinalFootLockGates = (
  c: RigMotionCtx,
  specs: readonly FootLockGateSpec[],
  clip: AnimationClip,
): void => {
  const rig = c.bakeRig();
  const bakedClip = animationClipToBakedClip(clip, (ch, k) =>
    lowerClipKeyValue(ch.property, k, rig.byId.get(ch.targetNodeId)),
  );
  for (const failure of evaluateFootLockGates(bakedClip, rig, specs)) {
    addIssue(c.diagnostics, c.loc, 'asset.motion-ik-gate', failure);
  }
};

const lowerStaticMotion = (
  c: RigMotionCtx,
  motion: TypedMotion,
  clipId: string,
  timing: MotionTiming,
  initialDiagnostics: number,
): AnimationClip | null => {
  if (motion.tracks.length === 0 && !motion.expressions?.length) {
    addIssue(
      c.diagnostics,
      c.loc,
      'asset.motion-channels',
      'A motion requires at least one channel.',
    );
    return null;
  }
  const byId = new Map<string, TransformChannel>();
  for (const ch of motion.tracks) {
    const lowered = lowerStaticChannel(c, ch, motion.symbol.key);
    if (lowered) byId.set(lowered.id, lowered);
  }
  return c.diagnostics.length === initialDiagnostics
    ? makeClip(
        clipId,
        motion,
        timing,
        [...byId.values()].sort((a, b) => compareText(a.id, b.id)),
        motion.cues,
      )
    : null;
};

const lowerSingleMotion = (
  c: RigMotionCtx,
  motion: InstantiatedAssetIr['motions'][number],
  expressionSpecsByClipId: Record<string, readonly LocatedExpression[]>,
): AnimationClip | null => {
  const initialDiagnostics = c.diagnostics.length;
  const clipId = claimId(c, 'clip', motion.symbol.key);
  if (!clipId) return null;
  const duration = canonicalNumber(
    motion.duration,
    'second',
    NUMBER_BOUNDARY,
    c.loc,
    c.diagnostics,
  );
  if (duration === null) return null;
  const timing: MotionTiming = {
    duration,
    fps: Number(motion.fps.value.numerator),
    loop: motion.loop,
  };
  const exprSpecs: LocatedExpression[] = [];
  for (const exp of motion.expressions ?? []) {
    const spec = lowerExpressionSchedule(
      exp,
      duration,
      c.loc,
      (v, loc) => canonicalNumber(v, 'second', NUMBER_BOUNDARY, loc, c.diagnostics),
      c.diagnostics,
    );
    if (spec.entries.length) exprSpecs.push({ ...spec, path: c.loc.path, span: exp.span });
  }
  if (exprSpecs.length > 0) expressionSpecsByClipId[clipId] = exprSpecs;
  const { clip, specs } = shouldUseMotionBake(motion)
    ? bakeMotion(c, motion, clipId, timing)
    : {
        clip: lowerStaticMotion(c, motion, clipId, timing, initialDiagnostics),
        specs: [],
      };
  if (c.diagnostics.length !== initialDiagnostics || !clip) return null;
  return finalizeMotionClip(c, motion, clip, initialDiagnostics, specs);
};

export const lowerAssetRigAndMotions = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
): CanonicalRigLoweringResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const failed = (): CanonicalRigLoweringResult =>
    deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  const skeleton = hir.skeletons[ir.skeleton.key]!;
  const rig = skeleton.rig;
  const rigPath = hir.modules[rig.symbol.modulePath]?.path ?? hir.rootPath;
  try {
    const plan = lowerBones(
      rig,
      skeleton,
      ir.binds,
      ir.boneLayouts,
      rigPath,
      diagnostics,
      ir.motions.some((m) => m.motionSet),
    );
    const reference = skeleton.reference && hir.skeletons[skeleton.reference.key];
    const offset = (frame: AssetExactFrame): Vec3 => [
      fractionToFloat(frame.origin[0]),
      fractionToFloat(frame.origin[1]),
      fractionToFloat(frame.origin[2]),
    ];
    if (
      reference &&
      (reference.rig.symbol.key !== rig.symbol.key ||
        reference.reference ||
        plan.bones.some((b) => !reference.binds[b.id]))
    )
      throw new Error(
        'Retargeting requires an independent reference skeleton covering the same rig.',
      );
    const retarget =
      reference &&
      bindRetarget(
        plan.bones.map(({ id, limb, role }) => ({
          id,
          limb,
          role,
          offset: offset(ir.binds[id]!),
          reference: offset(reference.binds[id]!),
        })),
        Object.values(rig.chains).map((chain) => chain.joints),
      );
    const referenceLengths = reference
      ? Object.fromEntries(
          Object.values(rig.ikLimbs).map((ik) => [
            ik.id,
            Math.hypot(...offset(reference.binds[ik.chain[1]]!)) +
              Math.hypot(...offset(reference.binds[ik.endEffector]!)),
          ]),
        )
      : undefined;
    const seenIds = new Map<string, string>();
    const clips: AnimationClip[] = [];
    const byClip = nullRecord<string[]>();
    for (const [action, id] of Object.entries(ir.actions)) (byClip[id] ??= []).push(action);
    const expressionSpecsByClipId: Record<string, readonly LocatedExpression[]> =
      Object.create(null);
    for (const motion of [...ir.motions].sort((a, b) => compareText(a.symbol.key, b.symbol.key))) {
      const clip = lowerSingleMotion(
        {
          bakeRig: plan.bakeRig,
          limbs: rig.ikLimbs,
          referenceLengths,
          retarget,
          seenIds,
          diagnostics,
          loc: { path: motion.sourcePath, span: motion.span },
        },
        motion,
        expressionSpecsByClipId,
      );
      if (!clip) continue;
      clips.push({
        ...clip,
        ...(motion.motionSet && { motionSet: motion.motionSet }),
        actions: byClip[clip.id]!,
      });
    }
    if (diagnostics.length > 0) return failed();
    return deepFreeze({
      ok: true,
      bones: plan.bones,
      roots: plan.roots,
      animations: Object.fromEntries(
        clips.sort((a, b) => compareText(a.id, b.id)).map((c) => [c.id, c] as const),
      ),
      expressionSpecsByClipId,
    });
  } catch (error) {
    const firstId = Object.keys(rig.joints).sort(compareText)[0];
    const firstJoint = firstId ? rig.joints[firstId] : undefined;
    if (firstJoint)
      addIssue(
        diagnostics,
        { path: rigPath, span: firstJoint.span },
        error instanceof IkConstraintError ? error.code : 'asset.canonical-lowering',
        error instanceof Error && error.message
          ? error.message
          : 'Canonical rig lowering failed closed.',
      );
    return failed();
  }
};
