import { GAIT_PROFILES } from '../../../../animation/gaitProfiles';
import type { AssetRigContractDecl } from '../../../../project/program/asset/contract';
import { readMotionSource } from './travel';
import { choices, compareText } from '@ashfox/internal-contracts';
import {
  CURVE_KINDS,
  GAIT_FOOT_ROLES,
  GAIT_JOINT_ROLES,
  LAYER_MODES,
  type CombatOps,
  type CueEvent,
  type CurveKind,
  type CurveSpec,
  type GaitFootRole,
  type GaitFoot,
  type GaitJointRole,
  type GaitSpec,
  type HitstopOp,
  type RecoilOp,
  type SecondarySpec,
  type SmearOp,
  type SquashOp,
  type WaveKind,
  type WaveSpec,
} from '../../../../animation/contract';
import {
  GAIT_INPUT_FIELDS,
  inactiveGaitProperties,
  inactiveGaitPropertyMessage,
  resolveGaitContactSchedule,
} from '../../../../animation/gait';
import { IkConstraintError } from '../../../../animation/footLock';
import { resolveRootPositionJointId } from '../../../../animation/layerSample';
import { flapComLiftAmp } from '../../../../animation/wave';
import type {
  AssetCombatOpDecl,
  AssetCueDecl,
  AssetCurveDecl,
  AssetMotionChannel,
  AssetMotionDecl,
  AssetMotionLayerDecl,
  AssetPoseKeyDecl,
  AssetPoseDecl,
  AssetPropertyDecl,
  AssetTrackBindingDecl,
  AssetTrackDecl,
  AssetValueType,
  AssetWaveBindingDecl,
} from '../../../../project/program/asset/contract';
import { modelSchemas } from '../../../../project/program/syntax/modelSchema';
import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { docsHint } from '../../../../project/source/suggest';
import {
  ASSET_BUDGET,
  CHANNEL_UNITS,
  exactLess,
  fractionToFloat,
  toFloat,
  withinFrameBudget,
  type AssetIntegerValue,
  type AssetSymbolId,
  type Fraction,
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
} from '../ir';
import {
  NUMBER_BOUNDARY,
  evaluateAssetExpression,
  toAssetCanonicalNumber,
  type AssetNumberValue,
} from '../value';
import {
  EMPTY_ENV,
  exactInt,
  matchName,
  nameValue,
  collectRecord,
  propMap,
  readProps,
  readRigContract,
  reportValueDiags,
  type AssemblyEntry,
  type LowerScope,
  type PropFieldSpec,
} from './scope';

const ZERO_FRAC: Fraction = { numerator: 0n, denominator: 1n };
const DEFAULT_SMEAR_END: Fraction = { numerator: 1n, denominator: 20n };
const CHANNEL_TYPES = {
  position: 'vec3<unit>',
  rotation: 'vec3<degree>',
  scale: 'vec3<ratio>',
} as const satisfies Record<AssetMotionChannel, TypedPoseEntry['value']['type']>;

interface MotionScope {
  readonly s: LowerScope;
  readonly rig: TypedRigContract;
  readonly duration: AssetNumberValue;
  readonly loop: boolean;
  readonly poses: Record<string, TypedPose>;
  readonly modulePoses: Readonly<Record<string, ModulePose>>;
  readonly trackGroups: Readonly<Record<string, TypedTrackGroup>>;
}

const withinDuration = (start: Fraction, end: Fraction, duration: Fraction): boolean =>
  start.numerator >= 0n && (start === end || !exactLess(end, start)) && !exactLess(duration, end);

const checkJointChannel = (
  s: LowerScope,
  rig: TypedRigContract,
  target: string,
  prop: AssetMotionChannel,
  span: SourceSpan,
  missingMsg?: string,
  rejectSlash = false,
): boolean => {
  const joint = rig.joints[target];
  if ((rejectSlash && target.includes('/')) || !Object.hasOwn(rig.joints, target) || !joint) {
    s.issue(span, 'asset.motion-target', missingMsg ?? `Unknown rig joint "${target}".`);
    return false;
  }
  if (!joint.channels.includes(prop))
    s.issue(span, 'asset.motion-channel', `Rig joint "${target}" does not expose ${prop}.`);
  return true;
};

const requireRootPositionJoint = (
  s: LowerScope,
  rig: TypedRigContract,
  span: SourceSpan,
  message: string,
): void => {
  if (resolveRootPositionJointId(Object.values(rig.joints)) === undefined)
    s.issue(span, 'asset.motion-channel', message);
};

const badKey = (m: MotionScope, span: SourceSpan, msg: string) =>
  m.s.fail(span, 'asset.invalid-motion-key', msg);

const checkTimeWindow = (
  m: MotionScope,
  span: SourceSpan,
  start: Fraction,
  end: Fraction,
  message: string,
): boolean => withinDuration(start, end, m.duration.value) || (badKey(m, span, message), false);

const uniqueCueTarget = (rig: TypedRigContract, id: string): boolean =>
  [rig.anchors, rig.sockets, rig.joints].filter((group) => Object.hasOwn(group, id)).length === 1;

const checkIkLimb = (
  s: LowerScope,
  rig: TypedRigContract,
  limbId: string,
  span: SourceSpan,
): void => {
  const limb = rig.ikLimbs[limbId];
  if (!limb) {
    s.badProp(
      span,
      `Unknown ik_limb "${limbId}" on rig.`,
      choices(limbId, Object.keys(rig.ikLimbs).sort(compareText)),
    );
    return;
  }
  for (const joint of limb.chain) checkJointChannel(s, rig, joint, 'rotation', span);
};

// ── Gait, combat ops & cues ──────────────────────────────────────────────────────────────────

const GAIT_SCALARS: readonly PropFieldSpec[] = [
  ['turn', 'turn', 'scalar', ['degree']],
  ['stride', GAIT_INPUT_FIELDS.stride, 'scalar', ['unit', 'ratio']],
  ['lift', GAIT_INPUT_FIELDS.lift, 'scalar', ['unit', 'ratio']],
  ['bounce', GAIT_INPUT_FIELDS.bounce, 'scalar', ['unit', 'ratio']],
  ['hip_sway', GAIT_INPUT_FIELDS.hip_sway, 'scalar', ['unit', 'ratio']],
  ['counter_twist', GAIT_INPUT_FIELDS.counter_twist, 'scalar', ['degree', 'ratio']],
  ['lean', GAIT_INPUT_FIELDS.lean, 'scalar', ['degree', 'ratio']],
  ['arm_swing', GAIT_INPUT_FIELDS.arm_swing, 'scalar', ['degree', 'ratio']],
  ['stance_duty', GAIT_INPUT_FIELDS.stance_duty, 'scalar', ['ratio']],
  ['phase_offset', GAIT_INPUT_FIELDS.phase_offset, 'scalar', ['ratio']],
  ['speed', GAIT_INPUT_FIELDS.speed, 'scalar', ['unit', 'ratio']],
];
const GAIT_STRINGS = [
  ['footstep_sound', null],
  ['left_foot_anchor', 'left'],
  ['right_foot_anchor', 'right'],
] as const;

