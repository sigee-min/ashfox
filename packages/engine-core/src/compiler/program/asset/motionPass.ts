import { freeze } from '../../../immutable';
import {
  CURVE_KINDS,
  WAVE_KINDS,
  type CurveKind,
  type CurveSpec,
  type SecondarySpec,
  type WaveKind,
  type WaveSpec,
} from '../../../animation/contract';
import { buildGaitSpec } from './motionCombat';
import {
  checkIkLimb,
  checkJointChannel,
  checkLayerWeight,
  checkTimeWindow,
  readLayerProps,
} from './motionAuthoring';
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
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { AssemblyContext, AssemblyState } from './assembly';
import { compileAndEvaluateHirExpression } from './hirValues';
import type { AssetNumberValue } from './value/contract';
import type {
  TypedMotionIk,
  TypedMotionLayer,
  TypedMotionTrack,
  TypedPose,
  TypedPoseEntry,
  TypedPoseKey,
  TypedRigContract,
  TypedWaveBinding,
} from './contract';

const channelTypes = {
  position: 'vec3<unit>',
  rotation: 'vec3<degree>',
  scale: 'vec3<ratio>',
} as const satisfies Record<AssetMotionChannel, TypedPoseEntry['value']['type']>;

export const evaluateChannelValue = (
  context: AssemblyContext,
  state: AssemblyState,
  property: AssetMotionChannel,
  expression: ProgramExpr,
): TypedPoseEntry['value'] | null => {
  const expected = channelTypes[property];
  const value = compileAndEvaluateHirExpression(
    expression,
    expected,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  if (value?.kind !== 'vector' || value.type !== expected) return null;
  if (property === 'scale' && value.values.some((component) => component.value.numerator <= 0n)) {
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

const toFloat = (number: AssetNumberValue): number =>
  Number(number.value.numerator) / Number(number.value.denominator);

const evalScalar = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  type: AssetValueType,
): number | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    type,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  return val?.kind === 'number' ? toFloat(val) : null;
};

const evalOptionalScalar = (
  context: AssemblyContext,
  state: AssemblyState,
  prop: AssetPropertyDecl | undefined,
  types: readonly AssetValueType[],
): number | undefined => {
  if (prop === undefined) return undefined;
  for (const type of types) {
    const res = compileAndEvaluateHirExpression(
      prop.value,
      type,
      new Map(),
      new Map(),
      state.path,
      () => {},
    );
    if (res?.kind === 'number') return toFloat(res);
  }
  const first = compileAndEvaluateHirExpression(
    prop.value,
    types[0]!,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  return first?.kind === 'number' ? toFloat(first) : undefined;
};

export const lowerCurveSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  curve: AssetCurveDecl,
): CurveSpec => {
  if (curve.name === 'catmullrom') return freeze({ kind: 'smooth' as CurveKind });
  const kind = (CURVE_KINDS as readonly string[]).includes(curve.name)
    ? (curve.name as CurveKind)
    : 'linear';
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
      arg.name === null
        ? parameters[positional++]
        : parameters.find((parameter) => parameter === arg.name);
    if (name === undefined) {
      const message =
        arg.name === null
          ? `Too many positional arguments for ${kind}. Expected at most ${parameters.length}.`
          : `Unknown ${kind} argument "${arg.name}". Expected one of ${parameters.join(', ')}.`;
      context.issue(state.path, arg.span, 'asset.invalid-property', message);
    } else if (bound.has(name)) {
      context.issue(
        state.path,
        arg.span,
        'asset.duplicate-property',
        `Duplicate ${kind} argument "${name}".`,
      );
    } else {
      bound.set(name, arg.value);
    }
  }
  return bound.size === args.length ? bound : null;
};

const lowerWave = (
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
  if (kind === 'breath') {
    return freeze({ kind, period: period ?? 2.5, inhale: scalar('inhale', 'ratio') ?? 0.42 });
  }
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

const buildWaveSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetWaveBindingDecl,
  scaleFallback: number,
): { readonly spec: WaveSpec; readonly scale: number } | null => {
  const rawKind = decl.waveKind ?? 'breath';
  if (!(WAVE_KINDS as readonly string[]).includes(rawKind)) {
    context.issue(
      state.path,
      decl.span,
      'asset.invalid-property',
      `Unknown wave kind "${rawKind}".`,
    );
    return null;
  }
  const kind = rawKind as WaveKind;
  const args = bindWaveArgs(context, state, kind, decl.args);
  if (!args) return null;
  const spec = lowerWave(context, state, kind, decl.property, args);
  return { spec, scale: scaleFallback };
};

export const buildWaves = (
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
    const built = buildWaveSpec(context, state, decl, scale);
    if (built === null) continue;
    result.push(
      freeze({
        target: decl.target,
        property: decl.property,
        axis: decl.axis,
        spec: built.spec,
        scale: built.scale,
        span: decl.span,
      }),
    );
  }
  return freeze(result);
};

