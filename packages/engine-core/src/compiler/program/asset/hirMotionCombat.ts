import { choices, compareText } from '@ashfox/internal-contracts';
import {
  GAIT_DEFAULT_FOOT_ANCHORS,
  GAIT_FOOT_ROLES,
  GAIT_JOINT_ROLES,
  LAYER_MODES,
  type CombatOps,
  type CueEvent,
  type GaitFootRole,
  type GaitJointRole,
  type GaitSpec,
  type HitstopOp,
  type RecoilOp,
  type SmearOp,
  type SquashOp,
} from '../../../animation/contract';
import { freeze } from '../../../immutable';
import type {
  AssetCombatOpDecl,
  AssetCueDecl,
  AssetMotionChannel,
  AssetMotionLayerDecl,
  AssetPropertyDecl,
} from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  compileAndEvaluateHirExpression,
  evalNumber,
  evalOptionalScalar,
  fractionToFloat,
  toFloat,
  type AssemblyContext,
  type AssemblyState,
  type Fraction,
  type ScalarCandidates,
  type TypedRigContract,
} from './ir';
import { NUMBER_BOUNDARY, type AssetNumberValue } from './value';
import { compileAssetExpression } from './valueTyping';
import { evaluateAssetExpression, toAssetCanonicalNumber } from './valueEval';

// ── Motion declarations ──────────────────────────────────────────────────────────────────────

export const exactLess = (left: Fraction, right: Fraction): boolean =>
  left.numerator * right.denominator < right.numerator * left.denominator;

export const withinDuration = (start: Fraction, end: Fraction, duration: Fraction): boolean =>
  start.numerator >= 0n && (start === end || !exactLess(end, start)) && !exactLess(duration, end);

const nameValue = (expr: ProgramExpr | undefined): string | null =>
  expr?.kind === 'name' ? expr.value : null;

const propName = (prop: AssetPropertyDecl | undefined): string | null => nameValue(prop?.value);

const axisOr = (prop: AssetPropertyDecl | undefined): 'x' | 'y' | 'z' | undefined => {
  const v = propName(prop);
  return v === 'x' || v === 'y' || v === 'z' ? v : undefined;
};

export const checkJointChannel = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  target: string,
  property: AssetMotionChannel,
  span: SourceSpan,
): boolean => {
  const joint = rig.joints[target];
  if (!Object.hasOwn(rig.joints, target) || joint === undefined) {
    context.issue(state.path, span, 'asset.motion-target', `Unknown rig joint "${target}".`);
    return false;
  }
  if (!joint.channels.includes(property)) {
    context.issue(
      state.path,
      span,
      'asset.motion-channel',
      `Rig joint "${target}" does not expose ${property}.`,
    );
  }
  return true;
};

export const checkTimeWindow = (
  context: AssemblyContext,
  state: AssemblyState,
  span: SourceSpan,
  label: string,
  start: Fraction,
  end: Fraction,
  duration: Fraction,
): boolean => {
  if (withinDuration(start, end, duration)) return true;
  context.issue(
    state.path,
    span,
    'asset.invalid-motion-key',
    `${label} times must satisfy 0s <= start <= end <= duration.`,
  );
  return false;
};

