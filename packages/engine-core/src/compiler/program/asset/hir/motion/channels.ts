import { choices, compareText } from '@ashfox/internal-contracts';
import type { CurveSpec, WaveKind } from '../../../../../animation/contract';
import { flapComLiftAmp } from '../../../../../animation/wave';
import type * as Decl from '../../../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../../../project/program/syntax/contract';
import * as IR from '../../ir';
import * as scope from '../scope';
import * as motion from './scope';

export const evaluateChannelValue = (
  s: scope.LowerScope,
  prop: Decl.AssetMotionChannel,
  expr: ProgramExpr,
): IR.TypedPoseEntry['value'] | null => {
  const expected: IR.TypedPoseEntry['value']['type'] = `vec3<${IR.CHANNEL_UNITS[prop]}>`;
  const val = s.eval(expr, expected);
  if (val?.kind !== 'vector' || val.type !== expected) return null;
  if (prop === 'scale' && val.values.some((c) => c.value.numerator <= 0n))
    return s.fail(
      expr.span,
      'asset.invalid-motion-scale',
      'Motion scale values require strictly positive ratio components.',
    );
  return val as IR.TypedPoseEntry['value'];
};

export const lowerCurveSpec = (s: scope.LowerScope, curve: Decl.AssetCurveDecl): CurveSpec => {
  const { name, args } = curve;
  const limit = name === 'cubic' ? 4 : name === 'anticipate' || name === 'overshoot' ? 1 : 0;
  const params: number[] = [];
  for (const [index, arg] of args.entries()) {
    if (index >= limit) {
      s.badProp(
        arg.span,
        `Unexpected argument for curve "${name}". Maximum argument count is ${limit}.`,
      );
      continue;
    }
    const value = s.scalar(arg, 'ratio');
    if (value !== null) params.push(value);
  }
  const kind = name === 'catmullrom' ? 'smooth' : name;
  return params.length > 0 ? { kind, params } : { kind };
};

const waveFields = (
  kind: WaveKind,
  channel: Decl.AssetMotionChannel,
): readonly scope.PropFieldSpec[] => {
  switch (kind) {
    case 'breath':
      return [
        ['period', 'period', 'second', 2.5],
        ['inhale', 'inhale', 'ratio', 0.42],
      ];
    case 'flap':
      return [
        ['period', 'period', 'second', 0.42],
        ['down_ratio', 'downRatio', 'ratio', 0.38],
        ['com_lift', 'comLiftAmp', 'unit'],
      ];
    case 'simplex':
      return [
        ['freq', 'freq', 'ratio', 1.5],
        ['amp', 'amp', IR.CHANNEL_UNITS[channel], 1],
        ['seed', 'seed', 'integer', 1],
        ['period', 'period', 'second', 1],
      ];
  }
};
const readWaveSpec = (
  s: scope.LowerScope,
  { waveKind: kind, property, args }: Decl.AssetWaveBindingDecl,
) => {
  const fields = waveFields(kind, property);
  const bound = new Map<string, Decl.AssetWaveArgDecl>();
  let pos = 0;
  for (const arg of args) {
    const field = arg.name === null ? fields[pos++] : fields.find(([name]) => name === arg.name);
    const name = field?.[0];
    if (name === undefined)
      s.badProp(
        arg.span,
        arg.name === null
          ? `Too many positional arguments for ${kind}. Expected at most ${fields.length}.`
          : `Unknown ${kind} argument "${arg.name}". Expected one of ${fields.map(([key]) => key).join(', ')}.`,
      );
    else if (bound.has(name))
      s.issue(arg.span, 'asset.duplicate-property', `Duplicate ${kind} argument "${name}".`);
    else bound.set(name, arg);
  }
  return bound.size === args.length
    ? { kind, period: 0, ...scope.readProps(s, bound, fields) }
    : null;
};
export const buildWaves = (
  s: scope.LowerScope,
  rig: IR.TypedRigContract,
  waves: readonly Decl.AssetWaveBindingDecl[],
): readonly IR.TypedWaveBinding[] => {
  const result: IR.TypedWaveBinding[] = [];
  for (const decl of waves) {
    if (!motion.checkJointChannel(s, rig, decl.target, decl.property, decl.span)) continue;
    const scale = s.scalar(decl.scale, IR.CHANNEL_UNITS[decl.property]) ?? 1;
    const spec = readWaveSpec(s, decl);
    if (!spec) continue;
    if (flapComLiftAmp(spec) !== 0)
      motion.requireRootPositionJoint(
        s,
        rig,
        decl.span,
        'Flap com_lift lands on root/hips-role joints, but none exposes position; add position to a root/hips joint or set com_lift = 0u.',
      );
    const { target, property, axis } = decl;
    result.push({ target, property, axis, spec, scale });
  }
  return result;
};

