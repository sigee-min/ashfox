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
import {
  boneTransformMatchesCanonicalFrame,
  sealCanonicalBoneFrame,
  type BoneNode,
} from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { sha256Digest } from '../../../provenance/digest';
import {
  ASSET_BUDGET,
  compareDiagnostics,
  composeAssetFrames,
  identityTypedFrame,
  lowerAssetFrameToBoneTransform,
  withinFrameBudget,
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
  isAssetNumberValueShape,
  toAssetCanonicalNumber,
  type AssetExactNumber,
  type AssetNumberValue,
  type AssetVectorValue,
} from './value';

// ── Shared canonical lowering helpers ────────────────────────────────────────────────────────

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
type CanonicalBoundary = Readonly<{ minimum: number; maximum: number; integral: boolean }>;

const NUMBER_BOUNDARY: CanonicalBoundary = Object.freeze({
  minimum: -MAX_SAFE,
  maximum: MAX_SAFE,
  integral: false,
});

const MOTION_FPS_BOUNDARY: CanonicalBoundary = Object.freeze({
  minimum: 1,
  maximum: ASSET_BUDGET.motionFps,
  integral: true,
});

interface Location {
  readonly path: string;
  readonly span: SourceSpan;
}

const hashId = (kind: string, nominalKey: string): string => `${kind}:${sha256Digest(nominalKey)}`;
const vector = (x: number, y: number, z: number): Vec3 => freeze([x, y, z]);

const addIssue = (
  diagnostics: AssetDiagnostic[],
  location: Location,
  code: string,
  message: string,
): void => {
  if (diagnostics.length < ASSET_BUDGET.diagnostics) {
    diagnostics.push(
      freeze({ severity: 'error', code, message, path: location.path, span: location.span }),
    );
  }
};

const exactValue = (value: AssetNumberValue): AssetExactNumber | null => {
  try {
    return isAssetNumberValueShape(value) ? value.value : null;
  } catch {
    return null;
  }
};

const exactCompare = (left: AssetExactNumber, right: AssetExactNumber): -1 | 0 | 1 | null => {
  if (left.unit !== right.unit || left.denominator <= 0n || right.denominator <= 0n) return null;
  const difference = left.numerator * right.denominator - right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};

const canonicalNumber = (
  value: AssetNumberValue,
  unit: 'plain' | 'unit' | 'second' | 'degree' | 'ratio',
  boundary: CanonicalBoundary,
  location: Location,
  diagnostics: AssetDiagnostic[],
): number | null => {
  const valid =
    value !== null &&
    typeof value === 'object' &&
    value.kind === 'number' &&
    value.type === (unit === 'plain' ? 'integer' : unit) &&
    isAssetNumberValueShape(value) &&
    value.value.unit === unit;
  if (!valid) {
    addIssue(
      diagnostics,
      location,
      'asset.canonical-number',
      `Canonical output requires an exact ${unit} number.`,
    );
    return null;
  }
  const result = toAssetCanonicalNumber(value.value, boundary, location.span);
  if (!result.ok) {
    for (const item of result.diagnostics) addIssue(diagnostics, location, item.code, item.message);
    return null;
  }
  return result.value === 0 ? 0 : result.value;
};

const registerId = (
  seen: Map<string, string>,
  id: string,
  owner: string,
  location: Location,
  kind: string,
  diagnostics: AssetDiagnostic[],
): boolean => {
  const previous = seen.get(id);
  if (previous === undefined) {
    seen.set(id, owner);
    return true;
  }
  addIssue(
    diagnostics,
    location,
    previous === owner ? `asset.duplicate-${kind}-id` : `asset.${kind}-id-collision`,
    previous === owner
      ? `Duplicate ${kind} identifier "${id}".`
      : `Hash collision for ${kind} identifier "${id}".`,
  );
  return false;
};

const CHANNEL_UNITS = { position: 'unit', rotation: 'degree', scale: 'ratio' } as const;

const keyVector = (
  key: TypedMotionKey,
  property: TransformChannelProperty,
  location: Location,
  diagnostics: AssetDiagnostic[],
): readonly [number, number, number] | null => {
  const unit = CHANNEL_UNITS[property];
  const type = `vec3<${unit}>` as const;
  const raw: AssetVectorValue = key.value;
  const valid =
    raw !== null &&
    typeof raw === 'object' &&
    raw.kind === 'vector' &&
    raw.type === type &&
    Array.isArray(raw.values) &&
    raw.values.length === 3 &&
    raw.values.every(isAssetNumberValueShape);
  if (!valid) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-value',
      `Motion ${property} keys require a three-component ${type} value.`,
    );
    return null;
  }
  const values = raw.values.map((c) =>
    canonicalNumber(c, unit, NUMBER_BOUNDARY, location, diagnostics),
  );
  if (values.some((v): v is null => v === null)) return null;
  if (property === 'scale' && (values[0]! <= 0 || values[1]! <= 0 || values[2]! <= 0)) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-scale',
      'Motion scale keys require strictly positive ratio components.',
    );
    return null;
  }
  return vector(values[0]!, values[1]!, values[2]!);
};

