import { choices } from '@ashfox/internal-contracts';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import { freeze } from '../../../immutable';
import { docsHint } from '../../../project/source/suggest';
import type {
  AssetMotionDecl,
  AssetPropertyDecl,
  AssetValueType,
} from '../../../project/program/asset/contract';
import {
  assetBooleanValue,
  type AssetBooleanValue,
  type AssetNumberValue,
  type AssetValue,
} from './value/contract';
import type {
  AssetIntegerValue,
  TypedExpressionEntry,
  TypedMotion,
  TypedMotionExpression,
  TypedMotionKey,
  TypedMotionTrack,
  TypedRigContract,
} from './contract';
import type { AssemblyContext, AssemblyEntry, AssemblyState } from './assembly';
import { compileAndEvaluateHirExpression, evalNumber } from './hirValues';
import { ASSET_BUDGET, withinFrameBudget } from './budgets';
import {
  buildLayers,
  buildMotionIks,
  buildPoseKeys,
  buildPoses,
  buildSecondaries,
  buildWaves,
  evaluateChannelValue,
  collectMotionTracks,
  lowerCurveSpec,
} from './motionPass';
import { exactLess, withinDuration } from './motionValues';
import { buildCombatOps, buildCues } from './motionCombat';

const compileExprTime = (
  expr: AssetMotionDecl['tracks'][number]['keyframes'][number]['time'],
  duration: AssetNumberValue,
  state: AssemblyState,
  context: AssemblyContext,
): AssetNumberValue | null => {
  const sec = evalNumber(context, state, expr, 'second');
  if (sec !== null && !withinDuration(sec.value, sec.value, duration.value)) {
    context.issue(
      state.path,
      expr.span,
      'asset.invalid-motion-key',
      'Expression key time must lie within the declared duration.',
    );
  }
  return sec;
};

const compileExprEntry = (
  entry: NonNullable<AssetMotionDecl['expressions']>[number]['entries'][number],
  duration: AssetNumberValue,
  state: AssemblyState,
  context: AssemblyContext,
): TypedExpressionEntry | null => {
  const startTime = compileExprTime(entry.startTime, duration, state, context);
  const endTime = entry.endTime ? compileExprTime(entry.endTime, duration, state, context) : null;
  if (startTime === null || (entry.endTime !== null && endTime === null)) return null;
  if (endTime !== null && !exactLess(startTime.value, endTime.value)) {
    context.issue(
      state.path,
      entry.span,
      'asset.invalid-motion-key',
      'Expression time range start must precede end.',
    );
    return null;
  }
  const timing = (expr: typeof entry.startTime) =>
    compileExprTime(expr, duration, state, context) as TypedExpressionEntry['startTime'] | null;
  let aperture = null;
  if (entry.aperture) {
    const close = timing(entry.aperture.close);
    const reopen = timing(entry.aperture.reopen);
    const stagger = timing(entry.aperture.stagger);
    if (!close || !reopen || !stagger) return null;
    aperture = freeze({ stages: entry.aperture.stages, close, reopen, stagger });
  }
  return freeze({
    aperture,
    startTime: startTime as TypedExpressionEntry['startTime'],
    endTime: endTime as TypedExpressionEntry['endTime'],
    variant: entry.variant,
    span: entry.span,
  });
};

const buildExpressions = (
  context: AssemblyContext,
  state: AssemblyState,
  duration: AssetNumberValue,
  declaration: AssetMotionDecl,
): readonly TypedMotionExpression[] => {
  if (!declaration.expressions) return freeze([]);
  const schedules: TypedMotionExpression[] = [];
  const slots = new Set<string>();
  for (const exp of declaration.expressions) {
    if (slots.has(exp.slot)) {
      context.issue(
        state.path,
        exp.span,
        'asset.duplicate-expression-schedule',
        `A motion may define only one expression schedule for slot "${exp.slot}".`,
      );
      continue;
    }
    slots.add(exp.slot);
    const entries = exp.entries
      .map((entry) => compileExprEntry(entry, duration, state, context))
      .filter((item): item is TypedExpressionEntry => item !== null);
    schedules.push(freeze({ slot: exp.slot, entries: freeze(entries), span: exp.span }));
  }
  return freeze(schedules);
};

