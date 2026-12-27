import { compareText } from '@ashfox/internal-contracts';
import { bakeClip } from '../../../animation/bake';
import type {
  BakedChannel,
  BakedClip,
  BakedKey,
  ClipSpec,
  JointChannelKind,
  IkLimbSpec,
  LayerSpec,
  PoseKeyframe,
  Quat,
  RigJoint,
  RigSpec,
  TransformKeyframe as BakeKey,
} from '../../../animation/contract';
import { resolveGaitContactSchedule } from '../../../animation/gait';
import { deriveGaitRigMetrics } from '../../../animation/layers';
import { hasLargeEulerStep } from '../../../animation/layerSample';
import {
  conjugateQuat,
  IDENTITY_QUAT,
  mulQuat,
  normalizeQuat,
  quatAngleDeg,
  quatFromEulerXyzDeg,
} from '../../../animation/quat';
import { IkConstraintError } from '../../../animation/ik';
import { buildRigJointIndex, computeWorldTransforms } from '../../../animation/rigIndex';
import { evaluateFootLockGates, type FootLockGateSpec } from '../../../audit/model/motionGates';
import { bindRetarget } from '../../../animation/retarget';
import { MotionBakeBudgetError } from '../../../animation/schedule';
import { MotionTimingError } from '../../../animation/timing';
import { deepFreeze, freeze } from '../../../immutable';
import type { EntityId, Vec3 } from '../../../model/identity';
import { jointBinding } from '../../../model/joint';
import {
  TRANSFORM_CHANNELS,
  type AnimationClip,
  type AnimationLoopMode,
  type MotionPurpose,
  type TransformChannel,
  type TransformChannelProperty,
  type TransformKeyframe,
} from '../../../model/motion';
import { sealCanonicalBoneFrame, type BoneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { sha256Digest } from '../../../provenance/digest';
import {
  ASSET_BUDGET,
  compareDiagnostics,
  exactCompare,
  fractionToFloat,
  lowerAssetFrameToBoneTransform,
  nullRecord,
  type AssetExactFrame,
  type InstantiatedAssetIr,
  type TypedAssetHir,
  type TypedMotion,
  type TypedMotionKey,
  type TypedMotionTrack,
  type TypedRigContract,
  type TypedSkeleton,
} from './ir';
import {
  lowerExpressionSchedule,
  type ExpressionLocation as Location,
  type LocatedExpression,
} from './rigExpression';
import {
  NUMBER_BOUNDARY,
  readExactScalar,
  type AssetExactNumber,
  type AssetNumberValue,
  type AssetVectorValue,
  type CanonicalBoundary,
} from './value';

// ── Shared canonical lowering helpers ────────────────────────────────────────────────────────

const MOTION_FPS_BOUNDARY: CanonicalBoundary = freeze({
  minimum: 1,
  maximum: ASSET_BUDGET.motionFps,
  integral: true,
});
const CHANNEL_UNITS = { position: 'unit', rotation: 'degree', scale: 'ratio' } as const;

interface RigMotionCtx {
  readonly retarget?: ReturnType<typeof bindRetarget>;
  readonly rig: TypedRigContract;
  readonly seenIds: Map<string, string>;
  readonly diagnostics: AssetDiagnostic[];
  readonly loc: Location;
}

interface MotionTiming {
  readonly duration: number;
  readonly durationExact: AssetExactNumber;
  readonly fps: number;
  readonly loop: AnimationLoopMode;
}

const addIssue = (
  diagnostics: AssetDiagnostic[],
  loc: Location,
  code: string,
  message: string,
): void => {
  if (diagnostics.length < ASSET_BUDGET.diagnostics)
    diagnostics.push(freeze({ severity: 'error', code, message, path: loc.path, span: loc.span }));
};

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

type MotionIdKind = 'clip' | 'channel' | 'key';
const motionId = (kind: MotionIdKind, owner: string) => `${kind}:${sha256Digest(owner)}`;

export type ActionRequirement = Readonly<{
  purpose: MotionPurpose;
  /** Qualified motion symbol key resolved in the author's import scope. */
  binding?: string;
}>;

/** Resolve before baking. Action aliases share one entry in the rig's sorted clip set. */
export const resolveMotionActions = (
  rig: string,
  required: 'static' | Readonly<Record<string, ActionRequirement>>,
  authored: TypedAssetHir['motions'],
) => {
  const actions = nullRecord<string>();
  const selected = new Map<string, TypedMotion>();
  const requests = required === 'static' ? [] : Object.entries(required);
  if (required !== 'static' && !requests.length)
    return {
      ok: false,
      code: 'asset.missing-action',
      message: 'Specify actions or static.',
    } as const;
  let clips: TypedMotion[] | undefined;
  for (const [action, { purpose, binding }] of requests) {
    const candidates =
      binding === undefined
        ? (clips ??= Object.values(authored)).filter((clip) => clip.purpose === purpose)
        : Object.hasOwn(authored, binding)
          ? [authored[binding]!]
          : [];
    const matches = candidates.filter((clip) => clip.rig.key === rig && clip.purpose === purpose);
    if (matches.length !== 1) {
      const reason = matches.length ? 'ambiguous' : candidates.length ? 'incompatible' : 'missing';
      return {
        ok: false,
        code: `asset.${reason}-action`,
        message: `Action "${action}" (${purpose}) is ${reason} on rig "${rig}".`,
      } as const;
    }
    const motion = matches[0]!;
    const id = motionId('clip', motion.symbol.key);
    actions[action] = id;
    selected.set(id, motion);
  }
  const clipIds = [...selected.keys()].sort(compareText);
  return deepFreeze({
    ok: true,
    rig,
    actions,
    clipIds,
    motions: clipIds.map((id) => selected.get(id)!),
  } as const);
};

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
      ...(property === 'rotation' ? { rotationSpace: 'bone' as const } : {}),
      keys,
    }),
  };
};

