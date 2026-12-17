import { choices } from '@ashfox/internal-contracts';
import {
  CURVE_KINDS,
  type CurveKind,
  type CurveSpec,
  type SecondarySpec,
  type WaveKind,
  type WaveSpec,
} from '../../../animation/contract';
import { freeze } from '../../../immutable';
import type {
  AssetCurveDecl,
  AssetMotionChannel,
  AssetMotionDecl,
  AssetMotionIkDecl,
  AssetMotionLayerDecl,
  AssetPoseDecl,
  AssetPoseKeyDecl,
  AssetPropertyDecl,
  AssetSecondaryDecl,
  AssetValueType,
  AssetWaveBindingDecl,
} from '../../../project/program/asset/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import {
  ASSET_BUDGET,
  compileAndEvaluateHirExpression,
  evalNumber,
  evalOptionalScalar,
  evalScalar,
  toFloat,
  withinFrameBudget,
  type AssemblyContext,
  type AssemblyEntry,
  type AssemblyState,
  type AssetIntegerValue,
  type TypedExpressionEntry,
  type TypedMotion,
  type TypedMotionExpression,
  type TypedMotionIk,
  type TypedMotionKey,
  type TypedMotionLayer,
  type TypedMotionTrack,
  type TypedPose,
  type TypedPoseEntry,
  type TypedPoseKey,
  type TypedRigContract,
  type TypedWaveBinding,
} from './ir';
import {
  assetBooleanValue,
  type AssetBooleanValue,
  type AssetNumberValue,
  type AssetValue,
} from './value';

import {
  exactLess,
  withinDuration,
  checkJointChannel,
  checkTimeWindow,
  checkIkLimb,
  readLayerProps,
  buildGaitSpec,
  buildCombatOps,
  buildSingleCue,
} from './hirMotionCombat';

// ── Curves, waves, tracks, poses, layers, IKs, secondaries ───────────────────────────────────

const CHANNEL_TYPES = {
  position: 'vec3<unit>',
  rotation: 'vec3<degree>',
  scale: 'vec3<ratio>',
} as const satisfies Record<AssetMotionChannel, TypedPoseEntry['value']['type']>;

const evaluateChannelValue = (
  context: AssemblyContext,
  state: AssemblyState,
  property: AssetMotionChannel,
  expression: ProgramExpr,
): TypedPoseEntry['value'] | null => {
  const expected = CHANNEL_TYPES[property];
  const value = compileAndEvaluateHirExpression(
    expression,
    expected,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  if (value?.kind !== 'vector' || value.type !== expected) return null;
  if (property === 'scale' && value.values.some((c) => c.value.numerator <= 0n)) {
    context.issue(
      state.path,
      expression.span,
      'asset.invalid-motion-scale',
      'Motion scale values require strictly positive ratio components.',
    );
    return null;
  }
  return value as TypedPoseEntry['value'];
};

const lowerCurveSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  curve: AssetCurveDecl,
): CurveSpec => {
  if (curve.name === 'catmullrom') return freeze({ kind: 'smooth' as CurveKind });
  const kind = CURVE_KINDS.find((c) => c === curve.name) ?? 'linear';
  const params: number[] = [];
  for (const arg of curve.args) {
    const val = evalScalar(context, state, arg, 'ratio');
    if (val !== null) params.push(val);
  }
  return params.length > 0 ? freeze({ kind, params: freeze(params) }) : freeze({ kind });
};

const WAVE_PARAMETERS = {
  breath: ['period', 'inhale'],
  flap: ['period', 'down_ratio', 'com_lift'],
  simplex: ['freq', 'amp', 'seed', 'period'],
} as const satisfies Record<WaveKind, readonly string[]>;

type WaveParameter = (typeof WAVE_PARAMETERS)[WaveKind][number];

const bindWaveArgs = (
  context: AssemblyContext,
  state: AssemblyState,
  kind: WaveKind,
  args: AssetWaveBindingDecl['args'],
): ReadonlyMap<WaveParameter, ProgramExpr> | null => {
  const parameters: readonly WaveParameter[] = WAVE_PARAMETERS[kind];
  const bound = new Map<WaveParameter, ProgramExpr>();
  let positional = 0;
  for (const arg of args) {
    const name =
      arg.name === null ? parameters[positional++] : parameters.find((p) => p === arg.name);
    if (name === undefined) {
      context.issue(
        state.path,
        arg.span,
        'asset.invalid-property',
        arg.name === null
          ? `Too many positional arguments for ${kind}. Expected at most ${parameters.length}.`
          : `Unknown ${kind} argument "${arg.name}". Expected one of ${parameters.join(', ')}.`,
      );
    } else if (bound.has(name)) {
      context.issue(
        state.path,
        arg.span,
        'asset.duplicate-property',
        `Duplicate ${kind} argument "${name}".`,
      );
    } else bound.set(name, arg.value);
  }
  return bound.size === args.length ? bound : null;
};

const lowerWaveSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  kind: WaveKind,
  property: AssetWaveBindingDecl['property'],
  args: ReadonlyMap<WaveParameter, ProgramExpr>,
): WaveSpec => {
  const scalar = (name: WaveParameter, type: AssetValueType) => {
    const expr = args.get(name);
    return expr && evalScalar(context, state, expr, type);
  };
  const period = scalar('period', 'second');
  if (kind === 'breath')
    return freeze({
      kind,
      period: period ?? 2.5,
      inhale: scalar('inhale', 'ratio') ?? 0.42,
    });
  if (kind === 'flap') {
    const comLiftAmp = scalar('com_lift', 'unit');
    return freeze({
      kind,
      period: period ?? 0.42,
      downRatio: scalar('down_ratio', 'ratio') ?? 0.38,
      ...(comLiftAmp != null ? { comLiftAmp } : {}),
    });
  }
  return freeze({
    kind,
    period: period ?? 1,
    freq: scalar('freq', 'ratio') ?? 1.5,
    amp: scalar('amp', property === 'position' ? 'unit' : 'degree') ?? 1,
    seed: scalar('seed', 'integer') ?? 1,
  });
};

const buildWaves = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  waves: readonly AssetWaveBindingDecl[],
): readonly TypedWaveBinding[] => {
  const result: TypedWaveBinding[] = [];
  for (const decl of waves) {
    if (!checkJointChannel(context, state, rig, decl.target, decl.property, decl.span)) continue;
    const scaleType: AssetValueType =
      decl.property === 'position' ? 'unit' : decl.property === 'rotation' ? 'degree' : 'ratio';
    const scale = decl.scale ? (evalScalar(context, state, decl.scale, scaleType) ?? 1) : 1;
    const args = bindWaveArgs(context, state, decl.waveKind, decl.args);
    if (!args) continue;
    result.push(
      freeze({
        target: decl.target,
        property: decl.property,
        axis: decl.axis,
        spec: lowerWaveSpec(context, state, decl.waveKind, decl.property, args),
        scale,
        span: decl.span,
      }),
    );
  }
  return freeze(result);
};

const claimChannel = (
  seen: Set<string>,
  target: string,
  property: AssetMotionChannel,
  span: SourceSpan,
  context: AssemblyContext,
  state: AssemblyState,
): boolean => {
  const key = `${target}\u0000${property}`;
  if (seen.has(key)) {
    context.issue(
      state.path,
      span,
      'asset.duplicate-motion-track',
      `Channel "${target}.${property}" can be declared only once per motion, layer or pose.`,
    );
    return false;
  }
  seen.add(key);
  return true;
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
    const time = evalNumber(context, state, key.time, 'second');
    const typedVector = evaluateChannelValue(context, state, track.property, key.value);
    if (time === null || typedVector === null) continue;
    if (!withinDuration(time.value, time.value, duration.value)) {
      context.issue(
        state.path,
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key time must lie within the declared duration.',
      );
    }
    if (previous !== null && !exactLess(previous.value, time.value)) {
      context.issue(
        state.path,
        key.time.span,
        'asset.invalid-motion-key',
        'Motion key times must be strictly increasing.',
      );
    }
    previous = time;
    keys.push(
      freeze({
        time: time as TypedMotionKey['time'],
        value: typedVector,
        interpolation: key.interpolation,
        curve: lowerCurveSpec(context, state, key.curve),
        span: key.span,
      }),
    );
  }
  if (keys.length === 0)
    context.issue(
      state.path,
      track.span,
      'asset.invalid-motion-key',
      'Every motion track requires at least one valid key.',
    );
  return freeze({
    target: track.target,
    property: track.property,
    keyframes: freeze(keys),
    span: track.span,
  });
};

const collectMotionTracks = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  tracks: AssetMotionDecl['tracks'],
): readonly TypedMotionTrack[] => {
  const seen = new Set<string>();
  const result: TypedMotionTrack[] = [];
  for (const track of tracks) {
    if (!claimChannel(seen, track.target, track.property, track.span, context, state)) continue;
    const typed = buildTrack(context, state, rig, duration, track);
    if (typed !== null) result.push(typed);
  }
  return freeze(result);
};

