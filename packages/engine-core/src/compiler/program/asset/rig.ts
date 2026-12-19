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
import {
  planExpressionChannels,
  type ExpressionMotionEntry,
  type ExpressionMotionSlotSpec,
  type ExpressionPlan,
  type ExpressionSlots,
} from '../../../model/expression';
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
import { sealCanonicalBoneFrame, type BoneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { sha256Digest } from '../../../provenance/digest';
import {
  ASSET_BUDGET,
  compareDiagnostics,
  composeAssetFrames,
  exactCompare,
  identityTypedFrame,
  lowerAssetFrameToBoneTransform,
  resolveChain,
  type AssetExactFrame,
  type InstantiatedAssetIr,
  type InstantiatedBone,
  type TypedExpressionEntry,
  type TypedMotion,
  type TypedMotionExpression,
  type TypedMotionKey,
  type TypedMotionTrack,
  type TypedPoseKey,
  type TypedWaveBinding,
} from './ir';
import {
  NUMBER_BOUNDARY,
  toAssetCanonicalNumber,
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
interface Location {
  readonly path: string;
  readonly span: SourceSpan;
}

const hashId = (kind: string, nominalKey: string): string => `${kind}:${sha256Digest(nominalKey)}`;
const vec3 = (x: number, y: number, z: number): Vec3 => [x, y, z];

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
): number | null => {
  if (
    !value ||
    typeof value !== 'object' ||
    value.kind !== 'number' ||
    value.type !== (unit === 'plain' ? 'integer' : unit) ||
    value.value.unit !== unit
  ) {
    addIssue(
      diagnostics,
      loc,
      'asset.canonical-number',
      `Canonical output requires an exact ${unit} number.`,
    );
    return null;
  }
  const res = toAssetCanonicalNumber(value.value, boundary, loc.span);
  if (!res.ok) {
    for (const item of res.diagnostics) addIssue(diagnostics, loc, item.code, item.message);
    return null;
  }
  return res.value === 0 ? 0 : res.value;
};

const registerId = (
  seen: Map<string, string>,
  id: string,
  owner: string,
  loc: Location,
  kind: string,
  diagnostics: AssetDiagnostic[],
): boolean => {
  const prev = seen.get(id);
  if (prev === undefined) return (seen.set(id, owner), true);
  addIssue(
    diagnostics,
    loc,
    prev === owner ? `asset.duplicate-${kind}-id` : `asset.${kind}-id-collision`,
    prev === owner
      ? `Duplicate ${kind} identifier "${id}".`
      : `Hash collision for ${kind} identifier "${id}".`,
  );
  return false;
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
  const vals = raw.values.map((c) => canonicalNumber(c, unit, NUMBER_BOUNDARY, loc, diagnostics));
  if (vals.some((v): v is null => v === null)) return null;
  if (property === 'scale' && (vals[0]! <= 0 || vals[1]! <= 0 || vals[2]! <= 0)) {
    addIssue(
      diagnostics,
      loc,
      'asset.motion-scale',
      'Motion scale keys require strictly positive ratio components.',
    );
    return null;
  }
  return vec3(vals[0]!, vals[1]!, vals[2]!);
};

// ── Bone lowering ────────────────────────────────────────────────────────────────────────────

export interface BoneIndex {
  readonly byId: ReadonlyMap<string, InstantiatedBone>;
  readonly semanticToId: ReadonlyMap<string, string>;
}

const lowerSingleBone = (
  bone: InstantiatedBone,
  parentId: string | null,
  canonicalLayout: AssetExactFrame,
  diagnostics: AssetDiagnostic[],
): BoneNode | null => {
  const transform = lowerAssetFrameToBoneTransform(canonicalLayout);
  if (!transform) {
    addIssue(
      diagnostics,
      { path: bone.sourcePath, span: bone.span },
      'asset.invalid-rest-frame',
      `Bone "${bone.semanticJoint}" has no canonical transform.`,
    );
    return null;
  }
  const f = bone.parentRestFrame;
  const node: BoneNode = {
    id: bone.id as EntityId,
    kind: 'bone',
    name: bone.semanticJoint,
    parentId: parentId as EntityId | null,
    transform,
    visible: true,
    canonicalFrame: freeze({
      origin: vec3(transform.pivot[0], transform.pivot[1], transform.pivot[2]),
      xAxis: vec3(f.xAxis[0], f.xAxis[1], f.xAxis[2]),
      yAxis: vec3(f.yAxis[0], f.yAxis[1], f.yAxis[2]),
      zAxis: vec3(f.zAxis[0], f.zAxis[1], f.zAxis[2]),
      determinant: f.determinant,
      rotation: vec3(transform.rotation[0], transform.rotation[1], transform.rotation[2]),
    }),
  };
  sealCanonicalBoneFrame(node);
  return node;
};

const lowerBones = (bones: readonly InstantiatedBone[], diagnostics: AssetDiagnostic[]) => {
  const byId = new Map(bones.map((b) => [b.id, b]));
  const semanticToId = new Map(bones.map((b) => [b.semanticJoint, b.id]));
  const parents = new Map<string, string | null>(
    bones.map((b) => [
      b.id,
      b.parentId === null
        ? null
        : (semanticToId.get(b.parentId) ?? byId.get(b.parentId)?.id ?? null),
    ]),
  );
  const cache = new Map<string, AssetExactFrame | null>();
  const lowered: BoneNode[] = [];
  for (const id of [...byId.keys()].sort(compareText)) {
    const bone = byId.get(id)!;
    const layout = resolveChain(
      id,
      cache,
      (cur) => parents.get(cur),
      identityTypedFrame,
      (next, parent) =>
        composeAssetFrames(
          { ...identityTypedFrame(), origin: parent.origin },
          byId.get(next)!.parentRestFrame,
        ),
    );
    if (!layout) {
      addIssue(
        diagnostics,
        { path: bone.sourcePath, span: bone.span },
        'asset.invalid-rest-frame',
        `Bone "${id}" has an invalid parent-relative rest frame.`,
      );
      continue;
    }
    const node = lowerSingleBone(bone, parents.get(id) ?? null, layout, diagnostics);
    if (node) lowered.push(node);
  }
  lowered.sort((a, b) => compareText(a.id, b.id));
  return {
    bones: lowered,
    roots: lowered
      .filter((b) => b.parentId === null)
      .map((b) => b.id)
      .sort(compareText),
    index: { byId, semanticToId } as BoneIndex,
  };
};

// ── Expression schedules & aperture expansion ────────────────────────────────────────────────

interface ApertureInterval {
  readonly start: number;
  readonly end: number;
  readonly progressive: boolean;
  readonly source: Location;
}
interface ApertureTiming {
  readonly stages: readonly string[];
  readonly close: number;
  readonly reopen: number;
  readonly stagger: number;
}
type LocatedExpression = ExpressionMotionSlotSpec & Location;

const expressionTime = (seconds: number, duration: number): number => {
  const t = Math.fround(seconds);
  return t === Math.fround(duration) ? duration : t;
};

const expressionWindow = (
  variant: string,
  start: number,
  end: number | null,
  duration: number,
): ExpressionMotionEntry => ({
  variant,
  startTime: expressionTime(start, duration),
  endTime: end === null ? null : expressionTime(end, duration),
});

const collapsedWindow = (w: ExpressionMotionEntry): boolean =>
  w.endTime !== null && w.endTime <= w.startTime;

const sweepAperture = (
  contact: ExpressionMotionEntry,
  timing: ApertureTiming,
  delay: number,
  duration: number,
): ExpressionMotionEntry[] => {
  const { close, reopen, stages } = timing;
  const [start, end] = [contact.startTime + delay, contact.endTime! + delay];
  const boundary = (i: number) => Math.acos(1 - (2 * i) / stages.length) / Math.PI;
  const windows: ExpressionMotionEntry[] = [];
  const add = (variant: string, a: number, b: number) =>
    windows.push(expressionWindow(variant, Math.max(0, a), Math.min(duration, b), duration));
  stages.forEach((v, i) =>
    add(
      v,
      start - close * boundary(stages.length - i),
      start - close * boundary(stages.length - i - 1),
    ),
  );
  add(contact.variant, start, end);
  [...stages]
    .reverse()
    .forEach((v, i) => add(v, end + reopen * boundary(i), end + reopen * boundary(i + 1)));
  return windows;
};

const expandAperture = (
  contact: ExpressionMotionEntry,
  input: NonNullable<TypedExpressionEntry['aperture']>,
  append: (first: ExpressionMotionEntry[], second: ExpressionMotionEntry[]) => void,
  source: Location,
  duration: number,
  diagnostics: AssetDiagnostic[],
): ApertureInterval | null => {
  const [close, reopen, stagger] = [
    canonicalNumber(input.close, 'second', NUMBER_BOUNDARY, source, diagnostics),
    canonicalNumber(input.reopen, 'second', NUMBER_BOUNDARY, source, diagnostics),
    canonicalNumber(input.stagger, 'second', NUMBER_BOUNDARY, source, diagnostics),
  ];
  if (close === null || reopen === null || stagger === null) return null;
  const [start, end] = [
    contact.startTime - close,
    (contact.endTime ?? duration) + reopen + stagger,
  ];
  if (
    contact.endTime === null ||
    start < -1e-9 ||
    end > duration + 1e-9 ||
    new Set([...input.stages, contact.variant]).size !== input.stages.length + 1
  ) {
    addIssue(
      diagnostics,
      source,
      'asset.invalid-motion-key',
      'Aperture needs distinct stages and a contact range with room for close, reopen and stagger inside the clip.',
    );
    return null;
  }
  const timing: ApertureTiming = { stages: input.stages, close, reopen, stagger };
  const first = sweepAperture(contact, timing, 0, duration);
  const second = stagger === 0 ? first : sweepAperture(contact, timing, stagger, duration);
  if (first.some(collapsedWindow) || (second !== first && second.some(collapsedWindow))) {
    addIssue(
      diagnostics,
      source,
      'asset.invalid-motion-key',
      'Each aperture phase must span distinct animation timestamps.',
    );
    return null;
  }
  append(first, second);
  return { start, end, progressive: true, source };
};

const addScheduleEntry = (
  entry: TypedExpressionEntry,
  duration: number,
  location: Location,
  append: (first: ExpressionMotionEntry[], second: ExpressionMotionEntry[]) => void,
  addSingle: (w: ExpressionMotionEntry) => void,
  spans: ApertureInterval[],
  diagnostics: AssetDiagnostic[],
): void => {
  const startTime = canonicalNumber(
    entry.startTime,
    'second',
    NUMBER_BOUNDARY,
    location,
    diagnostics,
  );
  const endTime = entry.endTime
    ? canonicalNumber(entry.endTime, 'second', NUMBER_BOUNDARY, location, diagnostics)
    : null;
  if (startTime === null || (entry.endTime !== null && endTime === null)) return;
  const source = { ...location, span: entry.span };
  if (!entry.aperture) {
    const window = expressionWindow(entry.variant, startTime, endTime, duration);
    if (collapsedWindow(window))
      return addIssue(
        diagnostics,
        source,
        'asset.invalid-motion-key',
        'Expression ranges must span distinct animation timestamps.',
      );
    addSingle(window);
    spans.push({ start: startTime, end: endTime ?? startTime, progressive: false, source });
    return;
  }
  const span = expandAperture(
    { startTime, endTime, variant: entry.variant },
    entry.aperture,
    append,
    source,
    duration,
    diagnostics,
  );
  if (span) spans.push(span);
};

const lowerExpressionSchedule = (
  exp: TypedMotionExpression,
  duration: number,
  location: Location,
  diagnostics: AssetDiagnostic[],
): ExpressionMotionSlotSpec => {
  const entries: ExpressionMotionEntry[] = [];
  let paired: ExpressionMotionEntry[] | undefined;
  const append = (first: ExpressionMotionEntry[], second: ExpressionMotionEntry[]) => {
    if (first !== second) paired ??= entries.slice();
    entries.push(...first);
    paired?.push(...second);
  };
  const addSingle = (w: ExpressionMotionEntry) => {
    entries.push(w);
    paired?.push(w);
  };
  const spans: ApertureInterval[] = [];
  for (const entry of exp.entries)
    addScheduleEntry(entry, duration, location, append, addSingle, spans, diagnostics);
  let [lastEnd, lastSweep] = [-Infinity, -Infinity];
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start + 1e-9 < (span.progressive ? lastEnd : lastSweep)) {
      addIssue(
        diagnostics,
        span.source,
        'asset.invalid-motion-key',
        'Aperture travel and contact cannot overlap another expression in the same slot.',
      );
      break;
    }
    lastEnd = Math.max(lastEnd, span.end);
    if (span.progressive) lastSweep = span.end;
  }
  return { slot: exp.slot, entries, paired: paired ?? entries };
};

