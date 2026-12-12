import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { formatDidYouMean } from '../../../project/source/suggest';
import {
  GAIT_DEFAULT_FOOT_ANCHORS,
  GAIT_DEFAULT_IDS,
  GAIT_FOOT_ROLES,
  GAIT_JOINT_ROLES,
  type GaitFootRole,
  type GaitJointRole,
} from '../../../animation/contract';
import type {
  AssetMotionChannel,
  AssetMotionLayerDecl,
  AssetPropertyDecl,
} from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import type { AssemblyContext, AssemblyState } from './assembly';
import type { TypedRigContract } from './contract';

const LAYER_MODES = ['base', 'override', 'additive'] as const;
const LAYER_PROPS = ['mode', 'weight', 'mask', 'mirror'] as const;

/** Report a rig joint that lacks the channel an authored operation writes. */
export const checkJointChannel = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  target: string,
  property: AssetMotionChannel,
  span: SourceSpan,
): boolean => {
  const joint = rig.joints[target];
  if (joint === undefined) {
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

/** Reject a timeline window outside `0..duration` or with `end < start`. */
export const checkTimeWindow = (
  context: AssemblyContext,
  state: AssemblyState,
  span: SourceSpan,
  label: string,
  start: number,
  end: number,
  duration: number,
): void => {
  if (start < 0 || end > duration || end < start) {
    context.issue(
      state.path,
      span,
      'asset.invalid-motion-key',
      `${label} ${start}s..${end}s must satisfy 0s <= start <= end <= duration (${duration}s).`,
    );
  }
};

/** The limb's end joint: its `end_effector`, else the lower joint's only child. */
const ikEndJoint = (rig: TypedRigContract, limbId: string): string | null => {
  const limb = rig.ikLimbs[limbId]!;
  if (limb.endEffector !== null) return limb.endEffector;
  const children = Object.values(rig.joints).filter((j) => j.parent === limb.chain[1]);
  return children.length === 1 ? children[0]!.id : null;
};

/** Validate a limb a motion opts into IK: it exists, rotates, and has a measurable end joint. */
export const checkIkLimb = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  limbId: string,
  span: SourceSpan,
): void => {
  const limb = rig.ikLimbs[limbId];
  if (limb === undefined) {
    const known = Object.keys(rig.ikLimbs).sort(compareText);
    context.issue(
      state.path,
      span,
      'asset.invalid-property',
      `Unknown ik_limb "${limbId}" on rig.${formatDidYouMean(limbId, known)}`,
    );
    return;
  }
  for (const joint of limb.chain) checkJointChannel(context, state, rig, joint, 'rotation', span);
  if (ikEndJoint(rig, limbId) === null) {
    context.issue(
      state.path,
      span,
      'asset.missing-ik-joint',
      `IK limb "${limbId}" needs end_effector: joint "${limb.chain[1]}" has no single child to measure the lower bone.`,
    );
  }
};

const nameValue = (expr: ProgramExpr | undefined): string | null =>
  expr?.kind === 'name' ? expr.value : null;

interface LayerProps {
  readonly mode: AssetMotionLayerDecl['mode'];
  readonly mask: readonly string[] | null;
  readonly mirrorMode: 'antiphase' | 'sync' | null;
}

const readMask = (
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
      const label = id === null ? 'a non-name entry' : `"${id}"`;
      const hint = id === null ? '' : formatDidYouMean(id, Object.keys(rig.joints).sort());
      context.issue(
        state.path,
        entry.span,
        'asset.motion-target',
        `Layer mask lists ${label}; every mask entry must be a rig joint.${hint}`,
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
  fallback: LayerProps['mode'],
): LayerProps['mode'] => {
  const value = nameValue(prop.value);
  if (value === null || !(LAYER_MODES as readonly string[]).includes(value)) {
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
  return value as LayerProps['mode'];
};

const readLayerMirror = (
  context: AssemblyContext,
  state: AssemblyState,
  prop: AssetPropertyDecl,
): LayerProps['mirrorMode'] => {
  const value = nameValue(prop.value);
  if (value === 'antiphase' || value === 'sync') return value;
  context.issue(
    state.path,
    prop.span,
    'asset.invalid-property',
    'Layer mirror must be antiphase or sync.',
  );
  return null;
};

/** Closed layer properties: `mode`, `weight`, `mask`, `mirror`; unknown names are rejected. */
export const readLayerProps = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  layer: AssetMotionLayerDecl,
): LayerProps => {
  let mode = layer.mode;
  let mask: readonly string[] | null = null;
  let mirrorMode: LayerProps['mirrorMode'] = null;
  for (const prop of layer.properties) {
    if (!(LAYER_PROPS as readonly string[]).includes(prop.name)) {
      context.issue(
        state.path,
        prop.span,
        'asset.invalid-property',
        `Unknown layer property "${prop.name}".${formatDidYouMean(prop.name, LAYER_PROPS)}`,
      );
      continue;
    }
    if (prop.name === 'mode') mode = readLayerMode(context, state, layer, prop, mode);
    else if (prop.name === 'mask') mask = readMask(context, state, rig, prop);
    else if (prop.name === 'mirror') mirrorMode = readLayerMirror(context, state, prop);
  }
  return { mode, mask, mirrorMode };
};

/** Reject a layer weight outside `0..1`. */
export const checkLayerWeight = (
  context: AssemblyContext,
  state: AssemblyState,
  layer: AssetMotionLayerDecl,
  weight: number,
): void => {
  if (weight >= 0 && weight <= 1) return;
  const span = layer.properties.find((p) => p.name === 'weight')?.span ?? layer.span;
  context.issue(state.path, span, 'asset.invalid-property', 'Layer weight must lie in 0..1.');
};

const resolveGaitId = (
  context: AssemblyContext,
  state: AssemblyState,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  role: GaitJointRole | GaitFootRole,
  known: Readonly<Record<string, unknown>>,
  kind: 'joint' | 'ik_limb',
  span: SourceSpan,
): string | null => {
  const prop = map.get(role);
  const id = prop === undefined ? GAIT_DEFAULT_IDS[role] : nameValue(prop.value);
  if (id === null) {
    context.issue(
      state.path,
      prop?.span ?? span,
      'asset.invalid-property',
      `Gait role ${role} must name a rig ${kind} or none.`,
    );
    return null;
  }
  if (id === 'none') return null;
  if (known[id] === undefined) {
    const origin = prop ? `maps to` : `defaults to`;
    context.issue(
      state.path,
      prop?.span ?? span,
      kind === 'joint' ? 'asset.motion-target' : 'asset.invalid-property',
      `Gait role ${role} ${origin} unknown rig ${kind} "${id}"; set ${role} = <${kind}>; or ${role} = none;.${formatDidYouMean(id, Object.keys(known).sort())}`,
    );
    return null;
  }
  return id;
};

interface GaitMapping {
  readonly joints: Readonly<Record<GaitJointRole, string | null>>;
  readonly feet: Readonly<Record<GaitFootRole, string | null>>;
}

/** Resolve every gait role to a rig joint / ik_limb (explicit, conventional default, or none). */
export const resolveGaitMapping = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  map: ReadonlyMap<string, AssetPropertyDecl>,
  span: SourceSpan,
): GaitMapping => {
  const joints = {} as Record<GaitJointRole, string | null>;
  for (const role of GAIT_JOINT_ROLES) {
    const id = resolveGaitId(context, state, map, role, rig.joints, 'joint', span);
    joints[role] = id;
    if (id === null) continue;
    checkJointChannel(context, state, rig, id, 'rotation', map.get(role)?.span ?? span);
    if (role === 'pelvis') {
      checkJointChannel(context, state, rig, id, 'position', map.get(role)?.span ?? span);
    }
  }
  const feet = {} as Record<GaitFootRole, string | null>;
  for (const role of GAIT_FOOT_ROLES) {
    const id = resolveGaitId(context, state, map, role, rig.ikLimbs, 'ik_limb', span);
    feet[role] = id;
    if (id !== null) checkIkLimb(context, state, rig, id, map.get(role)?.span ?? span);
  }
  return { joints: freeze(joints), feet: freeze(feet) };
};

/** Footstep cue anchors must name a rig anchor or joint. */
export const checkGaitAnchor = (
  context: AssemblyContext,
  state: AssemblyState,
  rig: TypedRigContract,
  side: 'left' | 'right',
  anchor: string | undefined,
  span: SourceSpan,
): void => {
  const id = anchor ?? GAIT_DEFAULT_FOOT_ANCHORS[side];
  if (rig.anchors[id] !== undefined || rig.joints[id] !== undefined) return;
  context.issue(
    state.path,
    span,
    'asset.invalid-property',
    `Gait ${side}_foot_anchor "${id}" is not a rig anchor or joint.`,
  );
};