// ── Bone lowering ────────────────────────────────────────────────────────────────────────────

export interface BoneIndex {
  readonly byId: ReadonlyMap<string, InstantiatedBone>;
  readonly semanticToId: ReadonlyMap<string, string>;
}

const boneLocation = (bone: InstantiatedBone): Location => ({
  path: bone.sourcePath,
  span: bone.span,
});

const indexBones = (
  bones: readonly InstantiatedBone[],
  diagnostics: AssetDiagnostic[],
): BoneIndex => {
  const byId = new Map<string, InstantiatedBone>();
  const semanticToId = new Map<string, string>();
  for (const bone of bones) {
    const location = boneLocation(bone);
    if (
      typeof bone.id !== 'string' ||
      !bone.id ||
      typeof bone.semanticJoint !== 'string' ||
      !bone.semanticJoint
    ) {
      addIssue(
        diagnostics,
        location,
        'asset.invalid-bone-id',
        'Canonical bones require non-empty semantic and emitted identifiers.',
      );
      continue;
    }
    if (byId.has(bone.id))
      addIssue(
        diagnostics,
        location,
        'asset.duplicate-bone-id',
        `Bone identifier "${bone.id}" is declared more than once.`,
      );
    else byId.set(bone.id, bone);
    if (semanticToId.has(bone.semanticJoint)) {
      addIssue(
        diagnostics,
        location,
        'asset.duplicate-semantic-joint',
        `Semantic joint "${bone.semanticJoint}" is ambiguous.`,
      );
    } else semanticToId.set(bone.semanticJoint, bone.id);
  }
  return { byId, semanticToId };
};

const resolveBoneParents = (
  index: BoneIndex,
  diagnostics: AssetDiagnostic[],
): Map<string, string | null> => {
  const parents = new Map<string, string | null>();
  for (const bone of index.byId.values()) {
    if (bone.parentId === null) {
      parents.set(bone.id, null);
      continue;
    }
    if (typeof bone.parentId !== 'string') {
      addIssue(
        diagnostics,
        boneLocation(bone),
        'asset.invalid-bone-parent',
        `Bone "${bone.id}" has an invalid parent identifier.`,
      );
      continue;
    }
    const parent = index.semanticToId.get(bone.parentId) ?? index.byId.get(bone.parentId)?.id;
    if (parent === undefined) {
      addIssue(
        diagnostics,
        boneLocation(bone),
        'asset.missing-bone-parent',
        `Bone "${bone.id}" names missing parent "${bone.parentId}".`,
      );
      parents.set(bone.id, null);
    } else parents.set(bone.id, parent);
  }
  return parents;
};

const visitBoneAncestry = (
  id: string,
  state: Map<string, 0 | 1 | 2>,
  byId: ReadonlyMap<string, InstantiatedBone>,
  parents: Map<string, string | null>,
  diagnostics: AssetDiagnostic[],
): void => {
  const current = state.get(id);
  if (current === 1) {
    addIssue(
      diagnostics,
      boneLocation(byId.get(id)!),
      'asset.bone-cycle',
      'Canonical bone parents must form an acyclic tree.',
    );
    return;
  }
  if (current === 2) return;
  state.set(id, 1);
  const parent = parents.get(id);
  if (parent !== null && parent !== undefined)
    visitBoneAncestry(parent, state, byId, parents, diagnostics);
  state.set(id, 2);
};

const resolveBoneLayout = (
  start: string,
  byId: ReadonlyMap<string, InstantiatedBone>,
  parents: Map<string, string | null>,
  cache: Map<string, AssetExactFrame | null>,
): AssetExactFrame | null => {
  let cur = start;
  let layout = cache.get(cur);
  if (layout !== undefined) return layout;
  const path: string[] = [];
  while (layout === undefined) {
    cache.set(cur, null);
    path.push(cur);
    const parent = parents.get(cur);
    if (parent === undefined) return null;
    if (parent === null) {
      layout = identityTypedFrame();
      break;
    }
    cur = parent;
    layout = cache.get(cur);
  }
  while (path.length && layout !== null) {
    const next = path.pop()!;
    layout = composeAssetFrames(
      { ...identityTypedFrame(), origin: layout.origin },
      byId.get(next)!.parentRestFrame,
    );
    cache.set(next, layout);
  }
  return layout;
};