const gaitBinding = (rig: TypedRigContract, slot: GaitJointRole | GaitFootRole): string | null => {
  const side = slot.endsWith('_l') ? 'left' : 'right';
  if (slot === 'foot_l' || slot === 'foot_r') {
    const m = Object.values(rig.ikLimbs).filter((l) => {
      const end = rig.joints[l.endEffector];
      return end?.role === 'end_limb' && end.limb === 'leg' && end.side === side;
    });
    return m.length === 1 ? m[0]!.id : null;
  }
  const limb = slot === 'arm_l' || slot === 'arm_r' ? 'arm' : 'leg';
  const jRole = slot === 'shin_l' || slot === 'shin_r' ? 'lower_limb' : 'upper_limb';
  const m = Object.values(rig.joints).filter((j) =>
    slot === 'pelvis'
      ? j.role === 'hips'
      : slot === 'torso'
        ? j.role === 'chest'
        : j.role === jRole && j.limb === limb && j.side === side,
  );
  return m.length === 1 ? m[0]!.id : null;
};

const resolveGaitId = (
  s: LowerScope,
  p: ReadonlyMap<string, AssetPropertyDecl>,
  role: GaitJointRole | GaitFootRole,
  rig: TypedRigContract,
  kind: 'joint' | 'ik_limb',
  span: SourceSpan,
): string | null => {
  const prop = p.get(role);
  const known = kind === 'joint' ? rig.joints : rig.ikLimbs;
  const id = prop === undefined ? gaitBinding(rig, role) : nameValue(prop.value);
  if (id === null)
    return s.fail(
      prop?.span ?? span,
      !prop && kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} must name a rig ${kind} or none.`,
    );
  if (id === 'none') return null;
  if (!known[id])
    return s.fail(
      prop?.span ?? span,
      kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} maps to unknown rig ${kind} "${id}"; set ${role} = <${kind}>; or ${role} = none;.`,
      undefined,
      choices(id, Object.keys(known).sort()),
    );
  return id;
};

const readGaitDirection = (s: LowerScope, p: ReadonlyMap<string, AssetPropertyDecl>) => {
  const dirProp = p.get('direction');
  if (!dirProp) return undefined;
  const vec = s.eval(dirProp.value, 'vec3<ratio>');
  return vec?.kind === 'vector' && vec.type === 'vec3<ratio>'
    ? vec.values.map((v) => fractionToFloat(v.value))
    : undefined;
};

const readGaitFields = (
  s: LowerScope,
  p: ReadonlyMap<string, AssetPropertyDecl>,
  kind: string,
  profile: GaitSpec['profile'],
) => {
  const inactiveProps = inactiveGaitProperties(profile);
  const inactive = new Set<string>(inactiveProps);
  for (const key of inactiveProps) {
    const prop = p.get(key);
    if (prop) s.badProp(prop.span, inactiveGaitPropertyMessage(kind, key));
  }
  const speedProp = p.get('speed');
  const strideProp = p.get('stride');
  const conflict =
    speedProp && strideProp && !inactive.has('speed') && !inactive.has('stride')
      ? speedProp.span.start.offset > strideProp.span.start.offset
        ? (['speed', 'stride', speedProp] as const)
        : (['stride', 'speed', strideProp] as const)
      : null;
  if (conflict)
    s.badProp(
      conflict[2].span,
      `Gait property "${conflict[0]}" conflicts with "${conflict[1]}"; specify only one of "speed" or "stride".`,
    );
  const fields = readProps(
    s,
    p,
    GAIT_SCALARS.filter(([key]) => !inactive.has(key) && key !== conflict?.[0]),
  );
  if (!inactive.has('direction')) {
    const direction = readGaitDirection(s, p);
    if (direction) fields[GAIT_INPUT_FIELDS.direction] = direction;
  }
  return fields;
};

const standardProfiles: Readonly<Record<string, GaitSpec['profile']>> = GAIT_PROFILES;
export const buildProfiles = (s: LowerScope, profiles: AssetRigContractDecl['profiles']) =>
  collectRecord(
    s,
    profiles,
    'asset.duplicate-profile',
    'Gait profile',
    ({ source, id, properties, span }) => {
      if (!Object.hasOwn(standardProfiles, source) || Object.hasOwn(standardProfiles, id))
        return s.badProp(span, 'Name a distinct profile derived from a standard gait.');
      const base = standardProfiles[source]!;
      const props = propMap(properties);
      const referenceLength = s.optScalar(props.get('reference_length'), ['unit']);
      if (referenceLength !== undefined && !(referenceLength > 0))
        s.badProp(span, 'Expected a positive reference length.');
      return { ...base, referenceLength, ...readGaitFields(s, props, id, base) };
    },
  );

const resolveGaitFeet = (
  s: LowerScope,
  p: ReadonlyMap<string, AssetPropertyDecl>,
  rig: TypedRigContract,
  gaitSpan: SourceSpan,
): GaitFoot[] => {
  const feet = {} as Record<GaitFootRole, string | null>;
  for (const role of GAIT_FOOT_ROLES) {
    const id = resolveGaitId(s, p, role, rig, 'ik_limb', gaitSpan);
    feet[role] = id;
    if (id !== null) checkIkLimb(s, rig, id, p.get(role)?.span ?? gaitSpan);
  }
  if (feet.foot_l !== null && feet.foot_l === feet.foot_r) {
    const leftProp = p.get('foot_l');
    const rightProp = p.get('foot_r');
    const offendingRole: GaitFootRole =
      rightProp && (!leftProp || rightProp.span.start.offset > leftProp.span.start.offset)
        ? 'foot_r'
        : 'foot_l';
    const otherRole: GaitFootRole = offendingRole === 'foot_r' ? 'foot_l' : 'foot_r';
    s.issue(
      p.get(offendingRole)?.span ?? gaitSpan,
      'asset.duplicate-ik-limb',
      `Gait role "${offendingRole}" aliases "${otherRole}" on ik_limb "${feet[offendingRole]}"; bind distinct limbs or set one role to none.`,
    );
    feet[offendingRole] = null;
  }
  return GAIT_FOOT_ROLES.flatMap((role, i): GaitFoot[] => {
    const limb = feet[role];
    return limb
      ? [
          {
            pair: 0,
            side: i === 0 ? 'left' : 'right',
            limb,
            anchor: rig.ikLimbs[limb]!.endEffector,
            phase: 0,
          },
        ]
      : [];
  });
};