const checkMotionSlotSchedule = (
  exp: TypedMotionExpression,
  sourcePath: string,
  slots: ExpressionSlots,
  diagnostics: AssetDiagnostic[],
): void => {
  const matched = slots.get(exp.slot) ?? [];
  if (matched.length === 0)
    return addIssue(
      diagnostics,
      { path: sourcePath, span: exp.span },
      'asset.invalid-expression-slot',
      `Expression schedule references unknown slot "${exp.slot}".`,
    );
  const refs = exp.entries.flatMap((entry) =>
    [entry.variant, ...(entry.aperture?.stages ?? [])].map((variant) => ({
      variant,
      span: entry.span,
    })),
  );
  for (const { variant, span } of refs) {
    for (const { id: slotId, variants } of matched) {
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return;
      if (!variants.has(variant))
        addIssue(
          diagnostics,
          { path: sourcePath, span },
          'asset.invalid-expression-variant',
          `Expression slot "${slotId}" has no declared variant "${variant}".`,
        );
    }
  }
};

export const validateMotionExpressionRefs = (
  ir: InstantiatedAssetIr,
  slots: ExpressionSlots,
): readonly AssetDiagnostic[] => {
  const diagnostics: AssetDiagnostic[] = [];
  for (const motion of ir.motions) {
    for (const exp of motion.expressions ?? []) {
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return diagnostics;
      checkMotionSlotSchedule(exp, motion.sourcePath, slots, diagnostics);
    }
  }
  return diagnostics;
};

