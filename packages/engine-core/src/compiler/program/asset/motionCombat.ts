import { freeze } from '../../../immutable';
import { formatDidYouMean } from '../../../project/source/suggest';
import { compareText } from '@ashfox/internal-contracts';
import {
  GAIT_KINDS,
  type CombatOps,
  type CueEvent,
  type GaitKind,
  type GaitSpec,
  type HitstopOp,
  type RecoilOp,
  type SmearOp,
  type SquashOp,
} from '../../../animation/contract';
import type {
  AssetCombatOpDecl,
  AssetCueDecl,
  AssetMotionLayerDecl,
  AssetPropertyDecl,
  AssetValueType,
} from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { AssemblyContext, AssemblyState } from './assembly';
import { compileAndEvaluateHirExpression } from './hirValues';
import { compileAssetExpression } from './value/compile';
import { evaluateAssetExpression } from './value/evaluate';
import type { AssetValue } from './value/contract';
import type { TypedRigContract } from './contract';
import {
  checkGaitAnchor,
  checkJointChannel,
  checkTimeWindow,
  resolveGaitMapping,
} from './motionAuthoring';
import { GAIT_FOOT_ROLES, GAIT_JOINT_ROLES } from '../../../animation/contract';

const toFloat = (value: Extract<AssetValue, { readonly kind: 'number' }>): number =>
  Number(value.value.numerator) / Number(value.value.denominator);

const evalScalar = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
  expectedType: AssetValueType,
): number | null => {
  const val = compileAndEvaluateHirExpression(
    expr,
    expectedType,
    new Map(),
    new Map(),
    state.path,
    context.issue,
  );
  return val?.kind === 'number' ? toFloat(val) : null;
};

const evalOptional = (
  context: AssemblyContext,
  state: AssemblyState,
  prop: AssetPropertyDecl | undefined,
  types: readonly AssetValueType[],
): number | undefined => {
  if (!prop) return undefined;
  const val = compileAndEvaluateHirExpression(
    prop.value,
    types[0]!,
    new Map(),
    new Map(),
    state.path,
    () => {},
  );
  if (val?.kind === 'number') return toFloat(val);
  if (types.length > 1) return evalScalar(context, state, prop.value, types[1]!) ?? undefined;
  return evalScalar(context, state, prop.value, types[0]!) ?? undefined;
};

const propName = (prop: AssetPropertyDecl | undefined): string | null =>
  prop?.value.kind === 'name' ? prop.value.value : null;

const axisOr = (prop: AssetPropertyDecl | undefined): 'x' | 'y' | 'z' | undefined => {
  const v = propName(prop);
  return v === 'x' || v === 'y' || v === 'z' ? v : undefined;
};

const buildSquashOp = (
  context: AssemblyContext,
  state: AssemblyState,
  joint: string,
  map: Map<string, AssetPropertyDecl>,
): SquashOp => {
  const duration = evalOptional(context, state, map.get('duration'), ['second']);
  const pivotHeight = evalOptional(context, state, map.get('pivot'), ['unit']);
  return freeze({
    kind: 'squash',
    jointId: joint,
    at: evalOptional(context, state, map.get('at'), ['second']) ?? 0,
    ...(duration !== undefined ? { duration } : {}),
    axis: axisOr(map.get('axis')) ?? 'y',
    amount: evalOptional(context, state, map.get('amount'), ['ratio']) ?? -0.15,
    ...(pivotHeight !== undefined ? { pivotHeight } : {}),
  });
};

const buildSmearOp = (
  context: AssemblyContext,
  state: AssemblyState,
  joint: string,
  op: AssetCombatOpDecl,
  map: Map<string, AssetPropertyDecl>,
): SmearOp => {
  const start = op.timeRange ? (evalScalar(context, state, op.timeRange[0], 'second') ?? 0) : 0;
  const end = op.timeRange
    ? (evalScalar(context, state, op.timeRange[1], 'second') ?? start + 0.05)
    : start + 0.05;
  const axis = axisOr(map.get('axis'));
  return freeze({
    kind: 'smear',
    jointId: joint,
    start,
    end,
    stretch: evalOptional(context, state, map.get('stretch'), ['ratio']) ?? 1.5,
    ...(axis ? { axis } : {}),
  });
};