type Channel = Pick<Decl.AssetTrackDecl, 'target' | 'property' | 'span'>;
export const channelClaims = (s: scope.LowerScope, rig?: IR.TypedRigContract, track = false) => {
  const seen = new Set<string>();
  return ({ target, property, span }: Channel) =>
    s.unique(
      seen,
      `${target}\u0000${property}`,
      span,
      'asset.duplicate-motion-track',
      `Channel "${target}.${property}" can be declared only once per motion, layer or pose.`,
    ) &&
    (!rig || motion.checkJointChannel(s, rig, target, property, span, track));
};
const KEY_OUTSIDE_DURATION = 'Motion key time must lie within the declared duration.';
const lowerTrack = (
  s: scope.LowerScope,
  track: Decl.AssetTrackDecl,
  duration: IR.Fraction | null,
): IR.TypedMotionTrack => {
  const keys: IR.TypedMotionKey[] = [];
  let prev: IR.Fraction | undefined;
  for (const key of track.keyframes) {
    const time = s.num(key.time, 'second');
    const val = evaluateChannelValue(s, track.property, key.value);
    if (!time || !val) continue;
    if (!motion.withinDuration(time.value, duration))
      motion.badKey(
        s,
        key.time.span,
        duration ? KEY_OUTSIDE_DURATION : 'Track key time must be non-negative.',
      );
    if (prev && !IR.exactLess(prev, time.value))
      motion.badKey(s, key.time.span, 'Motion key times must be strictly increasing.');
    prev = time.value;
    keys.push({
      time: time as IR.TypedMotionKey['time'],
      value: val,
      curve: lowerCurveSpec(s, key.curve),
      span: key.span,
    });
  }
  if (keys.length === 0)
    motion.badKey(s, track.span, 'Every motion track requires at least one valid key.');
  return { target: track.target, property: track.property, keyframes: keys, span: track.span };
};

const bindSlotTargets = (
  s: scope.LowerScope,
  binding: Decl.AssetTrackBindingDecl,
  group: motion.TypedTrackGroup,
) => {
  const targets = new Map<string, Decl.AssetTrackBindingEntryDecl | undefined>();
  for (const slot of group.slots) targets.set(slot, undefined);
  for (const entry of binding.entries) {
    const { slot, span } = entry;
    if (!targets.has(slot)) {
      s.badProp(
        span,
        `Unknown track slot "${slot}" in tracks "${group.symbol.name}".`,
        choices(slot, group.slots),
      );
    } else if (targets.get(slot)) {
      s.issue(span, 'asset.duplicate-property', `Duplicate track binding for slot "${slot}".`);
    } else targets.set(slot, entry);
  }
  for (const [slot, target] of targets)
    if (!target)
      s.issue(
        binding.span,
        'asset.motion-target',
        `Missing target binding for track slot "${slot}" in tracks "${group.symbol.name}".`,
      );
  return targets;
};
export const collectMotionTracks = (
  m: motion.MotionScope,
  { tracks, trackBindings }: Decl.AssetMotionDecl | Decl.AssetMotionLayerDecl,
): readonly IR.TypedMotionTrack[] => {
  const claim = channelClaims(m.s, m.rig, true);
  const result: IR.TypedMotionTrack[] = [];
  for (const binding of trackBindings ?? []) {
    const group = m.s.resolveIn(
      binding.tracks,
      'tracks',
      m.trackGroups,
      'Referenced tracks group was not lowered.',
    )?.value;
    if (!group) continue;
    const targets = bindSlotTargets(m.s, binding, group);
    for (const track of group.tracks) {
      const bound = targets.get(track.target);
      if (!bound) continue;
      const resolved = { ...track, target: bound.target, span: bound.span };
      if (!claim(resolved)) continue;
      if (track.keyframes.some((k) => !motion.withinDuration(k.time.value, m.duration.value)))
        motion.badKey(m.s, bound.span, KEY_OUTSIDE_DURATION);
      result.push(resolved);
    }
  }
  for (const track of tracks)
    if (claim(track)) result.push(lowerTrack(m.s, track, m.duration.value));
  return result;
};

export const buildTrackGroup = (
  s: scope.LowerScope,
  entry: scope.AssemblyEntry,
): motion.TypedTrackGroup | null => {
  const decl = entry.declaration;
  if (decl.kind !== 'tracks') return null;
  const claim = channelClaims(s);
  const slots = new Set<string>();
  const tracks: IR.TypedMotionTrack[] = [];
  for (const track of decl.tracks) {
    if (!claim(track)) continue;
    if (track.target.includes('/')) {
      s.issue(track.span, 'asset.motion-target', 'Shared track slots must be simple identifiers.');
      continue;
    }
    slots.add(track.target);
    tracks.push(lowerTrack(s, track, null));
  }
  if (tracks.length === 0)
    s.issue(
      decl.span,
      'asset.motion-channels',
      'A tracks declaration requires at least one track.',
    );
  return { symbol: entry.symbol, slots: [...slots].sort(compareText), tracks };
};