export const planMotionExpressions = (
  budget: InstantiatedAssetIr['budget'],
  slots: ExpressionSlots,
  animations: Readonly<Record<string, AnimationClip>>,
  schedules: Readonly<Record<string, readonly LocatedExpression[]>>,
) => {
  let remaining = budget.limits.motionKeys - budget.used.motionKeys;
  const plans = new Map<string, ExpressionPlan>();
  for (const [id, specs] of Object.entries(schedules)) {
    const plan = planExpressionChannels(
      specs,
      slots,
      remaining,
      animations[id]!.durationSeconds,
      id,
    );
    if (!plan.ok) {
      const diagnostics: AssetDiagnostic[] = [];
      addIssue(
        diagnostics,
        plan.spec,
        'asset.instantiation-limit',
        'Asset instantiation exceeds the motionKeys budget for expression scale channels.',
      );
      return { ok: false as const, diagnostics };
    }
    remaining = plan.remaining;
    plans.set(id, plan.emit);
  }
  return { ok: true as const, plans };
};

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
  const loc: Location = { path, span: key.span };
  const timeExact = key.time.kind === 'number' ? key.time.value : null;
  const time = canonicalNumber(key.time, 'second', NUMBER_BOUNDARY, loc, diagnostics);
  const value = keyVector(key, property, loc, diagnostics);
  if (!timeExact || time === null || !value) return null;
  const endCmp = exactCompare(timeExact, timing.durationExact);
  if (time < 0 || time > timing.duration || endCmp === null || endCmp > 0)
    addIssue(
      diagnostics,
      loc,
      'asset.motion-key-range',
      'Motion key time must lie within the declared duration.',
    );
  if (cursor.previousExact !== null && exactCompare(cursor.previousExact, timeExact)! >= 0)
    addIssue(
      diagnostics,
      loc,
      'asset.motion-key-order',
      'Motion key times must be strictly increasing.',
    );
  if (cursor.previousTime !== -Infinity && time <= cursor.previousTime)
    addIssue(
      diagnostics,
      loc,
      'asset.motion-key-precision',
      'Motion key times cannot collapse at the canonical numeric boundary.',
    );
  cursor.previousExact = timeExact;
  cursor.previousTime = time;
  const keyOwner = `${channelOwner}\u0000${index}`;
  const keyId = hashId('key', keyOwner);
  if (!registerId(seenIds, keyId, keyOwner, loc, 'key', diagnostics)) return null;
  if (
    key.interpolation !== 'linear' &&
    key.interpolation !== 'step' &&
    key.interpolation !== 'catmullrom'
  )
    addIssue(
      diagnostics,
      loc,
      'asset.motion-interpolation',
      'Motion key interpolation must be linear, step, or catmullrom.',
    );
  return { id: keyId, timeSeconds: time, value, interpolation: key.interpolation };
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
    if (lowered) keys.push(lowered);
  }
  return {
    id: channelId,
    targetNodeId: target,
    property: channel.property,
    ...(channel.property === 'rotation' ? { rotationSpace: 'bone' as const } : {}),
    keys,
  };
};