export const checkIkLimb = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  limbId: string,
  span: SourceSpan,
): void => {
  const limb = rig.ikLimbs[limbId];
  if (limb === undefined) {
    context.issue(
      state.path,
      span,
      'asset.invalid-property',
      `Unknown ik_limb "${limbId}" on rig.`,
      undefined,
      choices(limbId, Object.keys(rig.ikLimbs).sort(compareText)),
    );
    return;
  }
  for (const joint of limb.chain) checkJointChannel(context, state, rig, joint, 'rotation', span);
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const evalCueProp = (
  context: AssemblyContext,
  state: AssemblyState,
  expr: ProgramExpr,
): CueScalar | null => {
  if (expr.kind === 'name') return expr.value;
  const typed = compileAssetExpression(expr, new Map(), undefined, 'ratio');
  const result = typed.ok ? evaluateAssetExpression(typed.value, new Map()) : typed;
  if (!result.ok) {
    for (const { code, message } of result.diagnostics)
      context.issue(state.path, expr.span, code, message);
    return null;
  }
  if (result.value.kind === 'vector') {
    context.issue(
      state.path,
      expr.span,
      'asset.invalid-property',
      'Cue payloads require scalar values.',
    );
    return null;
  }
  if (result.value.kind !== 'number') return result.value.value;
  const converted = toAssetCanonicalNumber(result.value.value, NUMBER_BOUNDARY, expr.span);
  if (converted.ok) return converted.value;
  for (const { code, message } of converted.diagnostics)
    context.issue(state.path, expr.span, code, message);
  return null;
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

// ── Layer properties & gait resolution ───────────────────────────────────────────────────────

const readLayerMask = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  prop: AssetPropertyDecl,
): readonly string[] => {
  const entries = prop.value.kind === 'vector' ? prop.value.values : [prop.value];
  const mask: string[] = [];
  for (const entry of entries) {
    const id = nameValue(entry);
    if (id === null || rig.joints[id] === undefined) {
      context.issue(
        state.path,
        entry.span,
        'asset.motion-target',
        `Layer mask lists ${id === null ? 'a non-name entry' : `"${id}"`}; every mask entry must be a rig joint.`,
        undefined,
        id === null ? undefined : choices(id, Object.keys(rig.joints).sort()),
      );
      continue;
    }
    mask.push(id);
  }
  return freeze(mask);
};

const readLayerMode = (
  context: AssemblyContext,
  state: AssemblyState,
  layer: AssetMotionLayerDecl,
  prop: AssetPropertyDecl,
  fallback: AssetMotionLayerDecl['mode'],
): AssetMotionLayerDecl['mode'] => {
  const value = LAYER_MODES.find((m) => m === nameValue(prop.value));
  if (value === undefined) {
    context.issue(
      state.path,
      prop.span,
      'asset.invalid-property',
      'Layer mode must be base, override, or additive.',
    );
    return fallback;
  }
  if (layer.mode !== 'base' && layer.mode !== value) {
    context.issue(
      state.path,
      prop.span,
      'asset.invalid-property',
      `Layer "${layer.id}" header mode ${layer.mode} conflicts with mode = ${value}.`,
    );
    return fallback;
  }
  return value;
};

export const readLayerProps = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  layer: AssetMotionLayerDecl,
): Readonly<{
  readonly mode: AssetMotionLayerDecl['mode'];
  readonly mask: readonly string[] | null;
  readonly mirrorMode: 'antiphase' | 'sync' | null;
}> => {
  let mode = layer.mode;
  let mask: readonly string[] | null = null;
  let mirrorMode: 'antiphase' | 'sync' | null = null;
  for (const prop of layer.properties) {
    if (prop.name === 'mode') mode = readLayerMode(context, state, layer, prop, mode);
    else if (prop.name === 'mask') mask = readLayerMask(context, state, rig, prop);
    else if (prop.name === 'mirror') {
      const v = nameValue(prop.value);
      if (v === 'antiphase' || v === 'sync') mirrorMode = v;
      else
        context.issue(
          state.path,
          prop.span,
          'asset.invalid-property',
          'Layer mirror must be antiphase or sync.',
        );
    }
  }
  return { mode, mask, mirrorMode };
};

const matchesGaitJoint = (
  j: TypedRigContract['joints'][string],
  slot: GaitJointRole,
  side: 'left' | 'right',
): boolean => {
  if (slot === 'pelvis') return j.role === 'hips';
  if (slot === 'torso') return j.role === 'chest';
  const limb = slot === 'arm_l' || slot === 'arm_r' ? 'arm' : 'leg';
  const role = slot === 'shin_l' || slot === 'shin_r' ? 'lower_limb' : 'upper_limb';
  return j.role === role && j.limb === limb && j.side === side;
};

const gaitBinding = (rig: TypedRigContract, slot: GaitJointRole | GaitFootRole): string | null => {
  const side = slot.endsWith('_l') ? 'left' : 'right';
  if (slot === 'foot_l' || slot === 'foot_r') {
    const matches = Object.values(rig.ikLimbs).filter((l) => {
      const end = rig.joints[l.endEffector];
      return end?.role === 'end_limb' && end.limb === 'leg' && end.side === side;
    });
    return matches.length === 1 ? matches[0]!.id : null;
  }
  const matches = Object.values(rig.joints).filter((j) => matchesGaitJoint(j, slot, side));
  return matches.length === 1 ? matches[0]!.id : null;
};

const resolveGaitId = (
  context: AssemblyContext,
  state: AssemblyState,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  role: GaitJointRole | GaitFootRole,
  rig: TypedRigContract,
  kind: 'joint' | 'ik_limb',
  span: SourceSpan,
): string | null => {
  const prop = map.get(role);
  const known = kind === 'joint' ? rig.joints : rig.ikLimbs;
  const id = prop === undefined ? gaitBinding(rig, role) : nameValue(prop.value);
  if (id === null) {
    context.issue(
      state.path,
      prop?.span ?? span,
      !prop && kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} must name a rig ${kind} or none.`,
    );
    return null;
  }
  if (id === 'none') return null;
  if (known[id] === undefined) {
    context.issue(
      state.path,
      prop?.span ?? span,
      kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} maps to unknown rig ${kind} "${id}"; set ${role} = <${kind}>; or ${role} = none;.`,
      undefined,
      choices(id, Object.keys(known).sort()),
    );
    return null;
  }
  return id;
};