const resolveActiveGaitCues = (m: MotionScope, baseSpec: GaitSpec, span: SourceSpan) => {
  try {
    const schedule = resolveGaitContactSchedule(baseSpec, toFloat(m.duration), m.loop);
    const hasLeft = schedule.contacts.some((c) => c.side === 'left');
    const hasRight = schedule.contacts.some((c) => c.side === 'right');
    return {
      footstep_sound: hasLeft || hasRight,
      left_foot_anchor: hasLeft,
      right_foot_anchor: hasRight,
    } as const;
  } catch (error) {
    if (error instanceof IkConstraintError) {
      m.s.issue(span, error.code, error.message);
      return null;
    }
    throw error;
  }
};

const readGaitCueText = (s: LowerScope, prop: AssetPropertyDecl): string | null =>
  prop.value.kind === 'string' || (prop.value.kind === 'name' && prop.value.value !== 'none')
    ? prop.value.value
    : s.badProp(
        prop.span,
        `Gait ${prop.name} requires a name or string. Only joint and limb roles support none.`,
      );

const readGaitCueFields = (
  m: MotionScope,
  p: ReadonlyMap<string, AssetPropertyDecl>,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
  baseSpec: GaitSpec,
): GaitSpec => {
  const active = resolveActiveGaitCues(m, baseSpec, gait.span);
  if (!active) return baseSpec;
  const anchors = new Map<string, string>();
  let footstepSound: string | undefined;
  for (const [propKey, side] of GAIT_STRINGS) {
    if (baseSpec.profile.operation === 'indexed' && side !== null) continue;
    const prop = p.get(propKey);
    if (!active[propKey]) {
      if (prop) m.s.badProp(prop.span, inactiveGaitPropertyMessage(gait.kind, propKey));
      continue;
    }
    const text = prop !== undefined ? readGaitCueText(m.s, prop) : undefined;
    if (text === null) continue;
    if (side === null) {
      footstepSound = text;
      continue;
    }
    const id = text ?? baseSpec.feet.find((f) => f.side === side)!.anchor;
    anchors.set(side, id);
    if (!uniqueCueTarget(m.rig, id))
      m.s.badProp(
        prop?.span ?? gait.span,
        `Gait ${side}_foot_anchor "${id}" must resolve to one anchor, socket or joint.`,
      );
  }
  return {
    ...baseSpec,
    footstepSound,
    feet: baseSpec.feet.map((f) => ({ ...f, anchor: anchors.get(f.side) ?? f.anchor })),
  };
};

const contactRows = (s: LowerScope, prop: AssetPropertyDecl | undefined) => {
  if (!prop) return [];
  if (prop.value.kind !== 'vector') {
    s.badProp(prop.span, 'Expected a list of contact groups.');
    return [];
  }
  return prop.value.values.flatMap((row) => {
    if (row.kind === 'vector' && row.values.length >= 2) return [row.values];
    s.badProp(row.span, 'Expected a contact tuple.');
    return [];
  });
};

const contactPhases = (s: LowerScope, groups: AssetPropertyDecl | undefined) => {
  const phases = new Map<string, number>();
  for (const row of contactRows(s, groups)) {
    const phase = s.eval(row[0]!, 'ratio');
    if (phase?.kind !== 'number') continue;
    for (const item of row.slice(1)) {
      const id = nameValue(item);
      if (!id || phases.has(id))
        s.badProp(item.span, 'Expected a unique contact in a phase group.');
      else phases.set(id, toFloat(phase));
    }
  }
  return phases;
};

const contactUnderBody = (rig: TypedRigContract, limb: string, body: string | null) => {
  const ik = rig.ikLimbs[limb]!;
  const foot = rig.joints[ik.endEffector];
  if (
    !body ||
    foot?.limb !== 'leg' ||
    foot.role !== 'end_limb' ||
    !uniqueCueTarget(rig, ik.endEffector)
  )
    return false;
  let id = rig.joints[ik.chain[0]]?.parent;
  const visited = new Set<string>();
  while (id && !visited.has(id)) {
    if (id === body) return true;
    visited.add(id);
    id = rig.joints[id]?.parent;
  }
  return false;
};

const indexedFeet = (
  body: string | null,
  m: MotionScope,
  p: ReadonlyMap<string, AssetPropertyDecl>,
  span: SourceSpan,
) => {
  const { s, rig } = m;
  const phases = contactPhases(s, p.get('groups'));
  const feet: GaitFoot[] = [];
  const joints = new Set<string>();
  contactRows(s, p.get('pairs')).forEach((row, pair) => {
    if (row.length !== 2) s.badProp(span, 'A pair requires one left and one right IK limb.');
    row.forEach((item, i) => {
      const limb = nameValue(item);
      const ik = limb && rig.ikLimbs[limb];
      const side = i === 0 ? 'left' : 'right';
      const phase = limb ? phases.get(limb) : undefined;
      if (
        !limb ||
        !ik ||
        phase === undefined ||
        rig.joints[ik.endEffector]?.side !== side ||
        !contactUnderBody(rig, limb, body)
      ) {
        s.badProp(
          item.span,
          'Each contact needs a distinct leg on the declared side below the gait pelvis and one phase group.',
        );
        return;
      }
      checkIkLimb(s, rig, limb, item.span);
      for (const joint of [...ik.chain, ik.endEffector]) {
        if (joints.has(joint)) s.badProp(item.span, 'Contact chains must be independent.');
        joints.add(joint);
      }
      phases.delete(limb);
      feet.push({ limb, pair, side, phase, anchor: ik.endEffector });
    });
  });
  if (phases.size) s.badProp(span, 'Unknown contact in phase group.');
  const neighbors = contactRows(s, p.get('neighbors')).map((row) => {
    if (row.length !== 2) s.badProp(span, 'Expected a pair of neighboring contacts.');
    return [nameValue(row[0]!) ?? '', nameValue(row[1]!) ?? ''] as const;
  });
  return { feet, neighbors };
};

const buildGaitSpec = (
  m: MotionScope,
  gait: NonNullable<AssetMotionLayerDecl['gait']>,
): GaitSpec | null => {
  const { s, rig } = m;
  const p = propMap(gait.properties);
  const profile =
    rig.profiles[gait.kind] ??
    (Object.hasOwn(standardProfiles, gait.kind) ? standardProfiles[gait.kind] : undefined);
  if (!profile)
    return s.fail(gait.span, 'asset.unknown-profile', 'Unknown gait profile ' + gait.kind);
  const indexed = profile.operation === 'indexed';
  for (const key of indexed
    ? [
        ...GAIT_FOOT_ROLES,
        'left_foot_anchor',
        'right_foot_anchor',
        'arm_swing',
        ...GAIT_JOINT_ROLES.filter((k) => k !== 'pelvis' && k !== 'torso'),
      ]
    : ['pairs', 'groups', 'neighbors', 'turn']) {
    const prop = p.get(key);
    if (prop) s.badProp(prop.span, `Inactive ${key} on gait ${gait.kind}.`);
  }
  const joints = {} as Record<GaitJointRole, string | null>;
  for (const role of GAIT_JOINT_ROLES) {
    if (indexed && role !== 'pelvis' && role !== 'torso') {
      joints[role] = null;
      continue;
    }
    const id = resolveGaitId(s, p, role, rig, 'joint', gait.span);
    joints[role] = id;
    if (id !== null) {
      const span = p.get(role)?.span ?? gait.span;
      checkJointChannel(s, rig, id, 'rotation', span);
      if (role === 'pelvis') checkJointChannel(s, rig, id, 'position', span);
    }
  }
  const contacts = indexed
    ? indexedFeet(joints.pelvis, m, p, gait.span)
    : { feet: resolveGaitFeet(s, p, rig, gait.span) };
  const fields = readGaitFields(s, p, gait.kind, profile);
  const baseSpec = {
    kind: gait.kind,
    profile,
    ...fields,
    joints,
    ...contacts,
  } as GaitSpec;
  return readGaitCueFields(m, p, gait, baseSpec);
};