const keyVector = (
  key: TypedMotionKey,
  property: TransformChannelProperty,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): Vec3 | null => {
  const unit = CHANNEL_UNITS[property];
  const type = `vec3<${unit}>` as const;
  const raw: AssetVectorValue = key.value;
  if (
    !raw ||
    typeof raw !== 'object' ||
    raw.kind !== 'vector' ||
    raw.type !== type ||
    !Array.isArray(raw.values) ||
    raw.values.length !== 3
  ) {
    addIssue(
      diagnostics,
      loc,
      'asset.motion-value',
      `Motion ${property} keys require a three-component ${type} value.`,
    );
    return null;
  }
  const [x, y, z] = raw.values.map((v) =>
    canonicalNumber(v, unit, NUMBER_BOUNDARY, loc, diagnostics),
  );
  if (x === null || y === null || z === null) return null;
  if (property === 'scale' && (x <= 0 || y <= 0 || z <= 0)) {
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

// ── Bone lowering ────────────────────────────────────────────────────────────────────────────

const lowerBones = (
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  boneLayouts: ReadonlyMap<string, AssetExactFrame>,
  rigPath: string,
  diagnostics: AssetDiagnostic[],
) => {
  const lowered: BoneNode[] = [];
  for (const id of Object.keys(rig.joints).sort(compareText)) {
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
    const f = skeleton.binds[id]!;
    const parentId =
      joint.parent !== null && rig.joints[joint.parent] !== undefined ? joint.parent : null;
    const node: BoneNode = {
      id: id as EntityId,
      kind: 'bone',
      ...jointBinding(joint),
      ...(parentId === null && rig.masks.length && { masks: rig.masks }),
      ...(joint.limits && (joint.aimWeight || joint.limb === 'arm') && { limits: joint.limits }),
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
  return {
    bones: lowered,
    roots: lowered
      .filter((b) => b.parentId === null)
      .map((b) => b.id)
      .sort(compareText),
  };
};

// ── Static channel lowering ──────────────────────────────────────────────────────────────────

const lowerStaticChannel = (
  c: RigMotionCtx,
  channel: TypedMotionTrack,
  symbolKey: string,
  timing: MotionTiming,
): TransformChannel | null => {
  const loc: Location = { path: c.loc.path, span: channel.span };
  if (typeof channel.target !== 'string' || c.rig.joints[channel.target] === undefined) {
    addIssue(
      c.diagnostics,
      loc,
      'asset.motion-target-missing',
      `Motion channel targets missing semantic joint "${channel.target}".`,
    );
    return null;
  }
  if (!TRANSFORM_CHANNELS.includes(channel.property)) {
    addIssue(
      c.diagnostics,
      loc,
      'asset.motion-channel',
      'Canonical motion channels may only translate, rotate, or scale bones.',
    );
    return null;
  }
  const ch = beginChannel(c, symbolKey, channel.target, channel.property, loc);
  if (!ch) return null;
  if (!Array.isArray(channel.keyframes) || channel.keyframes.length === 0) {
    addIssue(
      c.diagnostics,
      loc,
      'asset.motion-keys',
      'Every canonical motion channel requires at least one key.',
    );
    return null;
  }
  const keys: TransformKeyframe[] = [];
  let previousExact: AssetExactNumber | null = null;
  let previousTime = -Infinity;
  for (let i = 0; i < channel.keyframes.length; i += 1) {
    const key = channel.keyframes[i]!;
    const kloc: Location = { path: c.loc.path, span: key.span };
    const timeExact = key.time.kind === 'number' ? key.time.value : null;
    const time = canonicalNumber(key.time, 'second', NUMBER_BOUNDARY, kloc, c.diagnostics);
    const value = keyVector(key, channel.property, kloc, c.diagnostics);
    if (!timeExact || time === null || !value) continue;
    const endCmp = exactCompare(timeExact, timing.durationExact);
    if (time < 0 || time > timing.duration || endCmp === null || endCmp > 0)
      addIssue(
        c.diagnostics,
        kloc,
        'asset.motion-key-range',
        'Motion key time must lie within the declared duration.',
      );
    if (previousExact !== null && exactCompare(previousExact, timeExact)! >= 0)
      addIssue(
        c.diagnostics,
        kloc,
        'asset.motion-key-order',
        'Motion key times must be strictly increasing.',
      );
    if (previousTime !== -Infinity && time <= previousTime)
      addIssue(
        c.diagnostics,
        kloc,
        'asset.motion-key-precision',
        'Motion key times cannot collapse at the canonical numeric boundary.',
      );
    previousExact = timeExact;
    previousTime = time;
    const keyId = ch.keyId(i, kloc);
    if (!keyId) continue;
    if (
      key.interpolation !== 'linear' &&
      key.interpolation !== 'step' &&
      key.interpolation !== 'catmullrom'
    )
      addIssue(
        c.diagnostics,
        kloc,
        'asset.motion-interpolation',
        'Motion key interpolation must be linear, step, or catmullrom.',
      );
    keys.push({ id: keyId, timeSeconds: time, value, interpolation: key.interpolation });
  }
  return ch.finish(keys);
};

// ── Motion baking ────────────────────────────────────────────────────────────────────────────

const round6 = (n: number): number => (Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(6)));

const quatToEulerDeg = (q: Quat): Vec3 => {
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
    const deg = (v * 180) / Math.PI;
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
  const [x, y, z] = val.values.map(
    (c) => canonicalNumber(c, unit, NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
  );
  return [x!, y!, z!];
};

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
      value: toVec3(k.value, CHANNEL_UNITS[ch.property], loc, diagnostics),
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

const attachGaitIkSchedules = (
  rigBase: RigSpec,
  motion: TypedMotion,
  duration: number,
): RigSpec => {
  const activeGaits = motion.layers.filter((l) => l.gait && l.weight > 0);
  if (activeGaits.length === 0) return rigBase;
  const gaitRig = deriveGaitRigMetrics(rigBase);
  const bindings = new Map<
    string,
    Pick<IkLimbSpec, 'footLockWindows' | 'groundVelocity' | 'yawRate'>
  >();
  const loop = motion.loop === 'loop';
  for (const layer of activeGaits) {
    const gait = layer.gait!;
    const schedule = resolveGaitContactSchedule(gait, duration, loop, gaitRig);
    for (const [id, footLockWindows] of Object.entries(schedule.windows)) {
      bindings.set(id, {
        footLockWindows,
        groundVelocity: schedule.groundVelocity,
        yawRate: schedule.yawRate,
      });
    }
  }
  return {
    ...rigBase,
    ikLimbs: (rigBase.ikLimbs ?? []).map((ik) => ({
      ...ik,
      ...bindings.get(ik.id),
    })),
  };
};

const buildRigSpec = (
  rig: TypedRigContract,
  bones: readonly BoneNode[],
  motion: TypedMotion,
  duration: number,
): RigSpec => {
  const nodeById = new Map(bones.map((b) => [b.id as string, b]));
  const toPhase = (s: number) => (duration > 0 ? s / duration : 0);
  const footLockMap = new Map(
    motion.iks.map((ik) => [
      ik.limb,
      ik.footLocks.map((w) => ({ start: toPhase(w.start), end: toPhase(w.end) })),
    ]),
  );
  const candidates = new Set(motion.iks.map((ik) => ik.limb));
  for (const layer of motion.layers)
    if (layer.gait) for (const foot of layer.gait.feet) candidates.add(foot.limb);
  const joints: RigJoint[] = Object.keys(rig.joints)
    .sort(compareText)
    .map((id): RigJoint => {
      const joint = rig.joints[id]!;
      const node = nodeById.get(id);
      const parentNode = node?.parentId ? nodeById.get(node.parentId) : undefined;
      const [p, pp] = [
        node?.transform.pivot ?? [0, 0, 0],
        parentNode?.transform.pivot ?? [0, 0, 0],
      ];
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
    });
  const baseIkLimbs = Object.values(rig.ikLimbs)
    .filter((ik) => candidates.has(ik.id))
    .map((ik) => ({
      id: ik.id,
      referenceLength: rig.referenceLengths?.[ik.id],
      chain: ik.chain,
      endEffectorId: ik.endEffector,
      pole: ik.pole,
      ...(ik.ground !== null ? { ground: ik.ground } : {}),
      ...(ik.mirror ? { mirror: ik.mirror } : {}),
      ...(footLockMap.has(ik.id) ? { footLockWindows: footLockMap.get(ik.id)! } : {}),
    }));
  return {
    joints,
    chains: Object.values(rig.chains).map((c) => ({
      id: c.id,
      joints: c.joints,
    })),
    ikLimbs: baseIkLimbs,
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
  property: JointChannelKind,
  k: BakedKey,
  joint: RigJoint,
  invRest: Quat,
): TransformKeyframe => {
  if (property === 'rotation') {
    const rel = normalizeQuat(mulQuat(invRest, k.value as Quat));
    return {
      id: keyId,
      timeSeconds: k.time,
      value: quatToEulerDeg(rel),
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
  const mode = ch.keyframes[0]!.interpolation;
  if (ch.keyframes.some((k) => k.interpolation !== mode)) return true;
  if (ch.property !== 'rotation' || mode === 'step') return false;
  const scratch: AssetDiagnostic[] = [];
  return hasLargeEulerStep(
    ch.keyframes.map((k) => ({
      value: toVec3(k.value, 'degree', { path: '', span: ch.span }, scratch),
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
  triggers: {},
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
  k: AnimationClip['channels'][string]['keys'][number],
  joint: RigJoint | undefined,
): Vec3 | Quat => {
  const v: Vec3 = [
    typeof k.value[0] === 'number' ? k.value[0] : 0,
    typeof k.value[1] === 'number' ? k.value[1] : 0,
    typeof k.value[2] === 'number' ? k.value[2] : 0,
  ];
  if (property === 'rotation') {
    return mulQuat(joint?.restRotation ?? IDENTITY_QUAT, k.quaternion ?? quatFromEulerXyzDeg(v));
  }
  if (property === 'position') {
    const restPos = joint?.restPosition ?? [0, 0, 0];
    return [restPos[0] + v[0], restPos[1] + v[1], restPos[2] + v[2]];
  }
  const restScale = joint?.restScale ?? [1, 1, 1];
  return [restScale[0] * v[0], restScale[1] * v[1], restScale[2] * v[2]];
};

const buildFootLockGateSpecs = (rigSpec: RigSpec): readonly FootLockGateSpec[] => {
  const rigIndex = buildRigJointIndex(rigSpec.joints);
  const restPose = Object.fromEntries(
    rigSpec.joints.map((j) => [
      j.id,
      { position: j.restPosition, rotation: j.restRotation, scale: j.restScale },
    ]),
  );
  const restWorld = computeWorldTransforms(rigIndex, restPose);
  const specs: FootLockGateSpec[] = [];
  for (const ik of rigSpec.ikLimbs ?? []) {
    if (!ik.footLockWindows?.length) continue;
    const endJoint = rigIndex.byId.get(ik.endEffectorId);
    const upperJoint = rigIndex.byId.get(ik.chain[0]);
    const groundY = ik.ground ?? 0;
    const restEndY = restWorld.get(ik.endEffectorId)?.pos[1] ?? groundY;
    specs.push({
      limbId: ik.id,
      side: endJoint?.side ?? upperJoint?.side ?? ik.id,
      endEffectorId: ik.endEffectorId,
      groundY,
      soleOffsetY: restEndY - groundY,
      windows: ik.footLockWindows,
      yawRate: ik.yawRate,
      ...(ik.groundVelocity ? { groundVelocity: ik.groundVelocity } : {}),
    });
  }
  return specs;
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
  bones: readonly BoneNode[],
  motion: TypedMotion,
  clip: AnimationClip,
  initialDiagnostics: number,
): AnimationClip | null => {
  try {
    const hasGait = motion.layers.some((l) => l.gait !== null && l.weight > 0);
    const finalClip = c.retarget?.(clip, motion.iks.length > 0 || hasGait) ?? clip;
    verifyFinalFootLockGates(c, bones, motion, finalClip);
    return c.diagnostics.length === initialDiagnostics ? finalClip : null;
  } catch (error) {
    return handleLoweringError(c, error);
  }
};

const bakeMotion = (
  c: RigMotionCtx,
  bones: readonly BoneNode[],
  motion: TypedMotion,
  clipId: string,
  timing: MotionTiming,
): AnimationClip | null => {
  const rigSpec = buildRigSpec(c.rig, bones, motion, timing.duration);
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
    rig: rigSpec,
    source: motion.source,
    layers,
    poses: motion.poses.map((p) => {
      const joints: Record<string, { position?: Vec3; rotationDeg?: Vec3; scale?: Vec3 }> = {};
      for (const e of p.entries)
        (joints[e.target] ??= {})[e.property === 'rotation' ? 'rotationDeg' : e.property] = toVec3(
          e.value,
          CHANNEL_UNITS[e.property],
          c.loc,
          c.diagnostics,
        );
      return { id: p.id, joints };
    }),
    secondaries: motion.secondaries,
    combat: motion.combat,
    cues: motion.cues,
  };
  let baked: ReturnType<typeof bakeClip>;
  try {
    baked = bakeClip(clipSpec);
  } catch (error) {
    return handleBakeError(c, error);
  }
  const jointById = new Map(rigSpec.joints.map((j) => [j.id, j]));
  const authored = new Set(motion.tracks.map((t) => `${t.target}:${t.property}`));
  const channels: TransformChannel[] = [];
  for (const ch of baked.channels) {
    const joint = jointById.get(ch.jointId);
    if (
      !joint ||
      (!authored.has(`${ch.jointId}:${ch.property}`) && !hasChannelDeviation(ch, joint))
    )
      continue;
    const lowered = lowerBakedChannel(c, ch, joint, motion.symbol.key);
    if (lowered) channels.push(lowered);
  }
  return makeClip(
    clipId,
    motion,
    timing,
    channels.sort((a, b) => compareText(a.id, b.id)),
    baked.cues,
    baked.travel,
  );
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
  bones: readonly BoneNode[],
  motion: TypedMotion,
  clip: AnimationClip,
): void => {
  const hasGait = motion.layers.some((l) => l.gait !== null && l.weight > 0);
  if (motion.iks.length === 0 && !hasGait) return;
  const rigSpec = attachGaitIkSchedules(
    buildRigSpec(c.rig, bones, motion, clip.durationSeconds),
    motion,
    clip.durationSeconds,
  );
  const specs = buildFootLockGateSpecs(rigSpec);
  if (specs.length === 0) return;
  const jointById = new Map(rigSpec.joints.map((j) => [j.id, j]));
  const bakedClip: BakedClip = {
    id: clip.id,
    name: clip.name,
    ...(clip.purpose && { purpose: clip.purpose }),
    duration: clip.durationSeconds,
    fps: clip.fps,
    loop: clip.loop === 'loop' ? 'loop' : 'once',
    loopMode: clip.loop,
    channels: Object.values(clip.channels).map((ch) => ({
      jointId: ch.targetNodeId,
      property: ch.property,
      keys: ch.keys.map((k) => ({
        time: k.timeSeconds,
        value: lowerClipKeyValue(ch.property, k, jointById.get(ch.targetNodeId)),
        interpolation: k.interpolation === 'step' ? 'step' : 'linear',
      })),
    })),
    cues: clip.cues ?? [],
    sampledFrames: Math.max(2, Math.round(clip.durationSeconds * clip.fps)),
  };
  for (const failure of evaluateFootLockGates(bakedClip, rigSpec.joints, specs)) {
    addIssue(c.diagnostics, c.loc, 'asset.motion-ik-gate', failure);
  }
};

const lowerSingleMotion = (
  c: RigMotionCtx,
  bones: readonly BoneNode[],
  motion: InstantiatedAssetIr['motions'][number],
  expressionSpecsByClipId: Record<string, readonly LocatedExpression[]>,
): AnimationClip | null => {
  const initialDiagnostics = c.diagnostics.length;
  const clipId = claimId(c, 'clip', motion.symbol.key);
  if (!clipId) return null;
  const durationExact = motion.duration.kind === 'number' ? motion.duration.value : null;
  const duration = canonicalNumber(
    motion.duration,
    'second',
    NUMBER_BOUNDARY,
    c.loc,
    c.diagnostics,
  );
  const fps = canonicalNumber(motion.fps, 'plain', MOTION_FPS_BOUNDARY, c.loc, c.diagnostics);
  if (!durationExact || duration === null || fps === null || duration <= 0) {
    if (duration !== null && duration <= 0)
      addIssue(
        c.diagnostics,
        c.loc,
        'asset.motion-duration',
        'Motion duration must be strictly positive.',
      );
    return null;
  }
  const timing: MotionTiming = { duration, durationExact, fps, loop: motion.loop };
  const exprSpecs: LocatedExpression[] = [];
  for (const exp of motion.expressions ?? []) {
    const spec = lowerExpressionSchedule(
      exp,
      duration,
      c.loc,
      (v, loc) => canonicalNumber(v, 'second', NUMBER_BOUNDARY, loc, c.diagnostics),
      (loc, code, msg) => addIssue(c.diagnostics, loc, code, msg),
    );
    if (spec.entries.length) exprSpecs.push({ ...spec, path: c.loc.path, span: exp.span });
  }
  if (exprSpecs.length > 0) expressionSpecsByClipId[clipId] = exprSpecs;
  let clip: AnimationClip | null = null;
  if (shouldUseMotionBake(motion)) {
    clip = bakeMotion(c, bones, motion, clipId, timing);
  } else if (
    (!Array.isArray(motion.tracks) || motion.tracks.length === 0) &&
    (motion.expressions?.length ?? 0) === 0
  ) {
    addIssue(
      c.diagnostics,
      c.loc,
      'asset.motion-channels',
      'A motion requires at least one channel.',
    );
  } else {
    const byId = new Map<string, TransformChannel>();
    for (const ch of Array.isArray(motion.tracks) ? motion.tracks : []) {
      const lowered = lowerStaticChannel(c, ch, motion.symbol.key, timing);
      if (lowered) byId.set(lowered.id, lowered);
    }
    if (c.diagnostics.length === initialDiagnostics)
      clip = makeClip(
        clipId,
        motion,
        timing,
        [...byId.values()].sort((a, b) => compareText(a.id, b.id)),
        motion.cues,
      );
  }
  if (c.diagnostics.length !== initialDiagnostics || !clip) return null;
  return finalizeMotionClip(c, bones, motion, clip, initialDiagnostics);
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
    const plan = lowerBones(rig, skeleton, ir.boneLayouts, rigPath, diagnostics);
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
          offset: offset(skeleton.binds[id]!),
          reference: offset(reference.binds[id]!),
        })),
        Object.values(rig.chains).map((chain) => chain.joints),
      );
    const boundRig = reference
      ? {
          ...rig,
          referenceLengths: Object.fromEntries(
            Object.values(rig.ikLimbs).map((ik) => [
              ik.id,
              Math.hypot(...offset(reference.binds[ik.chain[1]]!)) +
                Math.hypot(...offset(reference.binds[ik.endEffector]!)),
            ]),
          ),
        }
      : rig;
    const seenIds = new Map<string, string>();
    const clips: AnimationClip[] = [];
    const byClip = nullRecord<string[]>();
    for (const [action, id] of Object.entries(ir.actions)) (byClip[id] ??= []).push(action);
    const expressionSpecsByClipId: Record<string, readonly LocatedExpression[]> =
      Object.create(null);
    for (const motion of [...ir.motions].sort((a, b) => compareText(a.symbol.key, b.symbol.key))) {
      const clip = lowerSingleMotion(
        {
          rig: boundRig,
          retarget,
          seenIds,
          diagnostics,
          loc: { path: motion.sourcePath, span: motion.span },
        },
        plan.bones,
        motion,
        expressionSpecsByClipId,
      );
      if (!clip) continue;
      clips.push({ ...clip, actions: byClip[clip.id]! });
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