const value = (
  context: AssemblyContext,
  state: AssemblyState,
  property: AssetPropertyDecl | undefined,
  type: AssetValueType,
  owner: AssetMotionDecl,
): AssetValue | null => {
  if (property === undefined) {
    context.issue(
      state.path,
      owner.span,
      'asset.missing-motion-property',
      `Motion requires an explicit ${type} property.`,
    );
    return null;
  }
  return compileAndEvaluateHirExpression(
    property.value,
    type,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
};

const positive = (number: AssetNumberValue | null): number is AssetNumberValue =>
  number !== null && number.value.numerator > 0n;

const validateKeyframeOrder = (
  context: AssemblyContext,
  state: AssemblyState,
  span: AssetMotionDecl['tracks'][number]['keyframes'][number]['time']['span'],
  time: AssetNumberValue,
  duration: AssetNumberValue,
  previous: AssetNumberValue | null,
): void => {
  if (!withinDuration(time.value, time.value, duration.value)) {
    context.issue(
      state.path,
      span,
      'asset.invalid-motion-key',
      'Motion key time must lie within the declared duration.',
    );
  }
  if (previous !== null && !exactLess(previous.value, time.value)) {
    context.issue(
      state.path,
      span,
      'asset.invalid-motion-key',
      'Motion key times must be strictly increasing.',
    );
  }
};

const buildKeyframe = (
  context: AssemblyContext,
  state: AssemblyState,
  key: AssetMotionDecl['tracks'][number]['keyframes'][number],
  property: TypedMotionTrack['property'],
  duration: AssetNumberValue,
  previous: AssetNumberValue | null,
): TypedMotionKey | null => {
  const time = evalNumber(context, state, key.time, 'second');
  const typedVector = evaluateChannelValue(context, state, property, key.value);
  if (time === null || typedVector === null) return null;
  validateKeyframeOrder(context, state, key.time.span, time, duration, previous);
  return freeze({
    time: time as TypedMotionKey['time'],
    value: typedVector,
    interpolation: key.interpolation,
    curve: lowerCurveSpec(context, state, key.curve),
    span: key.span,
  });
};

const buildTrack = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  track: AssetMotionDecl['tracks'][number],
): TypedMotionTrack | null => {
  const joint = rig.joints[track.target];
  if (track.target.includes('/') || joint === undefined) {
    context.issue(
      state.path,
      track.span,
      'asset.motion-target',
      'Reusable motions target one semantic joint in their nominal rig.',
    );
    return null;
  }
  if (!joint.channels.includes(track.property)) {
    context.issue(
      state.path,
      track.span,
      'asset.motion-channel',
      `Rig joint "${track.target}" does not expose ${track.property}.`,
    );
  }
  const keys: TypedMotionKey[] = [];
  let previous: AssetNumberValue | null = null;
  for (const key of track.keyframes) {
    const typedKey = buildKeyframe(context, state, key, track.property, duration, previous);
    if (typedKey === null) continue;
    previous = typedKey.time;
    keys.push(typedKey);
  }
  if (keys.length === 0) {
    context.issue(
      state.path,
      track.span,
      'asset.invalid-motion-key',
      'Every motion track requires at least one valid key.',
    );
  }
  return freeze({
    target: track.target,
    property: track.property,
    keyframes: freeze(keys),
    span: track.span,
  });
};

interface ValidatedMotionHeader {
  readonly duration: AssetNumberValue;
  readonly fps: AssetIntegerValue;
  readonly loop: TypedMotion['loop'];
  readonly purpose?: TypedMotion['purpose'];
  readonly restRelative: AssetBooleanValue;
}

const readMotionLoop = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
  fields: ReadonlyMap<string, AssetPropertyDecl>,
): TypedMotion['loop'] | null => {
  const loopExpr = fields.get('loop')?.value;
  const loopName = loopExpr?.kind === 'name' ? loopExpr.value : null;
  const allowed = modelSchemas.motion.fields.loop.type.values;
  const match = allowed.find((name) => name === loopName);
  if (match) return match;
  const suggestion = loopName ? choices(loopName, allowed) : undefined;
  context.issue(
    state.path,
    loopExpr?.span ?? declaration.span,
    'asset.invalid-motion-loop',
    `Motion loop must be one of ${allowed.join(', ')}.`,
    docsHint('animation'),
    suggestion,
  );
  return null;
};

