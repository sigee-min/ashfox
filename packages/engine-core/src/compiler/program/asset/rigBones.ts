import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import {
  planExpressionChannels,
  type ExpressionMotionEntry,
  type ExpressionMotionSlotSpec,
  type ExpressionPlan,
  type ExpressionSlots,
} from '../../../model/expression';
import type { EntityId, Vec3 } from '../../../model/identity';
import { type AnimationClip, type TransformChannelProperty } from '../../../model/motion';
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
  type InstantiatedAssetIr,
  type InstantiatedBone,
  type TypedExpressionEntry,
  type TypedMotion,
  type TypedMotionExpression,
  type TypedMotionKey,
} from './ir';
import {
  composeAssetFrames,
  identityTypedFrame,
  lowerAssetFrameToBoneTransform,
  type AssetExactFrame,
} from './frame';
import {
  isAssetNumberValueShape,
  NUMBER_BOUNDARY,
  type AssetCanonicalNumberBoundary,
  type AssetExactNumber,
  type AssetNumberValue,
  type AssetVectorValue,
} from './value';
import { toAssetCanonicalNumber } from './valueEval';

// ── Shared canonical lowering helpers ────────────────────────────────────────────────────────

export const MOTION_FPS_BOUNDARY: AssetCanonicalNumberBoundary = Object.freeze({
  minimum: 1,
  maximum: ASSET_BUDGET.motionFps,
  integral: true,
});

export interface Location {
  readonly path: string;
  readonly span: SourceSpan;
}

export const hashId = (kind: string, nominalKey: string): string =>
  `${kind}:${sha256Digest(nominalKey)}`;
export const vector = (x: number, y: number, z: number): Vec3 => freeze([x, y, z]);

export const addIssue = (
  diagnostics: AssetDiagnostic[],
  location: Location,
  code: string,
  message: string,
): void => {
  if (diagnostics.length < ASSET_BUDGET.diagnostics) {
    diagnostics.push(
      freeze({
        severity: 'error',
        code,
        message,
        path: location.path,
        span: location.span,
      }),
    );
  }
};

export const exactValue = (value: AssetNumberValue): AssetExactNumber | null => {
  try {
    return isAssetNumberValueShape(value) ? value.value : null;
  } catch {
    return null;
  }
};

export const canonicalNumber = (
  value: AssetNumberValue,
  unit: 'plain' | 'unit' | 'second' | 'degree' | 'ratio',
  boundary: AssetCanonicalNumberBoundary,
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

export const registerId = (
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

const CHANNEL_UNITS = {
  position: 'unit',
  rotation: 'degree',
  scale: 'ratio',
} as const;

export const keyVector = (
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

export const lowerBones = (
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
  const timing: ApertureTiming = {
    stages: input.stages,
    close,
    reopen,
    stagger,
  };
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

export type LocatedExpression = ExpressionMotionSlotSpec & Location;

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
    spans.push({
      start: startTime,
      end: endTime ?? startTime,
      progressive: false,
      source,
    });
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

export const lowerMotionExpressions = (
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
