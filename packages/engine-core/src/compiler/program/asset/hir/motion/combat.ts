import { choices, compareText } from '@ashfox/internal-contracts';
import type { CombatOps, CueEvent } from '../../../../../animation/contract';
import type * as Decl from '../../../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../../../project/program/syntax/contract';
import { toFloat } from '../../ir';
import { NUMBER_BOUNDARY, evaluateAssetExpression, toAssetCanonicalNumber } from '../../value';
import * as scope from '../scope';
import * as motion from './scope';

type CombatOp = NonNullable<CombatOps[keyof CombatOps]>[number];
const combatSpec = (
  bucket: keyof CombatOps,
  channel: Decl.AssetMotionChannel | null,
  fields: readonly scope.PropFieldSpec[],
) => ({ bucket, channel, fields });
const COMBAT_SPECS = {
  hitstop: combatSpec('hitstops', null, [
    ['hold', 'hold', ['second'], 0.06],
    ['shake', 'shake', ['unit'], 0.25],
  ]),
  smear: combatSpec('smears', 'scale', [
    ['stretch', 'stretch', ['ratio'], 1.5],
    ['axis', 'axis', 'axis'],
  ]),
  recoil: combatSpec('recoils', 'rotation', [
    ['impulse', 'impulseDeg', 'vec3', 'vec3<degree>', [-10, 0, 0]],
    ['decay', 'decay', ['second'], 0.18],
  ]),
  squash: combatSpec('squashes', 'scale', [
    ['duration', 'duration', ['second']],
    ['axis', 'axis', 'axis', 'y'],
    ['amount', 'amount', ['ratio'], -0.15],
    ['pivot', 'pivotHeight', ['unit']],
  ]),
};

const resolveCombatWindow = (
  m: motion.MotionScope,
  op: Decl.AssetCombatOpDecl,
  p: ReadonlyMap<string, Decl.AssetPropertyDecl>,
  before: number,
) => {
  const at = p.get('at');
  const range = op.timeRange;
  if (p.has('range') || (op.kind === 'smear' ? at : range))
    return motion.badKey(
      m.s,
      op.span,
      `${op.kind} requires ${op.kind === 'smear' ? 'a time range' : 'a scalar at time'} when timed.`,
    );
  const first = range?.[0] ?? at?.value;
  const startTime = first ? m.s.num(first, 'second')?.value : { numerator: 0n, denominator: 1n };
  const endTime = range
    ? m.s.num(range[1], 'second')?.value
    : op.kind === 'smear'
      ? { numerator: 1n, denominator: 20n }
      : startTime;
  if (m.s.context.errorCount() > before) return null;
  const window = motion.lowerTimeWindow(
    m,
    op.span,
    startTime,
    endTime,
    `${op.kind} times must be ordered and within the motion duration.`,
  );
  if (window && (!Number.isFinite(window.start) || !Number.isFinite(window.end)))
    return motion.badKey(m.s, op.span, 'Combat times must be finite.');
  return window;
};
const buildSingleCombatOp = (
  m: motion.MotionScope,
  before: number,
  op: Decl.AssetCombatOpDecl,
): CombatOp | null => {
  const spec = COMBAT_SPECS[op.kind];
  const p = scope.propMap(op.properties);
  const joint = op.target ?? scope.nameValue(p.get('joint')?.value);
  if (joint !== null && !Object.hasOwn(m.rig.joints, joint))
    return m.s.fail(op.span, 'asset.motion-target', `Unknown rig joint "${joint}".`);
  const window = resolveCombatWindow(m, op, p, before);
  if (!window) return null;
  if (joint === null && (spec.channel || p.has('joint')))
    return m.s.fail(op.span, 'asset.motion-target', `${op.kind} requires a joint name.`);
  if (spec.channel) {
    motion.checkJointChannel(m.s, m.rig, joint!, spec.channel, op.span);
    if (m.s.context.errorCount() > before) return null;
  }
  const fields = scope.readProps(m.s, p, spec.fields);
  if (op.kind === 'hitstop' && fields.shake !== 0) {
    if (joint !== null) motion.checkJointChannel(m.s, m.rig, joint, 'position', op.span);
    else
      motion.requireRootPositionJoint(
        m.s,
        m.rig,
        op.span,
        'Hitstop shake lands on root/pelvis-role joints, but none exposes position; name a joint with position or set shake = 0u.',
      );
  } else if (op.kind === 'squash' && fields.axis === 'y' && fields.pivotHeight)
    motion.checkJointChannel(m.s, m.rig, joint!, 'position', op.span);
  return {
    kind: op.kind,
    ...(joint ? { jointId: joint } : {}),
    ...(op.kind === 'smear' ? window : { at: window.start }),
    ...fields,
  } as CombatOp;
};