const GAIT_SCALARS: ReadonlyArray<readonly [string, string, ScalarCandidates]> = [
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

const readGaitText = (
  context: AssemblyContext,
  state: AssemblyState,
  prop: AssetPropertyDecl,
): string | null => {
  if (prop.value.kind === 'string' || (prop.value.kind === 'name' && prop.value.value !== 'none'))
    return prop.value.value;
  context.issue(
    state.path,
    prop.span,
    'asset.invalid-property',
    `Gait ${prop.name} requires a name or string. Only joint and limb roles support none.`,
  );
  return null;
};

const checkGaitAnchor = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  side: 'left' | 'right',
  text: string | undefined,
  span: SourceSpan,
): void => {
  const id = text ?? GAIT_DEFAULT_FOOT_ANCHORS[side];
  if (rig.anchors[id] !== undefined || rig.joints[id] !== undefined) return;
  context.issue(
    state.path,
    span,
    'asset.invalid-property',
    `Gait ${side}_foot_anchor "${id}" is not a rig anchor or joint.`,
  );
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
    const val = evalOptionalScalar(context, state, map.get(propKey), types);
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
): GaitSpec => {
  const map = new Map(gait.properties.map((p) => [p.name, p]));
  const joints = {} as Record<GaitJointRole, string | null>;
  for (const role of GAIT_JOINT_ROLES) {
    const id = resolveGaitId(context, state, map, role, rig, 'joint', gait.span);
    joints[role] = id;
    if (id === null) continue;
    checkJointChannel(context, state, rig, id, 'rotation', map.get(role)?.span ?? gait.span);
    if (role === 'pelvis')
      checkJointChannel(context, state, rig, id, 'position', map.get(role)?.span ?? gait.span);
  }
  const feet = {} as Record<GaitFootRole, string | null>;
  for (const role of GAIT_FOOT_ROLES) {
    const id = resolveGaitId(context, state, map, role, rig, 'ik_limb', gait.span);
    feet[role] = id;
    if (id !== null) checkIkLimb(context, state, rig, id, map.get(role)?.span ?? gait.span);
  }
  return freeze({
    kind: gait.kind,
    ...readGaitFields(context, state, map, rig, gait),
    joints: freeze(joints),
    feet: freeze(feet),
  } as GaitSpec);
};

// ── Combat ops & cues ────────────────────────────────────────────────────────────────────────

const ZERO_FRAC: Fraction = { numerator: 0n, denominator: 1n };
const DEFAULT_SMEAR_END: Fraction = { numerator: 1n, denominator: 20n };