const buildRecoilOp = (
  context: AssemblyContext,
  state: AssemblyState,
  joint: string,
  map: Map<string, AssetPropertyDecl>,
): RecoilOp => {
  const impProp = map.get('impulse');
  let impulseDeg: readonly [number, number, number] = [-10, 0, 0];
  if (impProp) {
    const vec = compileAndEvaluateHirExpression(
      impProp.value,
      'vec3<degree>',
      new Map(),
      new Map(),
      state.path,
      context.issue,
    );
    if (vec?.kind === 'vector' && vec.values.length === 3) {
      impulseDeg = [
        toFloat(vec.values[0]!),
        toFloat(vec.values[1]!),
        toFloat(vec.values[2]!),
      ] as const;
    }
  }
  return freeze({
    kind: 'recoil',
    jointId: joint,
    at: evalOptional(context, state, map.get('at'), ['second']) ?? 0,
    impulseDeg,
    decay: evalOptional(context, state, map.get('decay'), ['second']) ?? 0.18,
  });
};

/** A hitstop shake writes position on its joint, else on every root/pelvis-role joint. */
const checkShakeLanding = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  joint: string | null,
  op: AssetCombatOpDecl,
): void => {
  if (joint !== null) {
    if (rig.joints[joint] !== undefined) {
      checkJointChannel(context, state, rig, joint, 'position', op.span);
    }
    return;
  }
  const landing = Object.values(rig.joints).filter((j) => j.role === 'root' || j.role === 'pelvis');
  if (landing.some((j) => j.channels.includes('position'))) return;
  context.issue(
    state.path,
    op.span,
    'asset.motion-channel',
    'Hitstop shake lands on root/pelvis-role joints, but none exposes position; name a joint with position or set shake = 0u.',
  );
};

interface CombatBuckets {
  readonly squashes: SquashOp[];
  readonly smears: SmearOp[];
  readonly hitstops: HitstopOp[];
  readonly recoils: RecoilOp[];
}

const buildHitstopOp = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  joint: string | null,
  op: AssetCombatOpDecl,
  map: Map<string, AssetPropertyDecl>,
): HitstopOp => {
  const hitstop: HitstopOp = freeze({
    kind: 'hitstop',
    at: evalOptional(context, state, map.get('at'), ['second']) ?? 0,
    hold: evalOptional(context, state, map.get('hold'), ['second']) ?? 0.06,
    shake: evalOptional(context, state, map.get('shake'), ['unit']) ?? 0.25,
    ...(joint ? { jointId: joint } : {}),
  });
  if (hitstop.shake !== 0) checkShakeLanding(context, state, rig, joint, op);
  return hitstop;
};