const lowerStaticChannels = (
  motion: TypedMotion,
  timing: MotionTiming,
  loc: Location,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): TransformChannel[] | null => {
  if (
    (!Array.isArray(motion.tracks) || motion.tracks.length === 0) &&
    (motion.expressions?.length ?? 0) === 0
  ) {
    addIssue(diagnostics, loc, 'asset.motion-channels', 'A motion requires at least one channel.');
    return null;
  }
  if (!Array.isArray(motion.tracks) || motion.tracks.length === 0) return [];
  const byId = new Map<string, TransformChannel>();
  for (const ch of motion.tracks) {
    const lowered = lowerStaticChannel(
      ch,
      motion.symbol.key,
      timing,
      loc.path,
      semanticToId,
      seenIds,
      diagnostics,
    );
    if (lowered) byId.set(lowered.id, lowered);
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id));
};

// ── Motion baking ────────────────────────────────────────────────────────────────────────────

const RAD_TO_DEG = 180 / Math.PI;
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
  channels.map((ch) => ({
    jointId: ch.target,
    property: ch.property,
    keys: ch.keyframes.map((k): BakeKey => ({
      time: canonicalNumber(k.time, 'second', NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
      value: toVec3(k.value, CHANNEL_UNITS[ch.property], loc, diagnostics),
      curve: k.curve,
    })),
  }));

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
  const [p, pp] = [node?.transform.pivot ?? [0, 0, 0], parentNode?.transform.pivot ?? [0, 0, 0]];
  return {
    id: bone.semanticJoint,
    parentId: bone.parentId,
    ...jointBinding(bone),
    channels: bone.channels?.length ? bone.channels : ['rotation', 'scale'],
    restPosition: [p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]],
    restRotation: quatFromEulerXyzDeg(node?.transform.rotation ?? [0, 0, 0]),
    restScale: node?.transform.scale ?? [1, 1, 1],
    ...(bone.mirror ? { mirror: bone.mirror } : {}),
    ...(bone.limits ? { limits: bone.limits } : {}),
  };
};