const combatWindow = (
  context: AssemblyContext,
  state: AssemblyState,
  duration: AssetNumberValue,
  op: AssetCombatOpDecl,
  map: ReadonlyMap<string, AssetPropertyDecl>,
): readonly [number, number] | null => {
  const at = map.get('at');
  const range = op.timeRange;
  if (map.has('range') || (op.kind === 'smear' ? at : range)) {
    context.issue(
      state.path,
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} requires ${op.kind === 'smear' ? 'a time range' : 'a scalar at time'} when timed.`,
    );
    return null;
  }
  const first = range?.[0] ?? at?.value;
  const startTime = first ? evalNumber(context, state, first, 'second')?.value : ZERO_FRAC;
  const endTime = range
    ? evalNumber(context, state, range[1], 'second')?.value
    : op.kind === 'smear'
      ? DEFAULT_SMEAR_END
      : startTime;
  if (!startTime || !endTime) return null;
  if (!withinDuration(startTime, endTime, duration.value)) {
    context.issue(
      state.path,
      op.span,
      'asset.invalid-motion-key',
      `${op.kind} times must be ordered and within the motion duration.`,
    );
    return null;
  }
  const start = fractionToFloat(startTime);
  const end = fractionToFloat(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    context.issue(state.path, op.span, 'asset.invalid-motion-key', 'Combat times must be finite.');
    return null;
  }
  return [start, end];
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
    hold: evalOptionalScalar(context, state, map.get('hold'), ['second']) ?? 0.06,
    shake: evalOptionalScalar(context, state, map.get('shake'), ['unit']) ?? 0.25,
    ...(joint ? { jointId: joint } : {}),
  });
  if (hitstop.shake !== 0) {
    if (joint !== null) checkJointChannel(context, state, rig, joint, 'position', op.span);
    else if (
      !Object.values(rig.joints).some(
        (j) => (j.role === 'root' || j.role === 'hips') && j.channels.includes('position'),
      )
    ) {
      context.issue(
        state.path,
        op.span,
        'asset.motion-channel',
        'Hitstop shake lands on root/pelvis-role joints, but none exposes position; name a joint with position or set shake = 0u.',
      );
    }
  }
  return hitstop;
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
    decay: evalOptionalScalar(context, state, map.get('decay'), ['second']) ?? 0.18,
  });
};

const buildSquashOp = (
  rig: TypedRigContract,
  op: AssetCombatOpDecl,
  context: AssemblyContext,
  state: AssemblyState,
  joint: string,
  at: number,
  map: Map<string, AssetPropertyDecl>,
): SquashOp => {
  const dur = evalOptionalScalar(context, state, map.get('duration'), ['second']);
  const pivotHeight = evalOptionalScalar(context, state, map.get('pivot'), ['unit']);
  const axis = axisOr(map.get('axis')) ?? 'y';
  if (axis === 'y' && pivotHeight)
    checkJointChannel(context, state, rig, joint, 'position', op.span);
  return freeze({
    kind: 'squash',
    jointId: joint,
    at,
    ...(dur !== undefined ? { duration: dur } : {}),
    axis,
    amount: evalOptionalScalar(context, state, map.get('amount'), ['ratio']) ?? -0.15,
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
    stretch: evalOptionalScalar(context, state, map.get('stretch'), ['ratio']) ?? 1.5,
    ...(axis ? { axis } : {}),
  });
};

const buildSingleCombatOp = (
  context: AssemblyContext & { readonly invalid: boolean },
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
  op: AssetCombatOpDecl,
): HitstopOp | RecoilOp | SquashOp | SmearOp | null => {
  const map = new Map(op.properties.map((p) => [p.name, p]));
  const joint = op.target ?? propName(map.get('joint'));
  if (joint !== null && !Object.hasOwn(rig.joints, joint)) {
    context.issue(state.path, op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
    return null;
  }
  const window = combatWindow(context, state, duration, op, map);
  if (!window || context.invalid) return null;
  const [start, end] = window;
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
  if (op.kind === 'squash') return buildSquashOp(rig, op, context, state, joint, start, map);
  if (op.kind === 'smear') return buildSmearOp(context, state, joint, start, end, map);
  return buildRecoilOp(context, state, joint, start, map);
};

export const buildCombatOps = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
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
    const effect = buildSingleCombatOp(local, state, rig, duration, op);
    if (!effect || local.invalid) continue;
    if (effect.kind === 'hitstop') hitstops.push(effect);
    else if (effect.kind === 'recoil') recoils.push(effect);
    else if (effect.kind === 'squash') squashes.push(effect);
    else smears.push(effect);
  }
  return freeze({
    ...(squashes.length ? { squashes: freeze(squashes) } : {}),
    ...(smears.length ? { smears: freeze(smears) } : {}),
    ...(hitstops.length ? { hitstops: freeze(hitstops) } : {}),
    ...(recoils.length ? { recoils: freeze(recoils) } : {}),
  });
};

export const buildSingleCue = (
  cue: AssetCueDecl,
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  duration: AssetNumberValue,
): CueEvent | null => {
  const start = evalNumber(context, state, cue.time, 'second');
  const end = cue.endTime ? evalNumber(context, state, cue.endTime, 'second') : start;
  const valid =
    start &&
    end &&
    checkTimeWindow(
      context,
      state,
      cue.span,
      `Cue "${cue.name}"`,
      start.value,
      end.value,
      duration.value,
    );
  if (
    cue.anchor !== null &&
    rig.anchors[cue.anchor] === undefined &&
    rig.joints[cue.anchor] === undefined
  ) {
    const candidates = [...Object.keys(rig.anchors), ...Object.keys(rig.joints)].sort(compareText);
    context.issue(
      state.path,
      cue.span,
      'asset.invalid-property',
      `Unknown cue anchor or joint "${cue.anchor}".`,
      undefined,
      choices(cue.anchor, candidates, 'reference', 3),
    );
  }
  const payload = buildCuePayload(context, state, cue.payload);
  if (!valid) return null;
  return freeze({
    kind: cue.cueKind,
    time: toFloat(start),
    ...(cue.endTime ? { endTime: toFloat(end) } : {}),
    name: cue.name,
    ...(cue.anchor !== null ? { anchor: cue.anchor } : {}),
    ...(payload ? { payload } : {}),
  });
};
