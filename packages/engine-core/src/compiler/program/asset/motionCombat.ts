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
  at: number,
  map: Map<string, AssetPropertyDecl>,
): SquashOp => {
  const duration = evalOptional(context, state, map.get('duration'), ['second']);
  const pivotHeight = evalOptional(context, state, map.get('pivot'), ['unit']);
  return freeze({
    kind: 'squash',
    jointId: joint,
    at,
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
  start: number,
  end: number,
  map: Map<string, AssetPropertyDecl>,
): SmearOp => {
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
  at: number,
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
    at,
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
    checkJointChannel(context, state, rig, joint, 'position', op.span);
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

const buildHitstopOp = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  joint: string | null,
  op: AssetCombatOpDecl,
  at: number,
  map: Map<string, AssetPropertyDecl>,
): HitstopOp => {
  const hitstop: HitstopOp = freeze({
    kind: 'hitstop',
    at,
    hold: evalOptional(context, state, map.get('hold'), ['second']) ?? 0.06,
    shake: evalOptional(context, state, map.get('shake'), ['unit']) ?? 0.25,
    ...(joint ? { jointId: joint } : {}),
  });
  if (hitstop.shake !== 0) checkShakeLanding(context, state, rig, joint, op);
  return hitstop;
};

type CombatOp = HitstopOp | RecoilOp | SquashOp | SmearOp;

const combatWindow = (
  context: AssemblyContext,
  state: AssemblyState,
  op: AssetCombatOpDecl,
  map: ReadonlyMap<string, AssetPropertyDecl>,
): readonly [number, number] | null => {
  const at = map.get('at');
  const range = op.timeRange;
  if (map.has('range') || (op.kind === 'smear' ? at : range)) {
    const expected = op.kind === 'smear' ? 'a time range' : 'a scalar at time';
    context.issue(
      state.path,
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} requires ${expected} when timed.`,
    );
    return null;
  }
  if (!range && !at) return [0, op.kind === 'smear' ? 0.05 : 0];
  const start = evalScalar(context, state, range ? range[0] : at!.value, 'second');
  const end = range ? evalScalar(context, state, range[1], 'second') : start;
  if (start === null || end === null) return null;
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    context.issue(state.path, op.span, 'asset.invalid-motion-key', 'Combat times must be finite.');
    return null;
  }
  return [start, end];
};

const buildCombatOp = (
  context: AssemblyContext & { readonly invalid: boolean },
  state: AssemblyState,
  rig: TypedRigContract,
  duration: number,
  op: AssetCombatOpDecl,
): CombatOp | null => {
  const map = new Map(op.properties.map((p) => [p.name, p]));
  const joint = op.target ?? propName(map.get('joint'));
  if (joint !== null && !Object.hasOwn(rig.joints, joint)) {
    context.issue(state.path, op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
    return null;
  }
  const window = combatWindow(context, state, op, map);
  if (!window) return null;
  const [start, end] = window;
  checkTimeWindow(context, state, op.span, op.kind, start, end, duration);
  if (context.invalid) return null;
  if (op.kind === 'hitstop' && (joint !== null || !map.has('joint'))) {
    return buildHitstopOp(context, state, rig, joint, op, start, map);
  }
  if (joint === null) {
    context.issue(state.path, op.span, 'asset.motion-target', `${op.kind} requires a joint name.`);
    return null;
  }
  checkJointChannel(
    context,
    state,
    rig,
    joint,
    op.kind === 'recoil' ? 'rotation' : 'scale',
    op.span,
  );
  if (context.invalid) return null;
  if (op.kind === 'squash') return buildSquashOp(context, state, joint, start, map);
  if (op.kind === 'smear') return buildSmearOp(context, state, joint, start, end, map);
  return buildRecoilOp(context, state, joint, start, map);
};

export const buildCombatOps = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: number,
  ops: readonly AssetCombatOpDecl[],
): CombatOps => {
  const squashes: SquashOp[] = [];
  const smears: SmearOp[] = [];
  const hitstops: HitstopOp[] = [];
  const recoils: RecoilOp[] = [];
  const local = {
    ...context,
    invalid: false,
    issue(...args: Parameters<AssemblyContext['issue']>) {
      local.invalid = true;
      context.issue(...args);
    },
  };
  for (const op of ops) {
    local.invalid = false;
    const effect = buildCombatOp(local, state, rig, duration, op);
    if (!effect || local.invalid) continue;
    switch (effect.kind) {
      case 'hitstop':
        hitstops.push(effect);
        break;
      case 'recoil':
        recoils.push(effect);
        break;
      case 'squash':
        squashes.push(effect);
        break;
      case 'smear':
        smears.push(effect);
        break;
    }
  }
  return freeze({
    ...(squashes.length ? { squashes: freeze(squashes) } : {}),
    ...(smears.length ? { smears: freeze(smears) } : {}),
    ...(hitstops.length ? { hitstops: freeze(hitstops) } : {}),
    ...(recoils.length ? { recoils: freeze(recoils) } : {}),
  });
};

const evalCueProp = (
  state: AssemblyState,
  prop: AssetPropertyDecl,
): string | number | boolean | null => {
  const expr = prop.value;
  if (expr.kind === 'string' || expr.kind === 'boolean' || expr.kind === 'name') return expr.value;
  if (expr.kind === 'number') return Number(expr.numerator) / Number(expr.denominator);
  const val = compileAndEvaluateHirExpression(
    expr,
    'ratio',
    new Map(),
    new Map(),
    state.path,
    () => {},
  );
  if (val?.kind === 'number') return toFloat(val);
  if (val?.kind === 'boolean') return val.value;
  if (val?.kind === 'color') return val.value;
  return null;
};

const buildCuePayload = (
  state: AssemblyState,
  props: readonly AssetPropertyDecl[],
): Record<string, string | number | boolean> => {
  const entries: Record<string, string | number | boolean> = {};
  for (const prop of props) {
    const converted = evalCueProp(state, prop);
    if (converted !== null) entries[prop.name] = converted;
  }
  return entries;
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
  const payload = buildCuePayload(state, cue.payload);
  return freeze({
    kind: cue.cueKind,
    time,
    ...(endTime !== undefined ? { endTime } : {}),
    name: cue.name,
    ...(cue.anchor !== null ? { anchor: cue.anchor } : {}),
    ...(Object.keys(payload).length > 0 ? { payload: freeze(payload) } : {}),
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