const appendCombatOp = (
  op: AssetCombatOpDecl,
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  buckets: CombatBuckets,
): void => {
  const map = new Map(op.properties.map((p) => [p.name, p]));
  const joint = op.target ?? propName(map.get('joint'));
  const knownJoint = joint !== null && rig.joints[joint] !== undefined;
  if (joint !== null && !knownJoint) {
    context.issue(state.path, op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
  }
  if (op.kind === 'hitstop') {
    buckets.hitstops.push(buildHitstopOp(context, state, rig, joint, op, map));
    return;
  }
  if (!joint) return;
  if (knownJoint) {
    checkJointChannel(
      context,
      state,
      rig,
      joint,
      op.kind === 'recoil' ? 'rotation' : 'scale',
      op.span,
    );
  }
  if (op.kind === 'squash') buckets.squashes.push(buildSquashOp(context, state, joint, map));
  else if (op.kind === 'smear') buckets.smears.push(buildSmearOp(context, state, joint, op, map));
  else if (op.kind === 'recoil') buckets.recoils.push(buildRecoilOp(context, state, joint, map));
};

export const buildCombatOps = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  ops: readonly AssetCombatOpDecl[],
): CombatOps => {
  const buckets: CombatBuckets = { squashes: [], smears: [], hitstops: [], recoils: [] };
  for (const op of ops) appendCombatOp(op, context, state, rig, buckets);
  return freeze({
    ...(buckets.squashes.length ? { squashes: freeze(buckets.squashes) } : {}),
    ...(buckets.smears.length ? { smears: freeze(buckets.smears) } : {}),
    ...(buckets.hitstops.length ? { hitstops: freeze(buckets.hitstops) } : {}),
    ...(buckets.recoils.length ? { recoils: freeze(buckets.recoils) } : {}),
  });
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const compileCueExpression = (expr: ProgramExpr) => {
  const environment = new Map();
  const inferred = compileAssetExpression(expr, environment);
  // A decimal added to a percentage needs ratio context to match its unit.
  if (
    !inferred.ok &&
    inferred.diagnostics.every(({ code }) => code === 'asset.value.unit-mismatch')
  ) {
    const contextual = compileAssetExpression(expr, environment, 'ratio');
    return contextual.ok ? contextual : inferred;
  }
  // Plain fractions need a concrete scalar type before evaluation. Division
  // can require that context during compilation, even inside a larger sum.
  const needsContext = inferred.ok
    ? inferred.value.type === 'plain'
    : inferred.diagnostics.every(({ code }) => code === 'asset.value.invalid-type');
  return needsContext ? compileAssetExpression(expr, environment, 'ratio') : inferred;
};

const evalCueProp = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
): CueScalar | null => {
  // Bare identifiers are authored labels, not variable references.
  if (expr.kind === 'name') return expr.value;
  const typed = compileCueExpression(expr);
  const result = typed.ok ? evaluateAssetExpression(typed.value, new Map()) : typed;
  if (!result.ok) {
    for (const { code, message } of result.diagnostics) {
      context.issue(state.path, expr.span, code, message);
    }
    return null;
  }
  const value = result.value;
  if (value.kind === 'vector') {
    context.issue(
      state.path,
      expr.span,
      'asset.invalid-property',
      'Cue payloads require scalar values.',
    );
    return null;
  }
  return value.kind === 'number' ? toFloat(value) : value.value;
};

const buildCuePayload = (
  context: AssemblyContext,
  state: AssemblyState,
  props: readonly AssetPropertyDecl[],
): CueEvent['payload'] => {
  if (props.length === 0) return undefined;
  const entries: Record<string, CueScalar> = {};
  let valid = true;
  for (const prop of props) {
    const value = evalCueProp(context, state, prop.value);
    if (value === null) valid = false;
    else entries[prop.name] = value;
  }
  return valid ? freeze(entries) : undefined;
};

const buildSingleCue = (
  cue: AssetCueDecl,
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: number,
): CueEvent => {
  const time = evalScalar(context, state, cue.time, 'second') ?? 0;
  const endTime = cue.endTime
    ? (evalScalar(context, state, cue.endTime, 'second') ?? undefined)
    : undefined;
  checkTimeWindow(context, state, cue.span, `Cue "${cue.name}"`, time, endTime ?? time, duration);
  const unknownAnchor =
    cue.anchor !== null &&
    rig.anchors[cue.anchor] === undefined &&
    rig.joints[cue.anchor] === undefined;
  if (unknownAnchor) {
    const candidates = [...Object.keys(rig.anchors), ...Object.keys(rig.joints)].sort(compareText);
    context.issue(
      state.path,
      cue.span,
      'asset.invalid-property',
      `Unknown cue anchor or joint "${cue.anchor}".${formatDidYouMean(cue.anchor, candidates, 3)}`,
    );
  }
  const payload = buildCuePayload(context, state, cue.payload);
  return freeze({
    kind: cue.cueKind,
    time,
    ...(endTime !== undefined ? { endTime } : {}),
    name: cue.name,
    ...(cue.anchor !== null ? { anchor: cue.anchor } : {}),
    ...(payload ? { payload } : {}),
  });
};