const candidateLimbs = (motion: TypedMotion): ReadonlySet<string> => {
  const ids = new Set(motion.iks.map((ik) => ik.limb));
  for (const layer of motion.layers)
    if (layer.gait)
      for (const side of ['foot_l', 'foot_r'] as const) {
        const id = gaitFootLimbId(layer.gait, side);
        if (id !== null) ids.add(id);
      }
  return ids;
};

const buildRigSpec = (
  ir: InstantiatedAssetIr,
  bones: readonly BoneNode[],
  semanticToId: ReadonlyMap<string, string>,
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
  const candidates = candidateLimbs(motion);
  return {
    joints: ir.bones.map((bone) => buildJointSpec(bone, nodeById, semanticToId)),
    chains: Object.values(ir.chains ?? {}).map((c) => ({ id: c.id, joints: c.joints })),
    ikLimbs: Object.values(ir.ikLimbs ?? {})
      .filter((ik) => candidates.has(ik.id))
      .map((ik) => ({
        id: ik.id,
        chain: ik.chain,
        endEffectorId: ik.endEffector,
        pole: ik.pole,
        ...(ik.ground !== null ? { ground: ik.ground } : {}),
        ...(ik.mirror ? { mirror: ik.mirror } : {}),
        ...(footLockMap.has(ik.id) ? { footLockWindows: footLockMap.get(ik.id)! } : {}),
      })),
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
  if (property === 'position')
    return {
      id: keyId,
      timeSeconds: k.time,
      value: vec3(
        round6(v[0] - joint.restPosition[0]),
        round6(v[1] - joint.restPosition[1]),
        round6(v[2] - joint.restPosition[2]),
      ),
      interpolation: k.interpolation,
    };
  const safeDiv = (a: number, b: number) => Math.max(1e-4, Math.abs(b) > 1e-6 ? a / b : a);
  return {
    id: keyId,
    timeSeconds: k.time,
    value: vec3(
      round6(safeDiv(v[0], joint.restScale[0])),
      round6(safeDiv(v[1], joint.restScale[1])),
      round6(safeDiv(v[2], joint.restScale[2])),
    ),
    interpolation: k.interpolation,
  };
};

const lowerBakedChannel = (
  baked: BakedChannel,
  joint: RigJoint,
  symbolKey: string,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): TransformChannel | null => {
  const targetId = semanticToId.get(baked.jointId);
  if (targetId === undefined || baked.keys.length === 0) return null;
  const channelOwner = `${symbolKey}\u0000${baked.jointId}\u0000${baked.property}`;
  const channelId = hashId('channel', channelOwner);
  if (!registerId(seenIds, channelId, channelOwner, loc, 'channel', diagnostics)) return null;
  const invRest = conjugateQuat(joint.restRotation);
  const keys: TransformKeyframe[] = [];
  for (let i = 0; i < baked.keys.length; i += 1) {
    const k = baked.keys[i]!;
    if (i > 0 && k.time <= baked.keys[i - 1]!.time) continue;
    const keyOwner = `${channelOwner}\u0000${i}`;
    const keyId = hashId('key', keyOwner);
    if (registerId(seenIds, keyId, keyOwner, loc, 'key', diagnostics))
      keys.push(lowerBakedKey(keyId, baked.property, k, joint, invRest));
  }
  return keys.length
    ? {
        id: channelId,
        targetNodeId: targetId,
        property: baked.property as JointChannelKind,
        ...(baked.property === 'rotation' ? { rotationSpace: 'bone' as const } : {}),
        keys,
      }
    : null;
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
  name: string,
  timing: MotionTiming,
  channels: readonly TransformChannel[],
  cues: NonNullable<AnimationClip['cues']>,
): AnimationClip => ({
  id,
  name,
  durationSeconds: timing.duration,
  fps: timing.fps,
  loop: timing.loop,
  channels: Object.fromEntries(channels.map((c) => [c.id, c])),
  triggers: {},
  ...(cues.length > 0 ? { cues } : {}),
});

const buildBakeLayers = (
  motion: TypedMotion,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): LayerSpec[] => {
  const layers: LayerSpec[] = [];
  if (motion.tracks.length || motion.waves.length || motion.poseKeys.length) {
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

const collectBakedChannels = (
  baked: ReturnType<typeof bakeClip>,
  rigSpec: RigSpec,
  motion: TypedMotion,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  loc: Location,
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
      loc,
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
  loc: Location,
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
    layers: buildBakeLayers(motion, loc, diagnostics),
    poses: motion.poses.map((p) => {
      const joints: Record<string, { position?: Vec3; rotationDeg?: Vec3; scale?: Vec3 }> = {};
      for (const e of p.entries)
        (joints[e.target] ??= {})[e.property === 'rotation' ? 'rotationDeg' : e.property] = toVec3(
          e.value,
          CHANNEL_UNITS[e.property],
          loc,
          diagnostics,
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
    if (error instanceof MotionBakeBudgetError) {
      addIssue(diagnostics, loc, 'asset.motion-joint-sample-limit', error.message);
      return null;
    }
    if (!(error instanceof MotionTimingError)) throw error;
    addIssue(diagnostics, loc, 'asset.motion-key-precision', error.message);
    return null;
  }
  return makeClip(
    clipId,
    motion.symbol.name,
    timing,
    collectBakedChannels(baked, rigSpec, motion, semanticToId, seenIds, loc, diagnostics),
    baked.cues,
  );
};

// ── Top-level rig & motion lowering ──────────────────────────────────────────────────────────

type CanonicalRigLoweringResult =
  | Readonly<{
      ok: true;
      boneIndex: BoneIndex;
      bones: readonly BoneNode[];
      motionPurposes: Readonly<Record<string, MotionPurpose>>;
      solverBones: readonly BoneNode[];
      roots: readonly EntityId[];
      animations: Readonly<Record<string, AnimationClip>>;
      expressionSpecsByClipId: Readonly<Record<string, readonly LocatedExpression[]>>;
    }>
  | Readonly<{ ok: false; diagnostics: readonly AssetDiagnostic[] }>;

const readMotionTiming = (
  motion: TypedMotion,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): MotionTiming | null => {
  const durationExact = motion.duration.kind === 'number' ? motion.duration.value : null;
  const duration = canonicalNumber(motion.duration, 'second', NUMBER_BOUNDARY, loc, diagnostics);
  const fps = canonicalNumber(motion.fps, 'plain', MOTION_FPS_BOUNDARY, loc, diagnostics);
  if (!durationExact || duration === null || fps === null || duration <= 0) {
    if (duration !== null && duration <= 0)
      addIssue(
        diagnostics,
        loc,
        'asset.motion-duration',
        'Motion duration must be strictly positive.',
      );
    return null;
  }
  return { duration, durationExact, fps, loop: motion.loop };
};

const lowerMotionExpressions = (
  motion: TypedMotion,
  duration: number,
  loc: Location,
  diagnostics: AssetDiagnostic[],
): readonly LocatedExpression[] => {
  const specs: LocatedExpression[] = [];
  for (const exp of motion.expressions ?? []) {
    const spec = lowerExpressionSchedule(exp, duration, loc, diagnostics);
    if (spec.entries.length) specs.push({ ...spec, path: loc.path, span: exp.span });
  }
  return specs;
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
  const loc: Location = { path: motion.sourcePath, span: motion.span };
  const clipId = hashId('clip', motion.symbol.key);
  if (!registerId(seenIds, clipId, motion.symbol.key, loc, 'clip', diagnostics)) return null;
  const timing = readMotionTiming(motion, loc, diagnostics);
  if (!timing) return null;
  const exprSpecs = lowerMotionExpressions(motion, timing.duration, loc, diagnostics);
  if (exprSpecs.length > 0) expressionSpecsByClipId[clipId] = exprSpecs;
  let clip: AnimationClip | null;
  if (shouldUseMotionBake(motion)) {
    clip = bakeMotion(ir, bones, motion, loc, clipId, timing, semanticToId, seenIds, diagnostics);
  } else {
    const channels = lowerStaticChannels(motion, timing, loc, semanticToId, seenIds, diagnostics);
    clip =
      channels && diagnostics.length === initialDiagnostics
        ? makeClip(clipId, motion.symbol.name, timing, channels, normalizeMotionCues(motion.cues))
        : null;
  }
  if (diagnostics.length !== initialDiagnostics || !clip) return null;
  try {
    return retargetHumanoidClip(clip, bones);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    addIssue(diagnostics, loc, 'asset.canonical-lowering', error.message);
    return null;
  }
};

export const lowerAssetRigAndMotions = (ir: InstantiatedAssetIr): CanonicalRigLoweringResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const failed = (): CanonicalRigLoweringResult =>
    deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  try {
    const plan = lowerBones(ir.bones, diagnostics);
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
    if (diagnostics.length > 0) return failed();
    return deepFreeze({
      ok: true,
      boneIndex: plan.index,
      bones: plan.bones,
      solverBones,
      roots: plan.roots,
      animations: Object.fromEntries(
        clips.sort((a, b) => compareText(a.id, b.id)).map((c) => [c.id, c] as const),
      ),
      motionPurposes,
      expressionSpecsByClipId,
    });
  } catch {
    if (ir.bones[0])
      addIssue(
        diagnostics,
        { path: ir.bones[0].sourcePath, span: ir.bones[0].span },
        'asset.canonical-lowering',
        'Canonical rig lowering failed closed.',
      );
    return failed();
  }
};
