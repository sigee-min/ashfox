import { GAIT_PROFILES } from '../../../../../animation/gaitProfiles';
import type * as Decl from '../../../../../project/program/asset/contract';
import { choices } from '@ashfox/internal-contracts';
import * as Anim from '../../../../../animation/contract';
import {
  GAIT_INPUT_FIELDS,
  inactiveGaitProperties,
  inactiveGaitPropertyMessage,
  resolveGaitContactSchedule,
} from '../../../../../animation/gait';
import { IkConstraintError } from '../../../../../animation/footLock';
import type { SourceSpan } from '../../../../../project/source/contract';
import * as IR from '../../ir';
import * as scope from '../scope';
import * as motion from './scope';

const GAIT_FIELDS: readonly scope.PropFieldSpec[] = [
  ['turn', 'turn', ['degree']],
  ['stride', GAIT_INPUT_FIELDS.stride, ['unit', 'ratio']],
  ['lift', GAIT_INPUT_FIELDS.lift, ['unit', 'ratio']],
  ['bounce', GAIT_INPUT_FIELDS.bounce, ['unit', 'ratio']],
  ['hip_sway', GAIT_INPUT_FIELDS.hip_sway, ['unit', 'ratio']],
  ['counter_twist', GAIT_INPUT_FIELDS.counter_twist, ['degree', 'ratio']],
  ['lean', GAIT_INPUT_FIELDS.lean, ['degree', 'ratio']],
  ['arm_swing', GAIT_INPUT_FIELDS.arm_swing, ['degree', 'ratio']],
  ['stance_duty', GAIT_INPUT_FIELDS.stance_duty, ['ratio']],
  ['phase_offset', GAIT_INPUT_FIELDS.phase_offset, ['ratio']],
  ['speed', GAIT_INPUT_FIELDS.speed, ['unit', 'ratio']],
  ['direction', GAIT_INPUT_FIELDS.direction, 'vec3', 'vec3<ratio>'],
];
const gaitBinding = (
  rig: IR.TypedRigContract,
  slot: Anim.GaitJointRole | Anim.GaitFootRole,
): string | null => {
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
  s: scope.LowerScope,
  p: ReadonlyMap<string, Decl.AssetPropertyDecl>,
  role: Anim.GaitJointRole | Anim.GaitFootRole,
  rig: IR.TypedRigContract,
  kind: 'joint' | 'ik_limb',
  span: SourceSpan,
): string | null => {
  const prop = p.get(role);
  const known = kind === 'joint' ? rig.joints : rig.ikLimbs;
  const id = prop === undefined ? gaitBinding(rig, role) : scope.nameValue(prop.value);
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

const gaitConflict = <K extends string>(
  props: ReadonlyMap<string, Decl.AssetPropertyDecl>,
  first: K,
  second: K,
): readonly [K, K] => {
  const a = props.get(first);
  const b = props.get(second);
  return b && (!a || b.span.start.offset > a.span.start.offset) ? [second, first] : [first, second];
};
const readGaitFields = (
  s: scope.LowerScope,
  p: ReadonlyMap<string, Decl.AssetPropertyDecl>,
  kind: string,
  profile: Anim.GaitSpec['profile'],
) => {
  const inactive = new Set<string>();
  for (const key of inactiveGaitProperties(profile)) {
    inactive.add(key);
    const prop = p.get(key);
    if (prop) s.badProp(prop.span, inactiveGaitPropertyMessage(kind, key));
  }
  if (p.has('speed') && p.has('stride') && !inactive.has('speed') && !inactive.has('stride')) {
    const [later, earlier] = gaitConflict(p, 'stride', 'speed');
    s.badProp(
      p.get(later)!.span,
      `Gait property "${later}" conflicts with "${earlier}"; specify only one of "speed" or "stride".`,
    );
    inactive.add(later);
  }
  return scope.readProps(
    s,
    p,
    GAIT_FIELDS.filter(([key]) => !inactive.has(key)),
  );
};

const standardProfile = (id: string): Anim.GaitSpec['profile'] | undefined =>
  Object.hasOwn(GAIT_PROFILES, id) ? GAIT_PROFILES[id as keyof typeof GAIT_PROFILES] : undefined;
export const buildProfiles = (
  s: scope.LowerScope,
  profiles: Decl.AssetRigContractDecl['profiles'],
) =>
  scope.collectRecord(
    s,
    profiles,
    'asset.duplicate-profile',
    'Gait profile',
    ({ source, id, properties, span }) => {
      const base = standardProfile(source);
      if (!base || standardProfile(id))
        return s.badProp(span, 'Name a distinct profile derived from a standard gait.');
      const props = scope.propMap(properties);
      const referenceLength = s.scalar(props.get('reference_length')?.value, ['unit']) ?? undefined;
      if (referenceLength !== undefined && !(referenceLength > 0))
        s.badProp(span, 'Expected a positive reference length.');
      return { ...base, referenceLength, ...readGaitFields(s, props, id, base) };
    },
  );

const resolveGaitFeet = (
  s: scope.LowerScope,
  p: ReadonlyMap<string, Decl.AssetPropertyDecl>,
  rig: IR.TypedRigContract,
  gaitSpan: SourceSpan,
): Anim.GaitFoot[] => {
  const feet = {} as Record<Anim.GaitFootRole, string | null>;
  for (const role of Anim.GAIT_FOOT_ROLES) {
    const id = resolveGaitId(s, p, role, rig, 'ik_limb', gaitSpan);
    feet[role] = id;
    if (id !== null) motion.checkIkLimb(s, rig, id, p.get(role)?.span ?? gaitSpan);
  }
  if (feet.foot_l !== null && feet.foot_l === feet.foot_r) {
    const [offendingRole, otherRole] = gaitConflict(p, 'foot_l', 'foot_r');
    s.issue(
      p.get(offendingRole)?.span ?? gaitSpan,
      'asset.duplicate-ik-limb',
      `Gait role "${offendingRole}" aliases "${otherRole}" on ik_limb "${feet[offendingRole]}"; bind distinct limbs or set one role to none.`,
    );
    feet[offendingRole] = null;
  }
  return Anim.GAIT_FOOT_ROLES.flatMap((role, i): Anim.GaitFoot | [] => {
    const limb = feet[role];
    if (!limb) return [];
    return {
      pair: 0,
      side: i === 0 ? 'left' : 'right',
      limb,
      anchor: rig.ikLimbs[limb]!.endEffector,
      phase: 0,
    };
  });
};

const readGaitCueFields = (
  m: motion.MotionScope,
  p: ReadonlyMap<string, Decl.AssetPropertyDecl>,
  span: SourceSpan,
  spec: Anim.GaitSpec,
): Anim.GaitSpec => {
  let sides: Set<Anim.GaitFoot['side']>;
  try {
    const schedule = resolveGaitContactSchedule(spec, IR.toFloat(m.duration), m.loop);
    sides = new Set(schedule.contacts.map((contact) => contact.side));
  } catch (error) {
    if (!(error instanceof IkConstraintError)) throw error;
    m.s.issue(span, error.code, error.message);
    return spec;
  }
  const read = (
    key: 'footstep_sound' | 'left_foot_anchor' | 'right_foot_anchor',
    active: boolean,
  ) => {
    const prop = p.get(key);
    if (!active) {
      if (prop) m.s.badProp(prop.span, inactiveGaitPropertyMessage(spec.kind, key));
      return null;
    }
    if (!prop) return undefined;
    const { value } = prop;
    return value.kind === 'string' || (value.kind === 'name' && value.value !== 'none')
      ? value.value
      : m.s.badProp(
          prop.span,
          `Gait ${prop.name} requires a name or string. Only joint and limb roles support none.`,
        );
  };
  const footstepSound = read('footstep_sound', sides.size > 0) ?? undefined;
  if (spec.profile.operation === 'indexed') return { ...spec, footstepSound };
  const anchors = new Map<Anim.GaitFoot['side'], string>();
  for (const side of ['left', 'right'] as const) {
    const key = `${side}_foot_anchor` as const;
    const text = read(key, sides.has(side));
    if (text === null) continue;
    const anchor = text ?? spec.feet.find((foot) => foot.side === side)!.anchor;
    if (!motion.uniqueCueTarget(m.rig, anchor))
      m.s.badProp(
        p.get(key)?.span ?? span,
        `Gait ${key} "${anchor}" must resolve to one anchor, socket or joint.`,
      );
    anchors.set(side, anchor);
  }
  const feet = spec.feet.map((foot) => ({
    ...foot,
    anchor: anchors.get(foot.side) ?? foot.anchor,
  }));
  return { ...spec, footstepSound, feet };
};

const contactRows = (s: scope.LowerScope, prop: Decl.AssetPropertyDecl | undefined) => {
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
const contactPhases = (s: scope.LowerScope, groups: Decl.AssetPropertyDecl | undefined) => {
  const phases = new Map<string, number>();
  for (const row of contactRows(s, groups)) {
    const phase = s.scalar(row[0]!, 'ratio');
    if (phase === null) continue;
    for (const item of row.slice(1)) {
      const id = scope.nameValue(item);
      if (!id || phases.has(id))
        s.badProp(item.span, 'Expected a unique contact in a phase group.');
      else phases.set(id, phase);
    }
  }
  return phases;
};
const contactUnderBody = (rig: IR.TypedRigContract, limb: string, body: string | null) => {
  const ik = rig.ikLimbs[limb]!;
  const foot = rig.joints[ik.endEffector];
  if (
    !body ||
    foot?.limb !== 'leg' ||
    foot.role !== 'end_limb' ||
    !motion.uniqueCueTarget(rig, ik.endEffector)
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
  m: motion.MotionScope,
  p: ReadonlyMap<string, Decl.AssetPropertyDecl>,
  span: SourceSpan,
) => {
  const { s, rig } = m;
  const phases = contactPhases(s, p.get('groups'));
  const feet: Anim.GaitFoot[] = [];
  const joints = new Set<string>();
  contactRows(s, p.get('pairs')).forEach((row, pair) => {
    if (row.length !== 2) s.badProp(span, 'A pair requires one left and one right IK limb.');
    row.forEach((item, i) => {
      const limb = scope.nameValue(item);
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
      motion.checkIkLimb(s, rig, limb, item.span);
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
    return [scope.nameValue(row[0]!) ?? '', scope.nameValue(row[1]!) ?? ''] as const;
  });
  return { feet, neighbors };
};

export const buildGaitSpec = (
  m: motion.MotionScope,
  gait: NonNullable<Decl.AssetMotionLayerDecl['gait']>,
): Anim.GaitSpec | null => {
  const { s, rig } = m;
  const p = scope.propMap(gait.properties);
  const profile = rig.profiles[gait.kind] ?? standardProfile(gait.kind);
  if (!profile)
    return s.fail(gait.span, 'asset.unknown-profile', 'Unknown gait profile ' + gait.kind);
  const indexed = profile.operation === 'indexed';
  const inactive: string[] = indexed
    ? [
        ...Anim.GAIT_FOOT_ROLES,
        'left_foot_anchor',
        'right_foot_anchor',
        ...Anim.GAIT_JOINT_ROLES.filter((k) => k !== 'pelvis' && k !== 'torso'),
      ]
    : ['pairs', 'groups', 'neighbors', 'turn'];
  for (const key of inactive) {
    const prop = p.get(key);
    if (prop) s.badProp(prop.span, `Inactive ${key} on gait ${gait.kind}.`);
  }
  const joints = {} as Record<Anim.GaitJointRole, string | null>;
  for (const role of Anim.GAIT_JOINT_ROLES) {
    const id = inactive.includes(role) ? null : resolveGaitId(s, p, role, rig, 'joint', gait.span);
    joints[role] = id;
    if (id !== null) {
      const span = p.get(role)?.span ?? gait.span;
      motion.checkJointChannel(s, rig, id, 'rotation', span);
      if (role === 'pelvis') motion.checkJointChannel(s, rig, id, 'position', span);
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
  } as Anim.GaitSpec;
  return readGaitCueFields(m, p, gait.span, baseSpec);
};

export const validateGaitBindings = (
  s: scope.LowerScope,
  layers: readonly IR.TypedMotionLayer[],
  declLayers: readonly Decl.AssetMotionLayerDecl[],
  iks: readonly IR.TypedMotionIk[],
) => {
  const claimed = new Set(iks.map((ik) => ik.limb));
  layers.forEach((layer, i) => {
    if (!layer.gait || !layer.weight) return;
    for (const { limb } of layer.gait.feet) {
      s.unique(
        claimed,
        limb,
        declLayers[i]!.span,
        'asset.duplicate-ik-limb',
        `Gait layer "${layer.id}" duplicates a contact lock for "${limb}".`,
      );
    }
  });
};