export const buildCues = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: number,
  cues: readonly AssetCueDecl[],
): readonly CueEvent[] =>
  freeze(cues.map((cue) => buildSingleCue(cue, context, state, rig, duration)));

const GAIT_SCALARS: ReadonlyArray<readonly [string, string, readonly AssetValueType[]]> = [
  ['stride', 'stride', ['unit', 'ratio']],
  ['lift', 'lift', ['unit', 'ratio']],
  ['bounce', 'bounce', ['unit', 'ratio']],
  ['hip_sway', 'hipSway', ['unit', 'ratio']],
  ['counter_twist', 'counterTwist', ['degree', 'ratio']],
  ['lean', 'lean', ['degree', 'ratio']],
  ['arm_swing', 'armSwing', ['degree', 'ratio']],
];

const GAIT_STRINGS = [
  ['footstep_sound', 'footstepSound', null],
  ['left_foot_anchor', 'leftFootAnchor', 'left'],
  ['right_foot_anchor', 'rightFootAnchor', 'right'],
] as const;

const GAIT_PROPS: readonly string[] = [
  ...GAIT_SCALARS.map(([name]) => name),
  ...GAIT_STRINGS.map(([name]) => name),
  ...GAIT_JOINT_ROLES,
  ...GAIT_FOOT_ROLES,
];

const readGaitText = (
  context: AssemblyContext,
  state: AssemblyState,
  prop: AssetPropertyDecl,
): string | null => {
  const { value } = prop;
  if (value.kind === 'string' || (value.kind === 'name' && value.value !== 'none')) {
    return value.value;
  }
  context.issue(
    state.path,
    prop.span,
    'asset.invalid-property',
    `Gait ${prop.name} requires a name or string. Only joint and limb roles support none.`,
  );
  return null;
};

const readGaitFields = (
  context: AssemblyContext,
  state: AssemblyState,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  rig: TypedRigContract,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
): Record<string, string | number> => {
  const fields: Record<string, string | number> = {};
  for (const [propKey, outKey, types] of GAIT_SCALARS) {
    const val = evalOptional(context, state, map.get(propKey), types);
    if (val !== undefined) fields[outKey] = val;
  }
  for (const [propKey, outKey, side] of GAIT_STRINGS) {
    const prop = map.get(propKey);
    const text = prop === undefined ? undefined : readGaitText(context, state, prop);
    if (text === null) continue;
    if (text !== undefined) fields[outKey] = text;
    if (side !== null && (prop || gait.kind !== 'avian_glide')) {
      checkGaitAnchor(context, state, rig, side, text, prop?.span ?? gait.span);
    }
  }
  return fields;
};

export const buildGaitSpec = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
): GaitSpec | null => {
  if (!(GAIT_KINDS as readonly string[]).includes(gait.kind)) {
    context.issue(
      state.path,
      gait.span,
      'asset.invalid-property',
      `Unknown gait "${gait.kind}".${formatDidYouMean(gait.kind, GAIT_KINDS)}`,
    );
    return null;
  }
  for (const prop of gait.properties) {
    if (GAIT_PROPS.includes(prop.name)) continue;
    context.issue(
      state.path,
      prop.span,
      'asset.invalid-property',
      `Unknown gait property "${prop.name}".${formatDidYouMean(prop.name, GAIT_PROPS)}`,
    );
  }
  const map = new Map(gait.properties.map((p) => [p.name, p]));
  const mapping = resolveGaitMapping(context, state, rig, map, gait.span);
  const fields = readGaitFields(context, state, map, rig, gait);
  return freeze({
    kind: gait.kind as GaitKind,
    ...fields,
    joints: mapping.joints,
    feet: mapping.feet,
  } as GaitSpec);
};