const buildPoses = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  poses: readonly AssetPoseDecl[],
): readonly TypedPose[] => {
  const result: TypedPose[] = [];
  const seenPoses = new Set<string>();
  for (const pose of poses) {
    if (seenPoses.has(pose.id))
      context.issue(
        state.path,
        pose.span,
        'asset.duplicate-property',
        `Duplicate pose "${pose.id}".`,
      );
    seenPoses.add(pose.id);
    const entries: TypedPoseEntry[] = [];
    const seenChannels = new Set<string>();
    for (const entry of pose.entries) {
      if (!claimChannel(seenChannels, entry.target, entry.property, entry.span, context, state))
        continue;
      if (!checkJointChannel(context, state, rig, entry.target, entry.property, entry.span))
        continue;
      const value = evaluateChannelValue(context, state, entry.property, entry.value);
      if (value !== null)
        entries.push(
          freeze({
            target: entry.target,
            property: entry.property,
            value,
            span: entry.span,
          }),
        );
    }
    result.push(freeze({ id: pose.id, entries: freeze(entries), span: pose.span }));
  }
  return freeze(result);
};

const buildPoseKeys = (
  context: AssemblyContext,
  state: AssemblyState,
  poseIds: ReadonlySet<string>,
  duration: AssetNumberValue,
  keys: readonly AssetPoseKeyDecl[],
): readonly TypedPoseKey[] => {
  const result: TypedPoseKey[] = [];
  for (const pk of keys) {
    const t = evalNumber(context, state, pk.time, 'second');
    if (!poseIds.has(pk.poseId))
      context.issue(state.path, pk.span, 'asset.invalid-property', `Unknown pose "${pk.poseId}".`);
    if (t?.kind !== 'number' || t.type !== 'second') continue;
    if (!withinDuration(t.value, t.value, duration.value)) {
      context.issue(
        state.path,
        pk.time.span,
        'asset.invalid-motion-key',
        'Pose key time must lie within duration.',
      );
    }
    result.push(
      freeze({
        time: t as TypedPoseKey['time'],
        poseId: pk.poseId,
        curve: lowerCurveSpec(context, state, pk.curve),
        span: pk.span,
      }),
    );
  }
  return freeze(result);
};

const buildLayers = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  poseIds: ReadonlySet<string>,
  duration: AssetNumberValue,
  layers: readonly AssetMotionLayerDecl[],
): readonly TypedMotionLayer[] =>
  freeze(
    layers.map((layer) => {
      const props = new Map(layer.properties.map((p) => [p.name, p]));
      const { mode, mask, mirrorMode } = readLayerProps(context, state, rig, layer);
      const weight = evalOptionalScalar(context, state, props.get('weight'), ['ratio']) ?? 1;
      if (weight < 0 || weight > 1) {
        context.issue(
          state.path,
          props.get('weight')?.span ?? layer.span,
          'asset.invalid-property',
          'Layer weight must lie in 0..1.',
        );
      }
      return freeze({
        id: layer.id,
        mode,
        weight,
        mask,
        mirrorMode,
        gait: layer.gait ? buildGaitSpec(context, state, rig, layer.gait) : null,
        tracks: collectMotionTracks(context, state, rig, duration, layer.tracks),
        waves: buildWaves(context, state, rig, layer.waves),
        poseKeys: buildPoseKeys(context, state, poseIds, duration, layer.poseKeys),
        span: layer.span,
      });
    }),
  );

const buildMotionIks = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  iks: readonly AssetMotionIkDecl[],
): readonly TypedMotionIk[] =>
  freeze(
    iks.map((ik) => {
      checkIkLimb(context, state, rig, ik.limb, ik.span);
      const footLocks = ik.footLocks.flatMap(([sExpr, eExpr]) => {
        const s = evalNumber(context, state, sExpr, 'second');
        const e = evalNumber(context, state, eExpr, 'second');
        if (s === null || e === null) return [];
        const span = { ...sExpr.span, end: eExpr.span.end };
        return checkTimeWindow(context, state, span, 'foot_lock', s.value, e.value, duration.value)
          ? [freeze({ start: toFloat(s), end: toFloat(e) })]
          : [];
      });
      return freeze({
        limb: ik.limb,
        footLocks: freeze(footLocks),
        span: ik.span,
      });
    }),
  );

const checkSecondaryChannels = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  sec: AssetSecondaryDecl,
): void => {
  if (sec.targetKind === 'joint')
    checkJointChannel(context, state, rig, sec.targetId, 'rotation', sec.span);
  else if (!Object.hasOwn(rig.chains, sec.targetId)) {
    context.issue(
      state.path,
      sec.span,
      'asset.invalid-property',
      `Unknown rig chain "${sec.targetId}".`,
    );
  } else {
    for (const joint of rig.chains[sec.targetId]!.joints)
      checkJointChannel(context, state, rig, joint, 'rotation', sec.span);
  }
};