const channelScope = (context: AssemblyContext, state: AssemblyState) => {
  const seen = new Set<string>();
  return ({
    target,
    property,
    span,
  }: AssetMotionDecl['tracks'][number] | AssetPoseDecl['entries'][number]): boolean => {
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
};

export const collectMotionTracks = (
  context: AssemblyContext,
  state: AssemblyState,
  tracks: AssetMotionDecl['tracks'],
  buildTrackFn: (track: AssetMotionDecl['tracks'][number]) => TypedMotionTrack | null,
): readonly TypedMotionTrack[] => {
  const claimChannel = channelScope(context, state);
  const result: TypedMotionTrack[] = [];
  for (const track of tracks) {
    if (!claimChannel(track)) continue;
    const typed = buildTrackFn(track);
    if (typed !== null) result.push(typed);
  }
  return freeze(result);
};

export const buildPoses = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  poses: readonly AssetPoseDecl[],
): readonly TypedPose[] => {
  const result: TypedPose[] = [];
  const seen = new Set<string>();
  for (const pose of poses) {
    if (seen.has(pose.id)) {
      context.issue(
        state.path,
        pose.span,
        'asset.duplicate-property',
        `Duplicate pose "${pose.id}".`,
      );
    }
    seen.add(pose.id);
    const entries: TypedPoseEntry[] = [];
    const claimChannel = channelScope(context, state);
    for (const entry of pose.entries) {
      if (!claimChannel(entry)) continue;
      if (!checkJointChannel(context, state, rig, entry.target, entry.property, entry.span))
        continue;
      const value = evaluateChannelValue(context, state, entry.property, entry.value);
      if (value !== null) {
        entries.push(
          freeze({ target: entry.target, property: entry.property, value, span: entry.span }),
        );
      }
    }
    result.push(freeze({ id: pose.id, entries: freeze(entries), span: pose.span }));
  }
  return freeze(result);
};

export const buildPoseKeys = (
  context: AssemblyContext,
  state: AssemblyState,
  poseIds: ReadonlySet<string>,
  duration: AssetNumberValue,
  keys: readonly AssetPoseKeyDecl[],
): readonly TypedPoseKey[] => {
  const result: TypedPoseKey[] = [];
  for (const pk of keys) {
    const t = compileAndEvaluateHirExpression(
      pk.time,
      'second',
      new Map(),
      new Map(),
      state.path,
      context.issue,
    );
    if (!poseIds.has(pk.poseId)) {
      context.issue(state.path, pk.span, 'asset.invalid-property', `Unknown pose "${pk.poseId}".`);
    }
    if (t?.kind !== 'number' || t.type !== 'second') continue;
    if (toFloat(t) < 0 || toFloat(t) > toFloat(duration)) {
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

export const buildLayers = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  poseIds: ReadonlySet<string>,
  duration: AssetNumberValue,
  layers: readonly AssetMotionLayerDecl[],
  buildTrackFn: (track: AssetMotionDecl['tracks'][number]) => TypedMotionTrack | null,
): readonly TypedMotionLayer[] =>
  freeze(
    layers.map((layer) => {
      const props = new Map(layer.properties.map((p) => [p.name, p]));
      const { mode, mask, mirrorMode } = readLayerProps(context, state, rig, layer);
      const weight = evalOptionalScalar(context, state, props.get('weight'), ['ratio']) ?? 1;
      checkLayerWeight(context, state, layer, weight);
      return freeze({
        id: layer.id,
        mode,
        weight,
        mask,
        mirrorMode,
        gait: layer.gait ? buildGaitSpec(context, state, rig, layer.gait) : null,
        tracks: collectMotionTracks(context, state, layer.tracks, buildTrackFn),
        waves: buildWaves(context, state, rig, layer.waves),
        poseKeys: buildPoseKeys(context, state, poseIds, duration, layer.poseKeys),
        span: layer.span,
      });
    }),
  );

export const buildMotionIks = (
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
        const s = evalScalar(context, state, sExpr, 'second');
        const e = evalScalar(context, state, eExpr, 'second');
        if (s === null || e === null) return [];
        const span = { ...sExpr.span, end: eExpr.span.end };
        checkTimeWindow(context, state, span, 'foot_lock', s, e, toFloat(duration));
        return [freeze({ start: s, end: e })];
      });
      return freeze({ limb: ik.limb, footLocks: freeze(footLocks), span: ik.span });
    }),
  );

export const buildSecondaries = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  secondaries: readonly AssetSecondaryDecl[],
): readonly SecondarySpec[] => {
  const result: SecondarySpec[] = [];
  for (const sec of secondaries) {
    if (sec.targetKind === 'chain' && rig.chains[sec.targetId] === undefined) {
      context.issue(
        state.path,
        sec.span,
        'asset.invalid-property',
        `Unknown rig chain "${sec.targetId}".`,
      );
    } else if (sec.targetKind === 'joint' && rig.joints[sec.targetId] === undefined) {
      context.issue(
        state.path,
        sec.span,
        'asset.motion-target',
        `Unknown rig joint "${sec.targetId}".`,
      );
    }
    const map = new Map(sec.properties.map((p) => [p.name, p]));
    const stiffness = evalOptionalScalar(context, state, map.get('stiffness'), ['ratio']) ?? 16;
    const damping = evalOptionalScalar(context, state, map.get('damping'), ['ratio']) ?? 0.35;
    const gravity = evalOptionalScalar(context, state, map.get('gravity'), ['ratio']);
    const drag = evalOptionalScalar(context, state, map.get('drag'), ['ratio']);
    const lagSeconds = evalOptionalScalar(context, state, map.get('lag'), ['second']);
    result.push(
      freeze({
        id: `${sec.targetKind}:${sec.targetId}`,
        targetKind: sec.targetKind,
        targetId: sec.targetId,
        stiffness,
        damping,
        ...(gravity !== undefined ? { gravity } : {}),
        ...(drag !== undefined ? { drag } : {}),
        ...(lagSeconds !== undefined ? { lagSeconds } : {}),
      }),
    );
  }
  return freeze(result);
};