const lowerSingleBone = (
  bone: InstantiatedBone,
  parentId: string | null,
  canonicalLayout: AssetExactFrame,
  diagnostics: AssetDiagnostic[],
): BoneNode | null => {
  const location = boneLocation(bone);
  const transform = lowerAssetFrameToBoneTransform(canonicalLayout);
  if (transform === null) {
    addIssue(
      diagnostics,
      location,
      'asset.invalid-rest-frame',
      `Bone "${bone.semanticJoint}" has no canonical transform.`,
    );
    return null;
  }
  const node: BoneNode = {
    id: bone.id as EntityId,
    kind: 'bone',
    name: bone.semanticJoint,
    parentId: parentId as EntityId | null,
    transform,
    visible: true,
    canonicalFrame: freeze({
      origin: vector(transform.pivot[0], transform.pivot[1], transform.pivot[2]),
      xAxis: vector(
        bone.parentRestFrame.xAxis[0],
        bone.parentRestFrame.xAxis[1],
        bone.parentRestFrame.xAxis[2],
      ),
      yAxis: vector(
        bone.parentRestFrame.yAxis[0],
        bone.parentRestFrame.yAxis[1],
        bone.parentRestFrame.yAxis[2],
      ),
      zAxis: vector(
        bone.parentRestFrame.zAxis[0],
        bone.parentRestFrame.zAxis[1],
        bone.parentRestFrame.zAxis[2],
      ),
      determinant: bone.parentRestFrame.determinant,
      rotation: vector(transform.rotation[0], transform.rotation[1], transform.rotation[2]),
    }),
  };
  sealCanonicalBoneFrame(node);
  if (!boneTransformMatchesCanonicalFrame(node)) {
    addIssue(
      diagnostics,
      location,
      'asset.canonical-frame',
      `Bone "${bone.semanticJoint}" failed canonical frame sealing.`,
    );
    return null;
  }
  return node;
};

const lowerBones = (
  bones: readonly InstantiatedBone[],
  diagnostics: AssetDiagnostic[],
): Readonly<{
  readonly bones: readonly BoneNode[];
  readonly roots: readonly EntityId[];
  readonly index: BoneIndex;
}> | null => {
  const index = indexBones(bones, diagnostics);
  const parents = resolveBoneParents(index, diagnostics);
  const visitState = new Map<string, 0 | 1 | 2>();
  const ids = [...index.byId.keys()].sort(compareText);
  for (const id of ids) visitBoneAncestry(id, visitState, index.byId, parents, diagnostics);
  if (diagnostics.length > 0) return null;
  const cache = new Map<string, AssetExactFrame | null>();
  const lowered: BoneNode[] = [];
  for (const id of ids) {
    const bone = index.byId.get(id)!;
    const layout = resolveBoneLayout(id, index.byId, parents, cache);
    if (layout === null) {
      addIssue(
        diagnostics,
        boneLocation(bone),
        'asset.invalid-rest-frame',
        `Bone "${id}" has an invalid parent-relative rest frame.`,
      );
      continue;
    }
    const node = lowerSingleBone(bone, parents.get(id) ?? null, layout, diagnostics);
    if (node !== null) lowered.push(node);
  }
  lowered.sort((a, b) => compareText(a.id, b.id));
  const roots = lowered
    .filter((b) => b.parentId === null)
    .map((b) => b.id)
    .sort(compareText);
  return { bones: lowered, roots, index };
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

const expressionTime = (seconds: number, duration: number): number => {
  const time = Math.fround(seconds);
  return time === Math.fround(duration) ? duration : time;
};

const expressionWindow = (
  variant: string,
  start: number,
  end: number | null,
  duration: number,
): ExpressionMotionEntry =>
  freeze({
    variant,
    startTime: expressionTime(start, duration),
    endTime: end === null ? null : expressionTime(end, duration),
  });

const collapsedWindow = (window: ExpressionMotionEntry): boolean =>
  window.endTime !== null && window.endTime <= window.startTime;

const sweepAperture = (
  contact: ExpressionMotionEntry,
  timing: ApertureTiming,
  delay: number,
  duration: number,
): ExpressionMotionEntry[] => {
  const { close, reopen, stages } = timing;
  const start = contact.startTime + delay;
  const end = contact.endTime! + delay;
  const boundary = (i: number) => Math.acos(1 - (2 * i) / stages.length) / Math.PI;
  const windows: ExpressionMotionEntry[] = [];
  const add = (variant: string, a: number, b: number) => {
    windows.push(expressionWindow(variant, Math.max(0, a), Math.min(duration, b), duration));
  };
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
  const close = canonicalNumber(input.close, 'second', NUMBER_BOUNDARY, source, diagnostics);
  const reopen = canonicalNumber(input.reopen, 'second', NUMBER_BOUNDARY, source, diagnostics);
  const stagger = canonicalNumber(input.stagger, 'second', NUMBER_BOUNDARY, source, diagnostics);
  if (close === null || reopen === null || stagger === null) return null;
  const start = contact.startTime - close;
  const end = (contact.endTime ?? duration) + reopen + stagger;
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

const checkApertureOverlap = (spans: ApertureInterval[], diagnostics: AssetDiagnostic[]): void => {
  let lastEnd = -Infinity;
  let lastSweep = -Infinity;
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start + 1e-9 < (span.progressive ? lastEnd : lastSweep)) {
      addIssue(
        diagnostics,
        span.source,
        'asset.invalid-motion-key',
        'Aperture travel and contact cannot overlap another expression in the same slot.',
      );
      return;
    }
    lastEnd = Math.max(lastEnd, span.end);
    if (span.progressive) lastSweep = span.end;
  }
};