const COMBAT_FIELDS: Readonly<Record<AssetCombatOpDecl['kind'], readonly PropFieldSpec[]>> = {
  hitstop: [
    ['hold', 'hold', 'scalar', ['second'], 0.06],
    ['shake', 'shake', 'scalar', ['unit'], 0.25],
  ],
  smear: [
    ['stretch', 'stretch', 'scalar', ['ratio'], 1.5],
    ['axis', 'axis', 'axis'],
  ],
  recoil: [
    ['impulse', 'impulseDeg', 'vec3', 'vec3<degree>', [-10, 0, 0]],
    ['decay', 'decay', 'scalar', ['second'], 0.18],
  ],
  squash: [
    ['duration', 'duration', 'scalar', ['second']],
    ['axis', 'axis', 'axis', 'y'],
    ['amount', 'amount', 'scalar', ['ratio'], -0.15],
    ['pivot', 'pivotHeight', 'scalar', ['unit']],
  ],
};

const COMBAT_CHANNELS = { recoil: 'rotation', smear: 'scale', squash: 'scale' } as const;

const resolveCombatWindow = (
  m: MotionScope,
  op: AssetCombatOpDecl,
  p: ReadonlyMap<string, AssetPropertyDecl>,
  before: number,
): readonly [number, number] | null => {
  const [at, range] = [p.get('at'), op.timeRange];
  if (p.has('range') || (op.kind === 'smear' ? at : range))
    return badKey(
      m,
      op.span,
      `${op.kind} requires ${op.kind === 'smear' ? 'a time range' : 'a scalar at time'} when timed.`,
    );
  const first = range?.[0] ?? at?.value;
  const startTime = first ? m.s.num(first, 'second')?.value : ZERO_FRAC;
  const endTime = range
    ? m.s.num(range[1], 'second')?.value
    : op.kind === 'smear'
      ? DEFAULT_SMEAR_END
      : startTime;
  if (!startTime || !endTime || m.s.context.errorCount() > before) return null;
  if (
    !checkTimeWindow(
      m,
      op.span,
      startTime,
      endTime,
      `${op.kind} times must be ordered and within the motion duration.`,
    )
  )
    return null;
  const [start, end] = [fractionToFloat(startTime), fractionToFloat(endTime)];
  return Number.isFinite(start) && Number.isFinite(end)
    ? [start, end]
    : badKey(m, op.span, 'Combat times must be finite.');
};