const validateMotionScalars = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
  duration: AssetNumberValue | null,
  fps: AssetNumberValue | null,
  restRelative: AssetBooleanValue | null,
): void => {
  if (!positive(duration)) {
    context.issue(
      state.path,
      declaration.span,
      'asset.invalid-motion-duration',
      'Motion duration must be positive.',
    );
  }
  if (
    !positive(fps) ||
    fps.value.denominator !== 1n ||
    fps.value.numerator > BigInt(ASSET_BUDGET.motionFps)
  ) {
    context.issue(
      state.path,
      declaration.span,
      'asset.invalid-motion-fps',
      `Motion fps must be an integer from 1 through ${ASSET_BUDGET.motionFps}.`,
    );
  }
  if (restRelative?.value !== true) {
    context.issue(
      state.path,
      declaration.span,
      'asset.motion-space',
      'Reusable rig motion must explicitly be rest-space relative.',
    );
  }
};

const validateMotionHeader = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
): ValidatedMotionHeader | null => {
  const fields = new Map(declaration.properties.map((p) => [p.name, p]));
  const durationValue = value(context, state, fields.get('duration'), 'second', declaration);
  const fpsValue = value(context, state, fields.get('fps'), 'integer', declaration);
  const restField = fields.get('rest_relative');
  const restValue =
    restField === undefined
      ? assetBooleanValue(true)
      : value(context, state, restField, 'bool', declaration);
  const duration =
    durationValue?.kind === 'number' && durationValue.type === 'second' ? durationValue : null;
  const fps = fpsValue?.kind === 'number' && fpsValue.type === 'integer' ? fpsValue : null;
  const restRelative = restValue?.kind === 'boolean' ? restValue : null;
  validateMotionScalars(context, state, declaration, duration, fps, restRelative);
  const purposeExpr = fields.get('purpose')?.value;
  const purpose = modelSchemas.motion.fields.purpose.type.values.find(
    (p) => purposeExpr?.kind === 'name' && p === purposeExpr.value,
  );
  const loop = readMotionLoop(context, state, declaration, fields);
  if (duration === null || fps === null || restRelative === null || loop === null) return null;
  if (!withinFrameBudget(duration.value, fps.value)) {
    context.issue(
      state.path,
      fields.get('duration')?.span ?? declaration.span,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${ASSET_BUDGET.motionFrames} frames.`,
    );
    return null;
  }
  return {
    duration,
    fps: fps as AssetIntegerValue,
    loop,
    purpose,
    restRelative: restRelative as AssetBooleanValue,
  };
};

export const buildMotion = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  rigs: Readonly<Record<string, TypedRigContract>>,
): TypedMotion | null => {
  const declaration = entry.declaration as AssetMotionDecl;
  const rigEntry = context.resolve(state, declaration.rig, 'rig-contract');
  const rig = rigEntry === null ? null : rigs[rigEntry.symbol.key];
  if (rigEntry === null) return null;
  if (!rig) {
    context.issue(
      state.path,
      declaration.rig.span,
      'asset.internal-reference',
      'Resolved rig contract is missing from the typed HIR index.',
    );
    return null;
  }
  const header = validateMotionHeader(context, state, declaration);
  if (header === null) return null;
  const buildTrackFn = (track: AssetMotionDecl['tracks'][number]) =>
    buildTrack(context, state, rig, header.duration, track);
  const poses = buildPoses(context, state, rig, declaration.poses);
  const poseIds = new Set(poses.map((p) => p.id));
  const expressions = buildExpressions(context, state, header.duration, declaration);
  return freeze({
    symbol: entry.symbol,
    rig: rig.symbol,
    duration: header.duration as TypedMotion['duration'],
    fps: header.fps,
    loop: header.loop,
    ...(header.purpose && { purpose: header.purpose }),
    restRelative: header.restRelative,
    tracks: collectMotionTracks(context, state, declaration.tracks, buildTrackFn),
    layers: buildLayers(
      context,
      state,
      rig,
      poseIds,
      header.duration,
      declaration.layers,
      buildTrackFn,
    ),
    waves: buildWaves(context, state, rig, declaration.waves),
    poses,
    poseKeys: buildPoseKeys(context, state, poseIds, header.duration, declaration.poseKeys),
    iks: buildMotionIks(context, state, rig, header.duration, declaration.iks),
    secondaries: buildSecondaries(context, state, rig, declaration.secondaries),
    combat: buildCombatOps(context, state, rig, header.duration, declaration.combatOps),
    cues: buildCues(context, state, rig, header.duration, declaration.cues),
    ...(expressions.length > 0 ? { expressions } : {}),
    span: declaration.span,
  });
};