type LocatedExpression = ExpressionMotionSlotSpec & Location;

const addScheduleEntry = (
  entry: TypedExpressionEntry,
  duration: number,
  location: Location,
  entries: ExpressionMotionEntry[],
  append: (first: ExpressionMotionEntry[], second: ExpressionMotionEntry[]) => void,
  addSingle: (window: ExpressionMotionEntry) => void,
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
    if (collapsedWindow(window)) {
      addIssue(
        diagnostics,
        source,
        'asset.invalid-motion-key',
        'Expression ranges must span distinct animation timestamps.',
      );
      return;
    }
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
  void entries;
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
  const addSingle = (window: ExpressionMotionEntry) => {
    entries.push(window);
    paired?.push(window);
  };
  const spans: ApertureInterval[] = [];
  for (const entry of exp.entries) {
    addScheduleEntry(entry, duration, location, entries, append, addSingle, spans, diagnostics);
  }
  checkApertureOverlap(spans, diagnostics);
  return freeze({
    slot: exp.slot,
    entries: freeze(entries),
    paired: paired ? freeze(paired) : entries,
  });
};

const lowerMotionExpressions = (
  motion: TypedMotion,
  duration: number,
  location: Location,
  diagnostics: AssetDiagnostic[],
): readonly LocatedExpression[] => {
  const specs: LocatedExpression[] = [];
  for (const exp of motion.expressions ?? []) {
    const spec = lowerExpressionSchedule(exp, duration, location, diagnostics);
    if (spec.entries.length) specs.push({ ...spec, path: location.path, span: exp.span });
  }
  return freeze(specs);
};

const checkMotionSlotSchedule = (
  exp: TypedMotionExpression,
  sourcePath: string,
  slots: ExpressionSlots,
  diagnostics: AssetDiagnostic[],
): void => {
  const matched = slots.get(exp.slot) ?? [];
  if (matched.length === 0) {
    addIssue(
      diagnostics,
      { path: sourcePath, span: exp.span },
      'asset.invalid-expression-slot',
      `Expression schedule references unknown slot "${exp.slot}".`,
    );
    return;
  }
  const refs = exp.entries.flatMap((entry) =>
    [entry.variant, ...(entry.aperture?.stages ?? [])].map((variant) => ({
      variant,
      span: entry.span,
    })),
  );
  for (const { variant, span } of refs) {
    for (const { id: slotId, variants } of matched) {
      if (diagnostics.length >= ASSET_BUDGET.diagnostics) return;
      if (!variants.has(variant)) {
        addIssue(
          diagnostics,
          { path: sourcePath, span },
          'asset.invalid-expression-variant',
          `Expression slot "${slotId}" has no declared variant "${variant}".`,
        );
      }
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
  const keyLocation: Location = { path, span: key.span };
  const timeExact = exactValue(key.time);
  const time = canonicalNumber(key.time, 'second', NUMBER_BOUNDARY, keyLocation, diagnostics);
  const value = keyVector(key, property, keyLocation, diagnostics);
  if (timeExact === null || time === null || value === null) return null;
  const endCmp = exactCompare(timeExact, timing.durationExact);
  if (time < 0 || time > timing.duration || endCmp === null || endCmp > 0) {
    addIssue(
      diagnostics,
      keyLocation,
      'asset.motion-key-range',
      'Motion key time must lie within the declared duration.',
    );
  }
  if (cursor.previousExact !== null && exactCompare(cursor.previousExact, timeExact)! >= 0) {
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
  return freeze({ id: keyId, timeSeconds: time, value, interpolation: key.interpolation });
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
      ik.footLocks.map((w) => ({ start: toPhase(w.start), end: toPhase(w.end) })),
    ]),
  );
  const candidates = candidateLimbs(motion);
  return {
    joints: ir.bones.map((bone) => buildJointSpec(bone, nodeById, semanticToId)),
    chains: Object.values(ir.chains ?? {}).map((c) => ({ id: c.id, joints: c.joints })),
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
    channel.keyframes.map((k) => ({ value: toVec3(k.value, 'degree', loc, scratch) })),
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
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly AssetDiagnostic[] }>;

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
  deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });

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