const buildSingleCombatOp = (
  m: MotionScope,
  before: number,
  op: AssetCombatOpDecl,
): HitstopOp | RecoilOp | SquashOp | SmearOp | null => {
  const p = propMap(op.properties);
  const joint = op.target ?? nameValue(p.get('joint')?.value);
  if (joint !== null && !Object.hasOwn(m.rig.joints, joint))
    return m.s.fail(op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
  const window = resolveCombatWindow(m, op, p, before);
  if (!window) return null;
  const [start, end] = window;
  if (joint === null && (op.kind !== 'hitstop' || p.has('joint')))
    return m.s.fail(op.span, 'asset.motion-target', `${op.kind} requires a joint name.`);
  if (op.kind !== 'hitstop') {
    checkJointChannel(m.s, m.rig, joint!, COMBAT_CHANNELS[op.kind], op.span);
    if (m.s.context.errorCount() > before) return null;
  }
  const fields = readProps(m.s, p, COMBAT_FIELDS[op.kind]);
  if (op.kind === 'hitstop' && fields.shake !== 0) {
    if (joint !== null) checkJointChannel(m.s, m.rig, joint, 'position', op.span);
    else
      requireRootPositionJoint(
        m.s,
        m.rig,
        op.span,
        'Hitstop shake lands on root/pelvis-role joints, but none exposes position; name a joint with position or set shake = 0u.',
      );
  } else if (op.kind === 'squash' && fields.axis === 'y' && fields.pivotHeight)
    checkJointChannel(m.s, m.rig, joint!, 'position', op.span);
  return {
    kind: op.kind,
    ...(joint ? { jointId: joint } : {}),
    ...(op.kind === 'smear' ? { start, end } : { at: start }),
    ...fields,
  } as HitstopOp | RecoilOp | SquashOp | SmearOp;
};

const COMBAT_KEYS = {
  squash: 'squashes',
  smear: 'smears',
  hitstop: 'hitstops',
  recoil: 'recoils',
} as const;

const buildCombatOps = (m: MotionScope, ops: readonly AssetCombatOpDecl[]): CombatOps => {
  const out: Record<string, unknown[]> = {};
  for (const op of ops) {
    const before = m.s.context.errorCount();
    const effect = buildSingleCombatOp(m, before, op);
    if (effect && m.s.context.errorCount() === before)
      (out[COMBAT_KEYS[effect.kind]] ??= []).push(effect);
  }
  return out as CombatOps;
};

type CueScalar = NonNullable<CueEvent['payload']>[string];

const evalCueProp = (s: LowerScope, expr: ProgramExpr): CueScalar | null => {
  if (expr.kind === 'name') return expr.value;
  const res = evaluateAssetExpression(expr, EMPTY_ENV, undefined, 'ratio');
  if (!res.ok) return (reportValueDiags(res.diagnostics, s.path, s.context.issue, expr.span), null);
  if (res.value.kind === 'vector')
    return s.badProp(expr.span, 'Cue payloads require scalar values.');
  if (res.value.kind !== 'number') return res.value.value;
  const conv = toAssetCanonicalNumber(res.value.value, NUMBER_BOUNDARY, expr.span);
  if (conv.ok) return conv.value;
  reportValueDiags(conv.diagnostics, s.path, s.context.issue, expr.span);
  return null;
};

const buildCues = (m: MotionScope, cues: readonly AssetCueDecl[]) => {
  const ids = new Set<string>();
  const occurrences = new Map<string, number>();
  return cues.flatMap((cue) => {
    let id = cue.eventId;
    if (id === undefined) {
      const key = JSON.stringify([cue.cueKind, cue.semantic, cue.name, cue.anchor]);
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      id = `cue:${key}:${occurrence}`;
    }
    if (ids.has(id)) m.s.badProp(cue.span, `Duplicate cue ID "${id}".`);
    ids.add(id);
    return buildSingleCue(m, cue, id) ?? [];
  });
};

const validateCueShape = (m: MotionScope, cue: AssetCueDecl) => {
  if (cue.semantic === 'grip_window' && !Object.values(m.rig.sockets).some((s) => s.assist))
    return m.s.badProp(cue.span, 'A grip window requires an assisting grip binding.');
  const window =
    cue.semantic === 'grip_window' ||
    cue.semantic === 'hit_window' ||
    cue.semantic === 'cancel_window' ||
    cue.semantic === 'i_frame';
  if (!cue.name.trim() || (cue.semantic && cue.cueKind !== 'event'))
    return m.s.badProp(
      cue.span,
      'Use a nonempty name and declare gameplay semantics on event cues.',
    );
  if ((cue.semantic || cue.cueKind !== 'event') && window !== Boolean(cue.endTime))
    return m.s.badProp(cue.span, 'Gameplay windows require a range. Use one time for point cues.');
  return true;
};

const buildSingleCue = (m: MotionScope, cue: AssetCueDecl, eventId: string): CueEvent | null => {
  if (!validateCueShape(m, cue)) return null;
  const start = m.s.num(cue.time, 'second');
  const end = cue.endTime ? m.s.num(cue.endTime, 'second') : start;
  if (start && end && cue.endTime && !(toFloat(start) < toFloat(end)))
    return m.s.badProp(
      cue.span,
      'Cue windows require start < end. Split windows at the loop seam.',
    );
  const valid =
    start &&
    end &&
    checkTimeWindow(
      m,
      cue.span,
      start.value,
      end.value,
      `Cue "${cue.name}" times must satisfy 0s <= start <= end <= duration.`,
    );
  if (cue.anchor !== null && !uniqueCueTarget(m.rig, cue.anchor)) {
    const cands = [
      ...Object.keys(m.rig.anchors),
      ...Object.keys(m.rig.sockets),
      ...Object.keys(m.rig.joints),
    ].sort(compareText);
    m.s.badProp(
      cue.span,
      `Unknown or ambiguous cue anchor, socket or joint "${cue.anchor}".`,
      choices(cue.anchor, cands, 'reference', 3),
    );
  }
  let payload: CueEvent['payload'];
  if (cue.payload.length) {
    const entries: Record<string, CueScalar> = {};
    let ok = true;
    for (const prop of cue.payload) {
      const val = evalCueProp(m.s, prop.value);
      if (val === null) ok = false;
      else entries[prop.name] = val;
    }
    if (ok) payload = entries;
  }
  return valid
    ? {
        kind: cue.cueKind,
        eventId,
        semantic:
          cue.semantic ??
          ({ sound: 'sound_cue', vfx: 'vfx_trigger', event: 'event' } as const)[cue.cueKind],
        time: toFloat(start),
        ...(cue.endTime ? { endTime: toFloat(end) } : {}),
        name: cue.name,
        ...(cue.anchor !== null ? { anchor: cue.anchor } : {}),
        ...(payload ? { payload } : {}),
      }
    : null;
};

// ── Curves, waves, tracks, poses, layers, expressions & builder ──────────────────────────────

const evaluateChannelValue = (
  s: LowerScope,
  prop: AssetMotionChannel,
  expr: ProgramExpr,
): TypedPoseEntry['value'] | null => {
  const expected = CHANNEL_TYPES[prop];
  const val = s.eval(expr, expected);
  if (val?.kind !== 'vector' || val.type !== expected) return null;
  if (prop === 'scale' && val.values.some((c) => c.value.numerator <= 0n))
    return s.fail(
      expr.span,
      'asset.invalid-motion-scale',
      'Motion scale values require strictly positive ratio components.',
    );
  return val as TypedPoseEntry['value'];
};

const lowerCurveSpec = (s: LowerScope, curve: AssetCurveDecl): CurveSpec => {
  if (curve.name === 'catmullrom') return { kind: 'smooth' as CurveKind };
  const kind = CURVE_KINDS.find((c) => c === curve.name) ?? 'linear';
  const params = curve.args.map((a) => s.scalar(a, 'ratio')).filter((v): v is number => v !== null);
  return params.length > 0 ? { kind, params } : { kind };
};

const WAVE_SPECS: Readonly<
  Record<WaveKind, readonly (readonly [string, string, AssetValueType | 'amp', number?])[]>
> = {
  breath: [
    ['period', 'period', 'second', 2.5],
    ['inhale', 'inhale', 'ratio', 0.42],
  ],
  flap: [
    ['period', 'period', 'second', 0.42],
    ['down_ratio', 'downRatio', 'ratio', 0.38],
    ['com_lift', 'comLiftAmp', 'unit'],
  ],
  simplex: [
    ['freq', 'freq', 'ratio', 1.5],
    ['amp', 'amp', 'amp', 1],
    ['seed', 'seed', 'integer', 1],
    ['period', 'period', 'second', 1],
  ],
};

const bindWaveArgs = (
  s: LowerScope,
  kind: WaveKind,
  args: AssetWaveBindingDecl['args'],
): ReadonlyMap<string, ProgramExpr> | null => {
  const names = WAVE_SPECS[kind].map((f) => f[0]);
  const bound = new Map<string, ProgramExpr>();
  let pos = 0;
  for (const arg of args) {
    const name = arg.name === null ? names[pos++] : names.find((p) => p === arg.name);
    if (name === undefined)
      s.badProp(
        arg.span,
        arg.name === null
          ? `Too many positional arguments for ${kind}. Expected at most ${names.length}.`
          : `Unknown ${kind} argument "${arg.name}". Expected one of ${names.join(', ')}.`,
      );
    else if (bound.has(name))
      s.issue(arg.span, 'asset.duplicate-property', `Duplicate ${kind} argument "${name}".`);
    else bound.set(name, arg.value);
  }
  return bound.size === args.length ? bound : null;
};

const buildWaves = (
  s: LowerScope,
  rig: TypedRigContract,
  waves: readonly AssetWaveBindingDecl[],
): readonly TypedWaveBinding[] => {
  const result: TypedWaveBinding[] = [];
  for (const decl of waves) {
    if (!checkJointChannel(s, rig, decl.target, decl.property, decl.span)) continue;
    const scaleType = CHANNEL_UNITS[decl.property];
    const scale = decl.scale ? (s.scalar(decl.scale, scaleType) ?? 1) : 1;
    const bound = bindWaveArgs(s, decl.waveKind, decl.args);
    if (!bound) continue;
    const spec: { kind: WaveKind; period: number; [k: string]: unknown } = {
      kind: decl.waveKind,
      period: 0,
    };
    for (const [param, outKey, rawType, fallback] of WAVE_SPECS[decl.waveKind]) {
      const expr = bound.get(param);
      const fieldType = rawType === 'amp' ? scaleType : rawType;
      const val = (expr ? s.scalar(expr, fieldType) : null) ?? fallback;
      if (val !== undefined) spec[outKey] = val;
    }
    const waveSpec = spec as WaveSpec;
    if (flapComLiftAmp(waveSpec) !== 0)
      requireRootPositionJoint(
        s,
        rig,
        decl.span,
        'Flap com_lift lands on root/hips-role joints, but none exposes position; add position to a root/hips joint or set com_lift = 0u.',
      );
    result.push({
      target: decl.target,
      property: decl.property,
      axis: decl.axis,
      spec: waveSpec,
      scale,
    });
  }
  return result;
};

const claimChannel = (
  seen: Set<string>,
  target: string,
  prop: AssetMotionChannel,
  span: SourceSpan,
  s: LowerScope,
): boolean =>
  s.unique(
    seen,
    `${target}\u0000${prop}`,
    span,
    'asset.duplicate-motion-track',
    `Channel "${target}.${prop}" can be declared only once per motion, layer or pose.`,
  );

const claimTrackJoint = (
  m: MotionScope,
  seen: Set<string>,
  target: string,
  prop: AssetMotionChannel,
  span: SourceSpan,
): boolean =>
  claimChannel(seen, target, prop, span, m.s) &&
  checkJointChannel(
    m.s,
    m.rig,
    target,
    prop,
    span,
    'Reusable motions target one semantic joint in their nominal rig.',
    true,
  );

const lowerTrackKeys = (
  s: LowerScope,
  track: AssetTrackDecl,
  duration: Fraction | null,
): readonly TypedMotionKey[] => {
  const keys: TypedMotionKey[] = [];
  let prev: AssetNumberValue | null = null;
  const failKey = (span: SourceSpan, msg: string) => s.fail(span, 'asset.invalid-motion-key', msg);
  for (const key of track.keyframes) {
    const time = s.num(key.time, 'second');
    const val = evaluateChannelValue(s, track.property, key.value);
    if (!time || !val) continue;
    const inRange = duration
      ? withinDuration(time.value, time.value, duration)
      : time.value.numerator >= 0n;
    if (!inRange)
      failKey(
        key.time.span,
        duration
          ? 'Motion key time must lie within the declared duration.'
          : 'Track key time must be non-negative.',
      );
    if (prev && !exactLess(prev.value, time.value))
      failKey(key.time.span, 'Motion key times must be strictly increasing.');
    prev = time;
    keys.push({
      time: time as TypedMotionKey['time'],
      value: val,
      interpolation: key.interpolation,
      curve: lowerCurveSpec(s, key.curve),
      span: key.span,
    });
  }
  if (keys.length === 0) failKey(track.span, 'Every motion track requires at least one valid key.');
  return keys;
};

const bindSlotTargets = (
  m: MotionScope,
  binding: AssetTrackBindingDecl,
  group: TypedTrackGroup,
): ReadonlyMap<string, { target: string; span: SourceSpan }> => {
  const known = new Set(group.slots);
  const seenSlots = new Set<string>();
  const targets = new Map<string, { target: string; span: SourceSpan }>();
  for (const { slot, target, span } of binding.entries) {
    if (!known.has(slot)) {
      m.s.badProp(
        span,
        `Unknown track slot "${slot}" in tracks "${group.symbol.name}".`,
        choices(slot, group.slots),
      );
      continue;
    }
    if (
      m.s.unique(
        seenSlots,
        slot,
        span,
        'asset.duplicate-property',
        `Duplicate track binding for slot "${slot}".`,
      )
    )
      targets.set(slot, { target, span });
  }
  for (const slot of group.slots)
    if (!targets.has(slot))
      m.s.issue(
        binding.span,
        'asset.motion-target',
        `Missing target binding for track slot "${slot}" in tracks "${group.symbol.name}".`,
      );
  return targets;
};

const appendBoundTracks = (
  m: MotionScope,
  bindings: readonly AssetTrackBindingDecl[] | undefined,
  seen: Set<string>,
  result: TypedMotionTrack[],
): void => {
  for (const binding of bindings ?? []) {
    const group = m.s.resolveIn(
      binding.tracks,
      'tracks',
      m.trackGroups,
      'Referenced tracks group was not lowered.',
    )?.value;
    if (!group) continue;
    const targets = bindSlotTargets(m, binding, group);
    for (const track of group.tracks) {
      const bound = targets.get(track.target);
      if (!bound || !claimTrackJoint(m, seen, bound.target, track.property, bound.span)) continue;
      if (
        track.keyframes.some((k) => !withinDuration(k.time.value, k.time.value, m.duration.value))
      )
        badKey(m, bound.span, 'Motion key time must lie within the declared duration.');
      result.push({
        target: bound.target,
        property: track.property,
        keyframes: track.keyframes,
        span: bound.span,
      });
    }
  }
};

const collectMotionTracks = (
  m: MotionScope,
  tracks: AssetMotionDecl['tracks'],
  bindings?: readonly AssetTrackBindingDecl[],
): readonly TypedMotionTrack[] => {
  const seen = new Set<string>();
  const result: TypedMotionTrack[] = [];
  appendBoundTracks(m, bindings, seen, result);
  for (const track of tracks) {
    if (!claimTrackJoint(m, seen, track.target, track.property, track.span)) continue;
    result.push({
      target: track.target,
      property: track.property,
      keyframes: lowerTrackKeys(m.s, track, m.duration.value),
      span: track.span,
    });
  }
  return result;
};

const readDurationTime = (
  m: MotionScope,
  expr: ProgramExpr,
  msg: string,
): TypedMotionKey['time'] | null => {
  const sec = m.s.num(expr, 'second');
  if (sec && !withinDuration(sec.value, sec.value, m.duration.value)) badKey(m, expr.span, msg);
  return sec as TypedMotionKey['time'] | null;
};

const resolvePose = ({ s, rig, poses, modulePoses }: MotionScope, key: AssetPoseKeyDecl) => {
  if (poses[key.poseId]) return;
  const symbol = s.state.symbols.get(key.poseId)?.symbol;
  const shared = symbol && modulePoses[symbol.key];
  if (!shared) s.badProp(key.span, `Unknown pose "${key.poseId}" in motion or module.`);
  else if (shared.rig !== rig.symbol.key)
    s.badProp(key.span, `Pose "${key.poseId}" belongs to a different rig.`);
  else poses[key.poseId] = shared.pose;
};

const buildPoseKeys = (
  m: MotionScope,
  keys: readonly AssetPoseKeyDecl[],
): readonly TypedPoseKey[] => {
  const result: TypedPoseKey[] = [];
  for (const pk of keys) {
    resolvePose(m, pk);
    const t = readDurationTime(m, pk.time, 'Pose key time must lie within duration.');
    if (t?.type === 'second')
      result.push({
        time: t,
        poseId: pk.poseId,
        curve: lowerCurveSpec(m.s, pk.curve),
        span: pk.span,
      });
  }
  return result;
};

const readLayerMask = (
  s: LowerScope,
  rig: TypedRigContract,
  prop: AssetPropertyDecl,
): readonly string[] => {
  const items: string[] = [];
  for (const entry of prop.value.kind === 'vector' ? prop.value.values : [prop.value]) {
    const id = nameValue(entry);
    if (id === null || !rig.joints[id])
      s.issue(
        entry.span,
        'asset.motion-target',
        `Layer mask lists ${id === null ? 'a non-name entry' : `"${id}"`}; every mask entry must be a rig joint.`,
        undefined,
        id === null ? undefined : choices(id, Object.keys(rig.joints).sort()),
      );
    else items.push(id);
  }
  return items;
};

const MIRROR_MODES = ['antiphase', 'sync'] as const;

const buildLayers = (
  m: MotionScope,
  layers: readonly AssetMotionLayerDecl[],
): readonly TypedMotionLayer[] =>
  layers.map((layer) => {
    const { s, rig } = m;
    const p = propMap(layer.properties);
    const [modeProp, maskProp, mirrorProp] = [p.get('mode'), p.get('mask'), p.get('mirror')];
    const weight = s.optScalar(p.get('weight'), ['ratio']) ?? 1;
    if (weight < 0 || weight > 1)
      s.badProp(p.get('weight')?.span ?? layer.span, 'Layer weight must lie in 0..1.');
    let mode = layer.mode;
    if (modeProp) {
      const val = matchName(modeProp.value, LAYER_MODES);
      if (!val) s.badProp(modeProp.span, 'Layer mode must be base, override, or additive.');
      else if (layer.mode !== 'base' && layer.mode !== val)
        s.badProp(
          modeProp.span,
          `Layer "${layer.id}" header mode ${layer.mode} conflicts with mode = ${val}.`,
        );
      else mode = val;
    }
    const mirrorMode = !mirrorProp
      ? null
      : (matchName(mirrorProp.value, MIRROR_MODES) ??
        s.badProp(mirrorProp.span, 'Layer mirror must be antiphase or sync.'));
    return {
      id: layer.id,
      mode,
      weight,
      mask: maskProp ? readLayerMask(s, rig, maskProp) : null,
      mirrorMode,
      gait: layer.gait ? buildGaitSpec(m, layer.gait) : null,
      tracks: collectMotionTracks(m, layer.tracks, layer.trackBindings),
      waves: buildWaves(s, rig, layer.waves),
      poseKeys: buildPoseKeys(m, layer.poseKeys),
      span: layer.span,
    };
  });

const SECONDARY_FIELDS: readonly PropFieldSpec[] = [
  ['stiffness', 'stiffness', 'scalar', ['ratio'], 16],
  ['damping', 'damping', 'scalar', ['ratio'], 0.35],
  ['gravity', 'gravity', 'scalar', ['ratio']],
  ['drag', 'drag', 'scalar', ['ratio']],
  ['lag', 'lagSeconds', 'scalar', ['second']],
];

const validateMotionHeader = (s: LowerScope, decl: AssetMotionDecl) => {
  const p = propMap(decl.properties);
  const req = (prop: AssetPropertyDecl | undefined, type: AssetValueType) =>
    prop
      ? s.eval(prop.value, type)
      : s.fail(
          decl.span,
          'asset.missing-motion-property',
          `Motion requires an explicit ${type} property.`,
        );
  const durVal = req(p.get('duration'), 'second');
  const fpsVal = req(p.get('fps'), 'integer');
  const restField = p.get('rest_relative');
  const restVal = restField ? req(restField, 'bool') : null;
  const duration = durVal?.kind === 'number' && durVal.type === 'second' ? durVal : null;
  const fps = fpsVal?.kind === 'number' && fpsVal.type === 'integer' ? fpsVal : null;
  const restValid = !restField || (restVal?.kind === 'boolean' && restVal.value === true);
  if (!duration || duration.value.numerator <= 0n)
    s.issue(decl.span, 'asset.invalid-motion-duration', 'Motion duration must be positive.');
  const fpsInt = exactInt(fps, 'integer');
  if (fpsInt === null || fpsInt <= 0n || fpsInt > BigInt(ASSET_BUDGET.motionFps))
    s.issue(
      decl.span,
      'asset.invalid-motion-fps',
      `Motion fps must be an integer from 1 through ${ASSET_BUDGET.motionFps}.`,
    );
  if (!restValid)
    s.issue(
      decl.span,
      'asset.motion-space',
      'Reusable rig motion must explicitly be rest-space relative.',
    );
  const purpose =
    matchName(p.get('purpose')?.value, modelSchemas.motion.fields.purpose.type.values) ?? undefined;
  const allowed = modelSchemas.motion.fields.loop.type.values;
  const loopName = nameValue(p.get('loop')?.value);
  const loop = matchName(p.get('loop')?.value, allowed);
  if (!loop)
    s.issue(
      p.get('loop')?.value.span ?? decl.span,
      'asset.invalid-motion-loop',
      `Motion loop must be one of ${allowed.join(', ')}.`,
      docsHint('animation'),
      loopName ? choices(loopName, allowed) : undefined,
    );
  if (!duration || !fps || (restField && restVal?.kind !== 'boolean') || !loop) return null;
  if (!withinFrameBudget(duration.value, fps.value))
    return s.fail(
      p.get('duration')?.span ?? decl.span,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${ASSET_BUDGET.motionFrames} frames.`,
    );
  return { duration, fps: fps as AssetIntegerValue, loop, purpose };
};

const readExpressionEntry = (
  m: MotionScope,
  entry: NonNullable<AssetMotionDecl['expressions']>[number]['entries'][number],
): TypedExpressionEntry | null => {
  const msg = 'Expression key time must lie within the declared duration.';
  const startTime = readDurationTime(m, entry.startTime, msg);
  const endTime = entry.endTime ? readDurationTime(m, entry.endTime, msg) : null;
  if (!startTime || (entry.endTime && !endTime)) return null;
  if (endTime && !exactLess(startTime.value, endTime.value))
    return badKey(m, entry.span, 'Expression time range start must precede end.');
  let aperture: TypedExpressionEntry['aperture'] = null;
  if (entry.aperture) {
    const [close, reopen, stagger] = [
      entry.aperture.close,
      entry.aperture.reopen,
      entry.aperture.stagger,
    ].map((expr) => readDurationTime(m, expr, msg));
    if (!close || !reopen || !stagger) return null;
    aperture = { stages: entry.aperture.stages, close, reopen, stagger };
  }
  return { aperture, startTime, endTime, variant: entry.variant, span: entry.span };
};

const buildMotionExpressions = (
  m: MotionScope,
  decl: AssetMotionDecl,
): readonly TypedMotionExpression[] => {
  const out: TypedMotionExpression[] = [];
  const slots = new Set<string>();
  for (const exp of decl.expressions ?? []) {
    if (
      !m.s.unique(
        slots,
        exp.slot,
        exp.span,
        'asset.duplicate-expression-schedule',
        `A motion may define only one expression schedule for slot "${exp.slot}".`,
      )
    )
      continue;
    const entries = exp.entries
      .map((entry) => readExpressionEntry(m, entry))
      .filter((entry): entry is TypedExpressionEntry => entry !== null);
    out.push({ slot: exp.slot, entries, span: exp.span });
  }
  return out;
};

const validateGaitBindings = (
  s: LowerScope,
  layers: readonly TypedMotionLayer[],
  iks: readonly TypedMotionIk[],
) => {
  const claimed = new Set(iks.map((ik) => ik.limb));
  for (const layer of layers) {
    if (!layer.gait || !layer.weight) continue;
    for (const { limb } of layer.gait.feet) {
      s.unique(
        claimed,
        limb,
        layer.span,
        'asset.duplicate-ik-limb',
        `Gait layer "${layer.id}" duplicates a contact lock for "${limb}".`,
      );
    }
  }
};

const requiredJoints = (s: LowerScope, rig: TypedRigContract, decl: AssetMotionDecl) =>
  decl.requiredJoints?.map((ref) => {
    const id = ref.segments.join('.');
    if (!rig.joints[id])
      s.issue(ref.span, 'asset.motion-target', 'Unknown required joint ' + id + '.');
    return id;
  });

const buildPose = (s: LowerScope, rig: TypedRigContract, pose: AssetPoseDecl): TypedPose => {
  const entries: TypedPoseEntry[] = [];
  const seenCh = new Set<string>();
  for (const e of pose.entries) {
    if (
      !claimChannel(seenCh, e.target, e.property, e.span, s) ||
      !checkJointChannel(s, rig, e.target, e.property, e.span)
    )
      continue;
    const val = evaluateChannelValue(s, e.property, e.value);
    if (val) entries.push({ target: e.target, property: e.property, value: val, span: e.span });
  }
  return { id: pose.id, entries };
};

export type ModulePose = {
  rig: string;
  pose: TypedPose;
};

export const buildModulePose = (s: LowerScope, entry: AssemblyEntry): ModulePose | null => {
  const decl = entry.declaration;
  if (decl.kind !== 'pose') return null;
  const rig = readRigContract(s, decl.rig)?.value;
  if (!rig) return null;
  return { rig: rig.symbol.key, pose: buildPose(s, rig, decl) };
};

export interface TypedTrackGroup {
  readonly symbol: AssetSymbolId;
  readonly slots: readonly string[];
  readonly tracks: readonly TypedMotionTrack[];
}

export const buildTrackGroup = (s: LowerScope, entry: AssemblyEntry): TypedTrackGroup | null => {
  const decl = entry.declaration;
  if (decl.kind !== 'tracks') return null;
  const seen = new Set<string>();
  const slots = new Set<string>();
  const tracks: TypedMotionTrack[] = [];
  for (const track of decl.tracks) {
    if (!claimChannel(seen, track.target, track.property, track.span, s)) continue;
    if (track.target.includes('/')) {
      s.issue(track.span, 'asset.motion-target', 'Shared track slots must be simple identifiers.');
      continue;
    }
    slots.add(track.target);
    tracks.push({
      target: track.target,
      property: track.property,
      keyframes: lowerTrackKeys(s, track, null),
      span: track.span,
    });
  }
  if (tracks.length === 0)
    s.issue(
      decl.span,
      'asset.motion-channels',
      'A tracks declaration requires at least one track.',
    );
  return { symbol: entry.symbol, slots: [...slots].sort(compareText), tracks };
};

export const buildMotion = (
  s: LowerScope,
  entry: AssemblyEntry,
  modulePoses: Readonly<Record<string, ModulePose>>,
  trackGroups: Readonly<Record<string, TypedTrackGroup>>,
): TypedMotion | null => {
  const decl = entry.declaration as AssetMotionDecl;
  const resolved = readRigContract(s, decl.rig);
  if (!resolved) return null;
  const rig = resolved.value;
  const header = validateMotionHeader(s, decl);
  if (!header) return null;
  const poses = collectRecord(s, decl.poses, 'asset.duplicate-property', 'Pose', (pose) => {
    if (s.state.symbols.get(pose.id)?.symbol.kind === 'pose')
      s.badProp(pose.span, `Duplicate pose "${pose.id}" in motion and module.`);
    return buildPose(s, rig, pose);
  });
  const m: MotionScope = {
    s,
    rig,
    poses,
    modulePoses,
    trackGroups,
    duration: header.duration,
    loop: header.loop === 'loop',
  };
  const poseKeys = buildPoseKeys(m, decl.poseKeys);
  const expressions = buildMotionExpressions(m, decl);
  const iks: TypedMotionIk[] = decl.iks.map((ik) => {
    checkIkLimb(s, rig, ik.limb, ik.span);
    const footLocks = ik.footLocks.flatMap(([sExpr, eExpr]) => {
      const [st, et] = [s.num(sExpr, 'second'), s.num(eExpr, 'second')];
      if (!st || !et) return [];
      return checkTimeWindow(
        m,
        { ...sExpr.span, end: eExpr.span.end },
        st.value,
        et.value,
        'foot_lock times must satisfy 0s <= start <= end <= duration.',
      )
        ? [{ start: toFloat(st), end: toFloat(et) }]
        : [];
    });
    return { limb: ik.limb, footLocks };
  });
  const layers = buildLayers(m, decl.layers);
  validateGaitBindings(s, layers, iks);
  const secondaries: SecondarySpec[] = decl.secondaries.map((sec) => {
    if (sec.targetKind === 'joint') checkJointChannel(s, rig, sec.targetId, 'rotation', sec.span);
    else if (!Object.hasOwn(rig.chains, sec.targetId))
      s.badProp(sec.span, `Unknown rig chain "${sec.targetId}".`);
    else
      for (const j of rig.chains[sec.targetId]!.joints)
        checkJointChannel(s, rig, j, 'rotation', sec.span);
    return {
      id: `${sec.targetKind}:${sec.targetId}`,
      targetKind: sec.targetKind,
      targetId: sec.targetId,
      ...readProps(s, propMap(sec.properties), SECONDARY_FIELDS),
    } as SecondarySpec;
  });
  return {
    symbol: entry.symbol,
    rig: rig.symbol,
    duration: header.duration as TypedMotion['duration'],
    fps: header.fps,
    loop: header.loop,
    ...(header.purpose && { purpose: header.purpose }),
    requiredJoints: requiredJoints(s, rig, decl),
    source: readMotionSource(s, rig, propMap(decl.properties).get('travel')),
    tracks: collectMotionTracks(m, decl.tracks, decl.trackBindings),
    layers,
    waves: buildWaves(s, rig, decl.waves),
    poses: Object.values(poses),
    poseKeys,
    iks,
    secondaries,
    combat: buildCombatOps(m, decl.combatOps),
    cues: buildCues(m, decl.cues),
    ...(expressions.length > 0 ? { expressions } : {}),
    span: decl.span,
  };
};