const buildSecondaries = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  secondaries: readonly AssetSecondaryDecl[],
): readonly SecondarySpec[] => {
  const result: SecondarySpec[] = [];
  for (const sec of secondaries) {
    checkSecondaryChannels(context, state, rig, sec);
    const map = new Map(sec.properties.map((p) => [p.name, p]));
    const gravity = evalOptionalScalar(context, state, map.get('gravity'), ['ratio']);
    const drag = evalOptionalScalar(context, state, map.get('drag'), ['ratio']);
    const lagSeconds = evalOptionalScalar(context, state, map.get('lag'), ['second']);
    result.push(
      freeze({
        id: `${sec.targetKind}:${sec.targetId}`,
        targetKind: sec.targetKind,
        targetId: sec.targetId,
        stiffness: evalOptionalScalar(context, state, map.get('stiffness'), ['ratio']) ?? 16,
        damping: evalOptionalScalar(context, state, map.get('damping'), ['ratio']) ?? 0.35,
        ...(gravity !== undefined ? { gravity } : {}),
        ...(drag !== undefined ? { drag } : {}),
        ...(lagSeconds !== undefined ? { lagSeconds } : {}),
      }),
    );
  }
  return freeze(result);
};

// ── Expression schedules & motion header ─────────────────────────────────────────────────────

const compileExprTime = (
  expr: ProgramExpr,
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
  let aperture = null;
  if (entry.aperture) {
    const close = compileExprTime(entry.aperture.close, duration, state, context) as
      TypedExpressionEntry['startTime'] | null;
    const reopen = compileExprTime(entry.aperture.reopen, duration, state, context) as
      TypedExpressionEntry['startTime'] | null;
    const stagger = compileExprTime(entry.aperture.stagger, duration, state, context) as
      TypedExpressionEntry['startTime'] | null;
    if (!close || !reopen || !stagger) return null;
    aperture = freeze({
      stages: entry.aperture.stages,
      close,
      reopen,
      stagger,
    });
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

const readRequiredMotionProp = (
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

const validateMotionScalars = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
  duration: AssetNumberValue | null,
  fps: AssetNumberValue | null,
  restRelative: AssetBooleanValue | null,
): void => {
  if (duration === null || duration.value.numerator <= 0n) {
    context.issue(
      state.path,
      declaration.span,
      'asset.invalid-motion-duration',
      'Motion duration must be positive.',
    );
  }
  if (
    fps === null ||
    fps.value.numerator <= 0n ||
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
  context.issue(
    state.path,
    loopExpr?.span ?? declaration.span,
    'asset.invalid-motion-loop',
    `Motion loop must be one of ${allowed.join(', ')}.`,
    docsHint('animation'),
    loopName ? choices(loopName, allowed) : undefined,
  );
  return null;
};

const validateMotionHeader = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetMotionDecl,
) => {
  const fields = new Map(declaration.properties.map((p) => [p.name, p]));
  const durVal = readRequiredMotionProp(
    context,
    state,
    fields.get('duration'),
    'second',
    declaration,
  );
  const fpsVal = readRequiredMotionProp(context, state, fields.get('fps'), 'integer', declaration);
  const restField = fields.get('rest_relative');
  const restVal =
    restField === undefined
      ? assetBooleanValue(true)
      : readRequiredMotionProp(context, state, restField, 'bool', declaration);
  const duration = durVal?.kind === 'number' && durVal.type === 'second' ? durVal : null;
  const fps = fpsVal?.kind === 'number' && fpsVal.type === 'integer' ? fpsVal : null;
  const restRelative = restVal?.kind === 'boolean' ? restVal : null;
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
  if (rigEntry === null) return null;
  const rig = rigs[rigEntry.symbol.key];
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
    tracks: collectMotionTracks(context, state, rig, header.duration, declaration.tracks),
    layers: buildLayers(context, state, rig, poseIds, header.duration, declaration.layers),
    waves: buildWaves(context, state, rig, declaration.waves),
    poses,
    poseKeys: buildPoseKeys(context, state, poseIds, header.duration, declaration.poseKeys),
    iks: buildMotionIks(context, state, rig, header.duration, declaration.iks),
    secondaries: buildSecondaries(context, state, rig, declaration.secondaries),
    combat: buildCombatOps(context, state, rig, header.duration, declaration.combatOps),
    cues: freeze(
      declaration.cues.flatMap(
        (cue) => buildSingleCue(cue, context, state, rig, header.duration) ?? [],
      ),
    ),
    ...(expressions.length > 0 ? { expressions } : {}),
    span: declaration.span,
  });
};