export const buildCombatOps = (
  m: motion.MotionScope,
  ops: readonly Decl.AssetCombatOpDecl[],
): CombatOps => {
  const out: Partial<Record<keyof CombatOps, CombatOp[]>> = {};
  for (const op of ops) {
    const before = m.s.context.errorCount();
    const effect = buildSingleCombatOp(m, before, op);
    if (effect && m.s.context.errorCount() === before)
      (out[COMBAT_SPECS[effect.kind].bucket] ??= []).push(effect);
  }
  return out as CombatOps;
};

type CueScalar = NonNullable<CueEvent['payload']>[string];
const evalCueProp = (s: scope.LowerScope, expr: ProgramExpr): CueScalar | null => {
  if (expr.kind === 'name') return expr.value;
  const res = evaluateAssetExpression(expr, scope.EMPTY_ENV, undefined, 'ratio');
  if (!res.ok)
    return (scope.reportValueDiags(res.diagnostics, s.path, s.context.issue, expr.span), null);
  if (res.value.kind === 'vector')
    return s.badProp(expr.span, 'Cue payloads require scalar values.');
  if (res.value.kind !== 'number') return res.value.value;
  const conv = toAssetCanonicalNumber(res.value.value, NUMBER_BOUNDARY, expr.span);
  if (conv.ok) return conv.value;
  scope.reportValueDiags(conv.diagnostics, s.path, s.context.issue, expr.span);
  return null;
};

export const buildCues = (m: motion.MotionScope, cues: readonly Decl.AssetCueDecl[]) => {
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
const validateCueShape = (m: motion.MotionScope, cue: Decl.AssetCueDecl) => {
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
const buildSingleCue = (
  m: motion.MotionScope,
  cue: Decl.AssetCueDecl,
  eventId: string,
): CueEvent | null => {
  if (!validateCueShape(m, cue)) return null;
  const start = m.s.num(cue.time, 'second');
  const end = cue.endTime ? m.s.num(cue.endTime, 'second') : start;
  if (start && end && cue.endTime && !(toFloat(start) < toFloat(end)))
    return m.s.badProp(
      cue.span,
      'Cue windows require start < end. Split windows at the loop seam.',
    );
  const window = motion.lowerTimeWindow(
    m,
    cue.span,
    start?.value,
    end?.value,
    `Cue "${cue.name}" times must satisfy 0s <= start <= end <= duration.`,
  );
  if (cue.anchor !== null && !motion.uniqueCueTarget(m.rig, cue.anchor)) {
    const cands = motion
      .rigTargetGroups(m.rig)
      .flatMap((group) => Object.keys(group))
      .sort(compareText);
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
  return window
    ? {
        kind: cue.cueKind,
        eventId,
        semantic:
          cue.semantic ??
          ({ sound: 'sound_cue', vfx: 'vfx_trigger', event: 'event' } as const)[cue.cueKind],
        time: window.start,
        ...(cue.endTime ? { endTime: window.end } : {}),
        name: cue.name,
        ...(cue.anchor !== null ? { anchor: cue.anchor } : {}),
        ...(payload ? { payload } : {}),
      }
    : null;
};
