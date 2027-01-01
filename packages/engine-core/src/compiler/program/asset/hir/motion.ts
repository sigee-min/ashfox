import { readMotionSource } from './travel';
import { choices } from '@ashfox/internal-contracts';
import type { SecondarySpec } from '../../../../animation/contract';
import type * as Decl from '../../../../project/program/asset/contract';
import { modelSchemas } from '../../../../project/program/syntax/modelSchema';
import { docsHint } from '../../../../project/source/suggest';
import * as IR from '../ir';
import * as scope from './scope';
import * as motion from './motion/scope';
import { validateGaitBindings } from './motion/gait';
import { buildCombatOps, buildCues } from './motion/combat';
import { buildWaves, collectMotionTracks } from './motion/channels';
import { buildPoseKeys, buildLayers, buildMotionExpressions, buildPose } from './motion/poses';

export { buildProfiles } from './motion/gait';
export { buildModulePose } from './motion/poses';
export { buildTrackGroup } from './motion/channels';
export type { ModulePose, TypedTrackGroup } from './motion/scope';

const SECONDARY_FIELDS: readonly scope.PropFieldSpec[] = [
  ['stiffness', 'stiffness', ['ratio'], 16],
  ['damping', 'damping', ['ratio'], 0.35],
  ['gravity', 'gravity', ['ratio']],
  ['drag', 'drag', ['ratio']],
  ['lag', 'lagSeconds', ['second']],
];

const validateMotionHeader = (
  s: scope.LowerScope,
  decl: Decl.AssetMotionDecl,
  p: ReadonlyMap<string, Decl.AssetPropertyDecl>,
) => {
  const requiredNumber = (name: 'duration' | 'fps', type: 'second' | 'integer') => {
    const prop = p.get(name);
    if (!prop)
      return s.fail(
        decl.span,
        'asset.missing-motion-property',
        `Motion requires an explicit ${type} property.`,
      );
    const value = s.num(prop.value, type);
    return value?.type === type ? value : null;
  };
  const duration = requiredNumber('duration', 'second');
  const fps = requiredNumber('fps', 'integer');
  const restField = p.get('rest_relative');
  const rest = restField && s.eval(restField.value, 'bool');
  if (!duration || duration.value.numerator <= 0n)
    s.issue(decl.span, 'asset.invalid-motion-duration', 'Motion duration must be positive.');
  const fpsInt = scope.exactInt(fps);
  if (fpsInt === null || fpsInt <= 0n || fpsInt > BigInt(IR.ASSET_BUDGET.motionFps))
    s.issue(
      decl.span,
      'asset.invalid-motion-fps',
      `Motion fps must be an integer from 1 through ${IR.ASSET_BUDGET.motionFps}.`,
    );
  if (restField && (rest?.kind !== 'boolean' || !rest.value))
    s.issue(
      decl.span,
      'asset.motion-space',
      'Reusable rig motion must explicitly be rest-space relative.',
    );
  const purpose =
    scope.matchName(p.get('purpose')?.value, modelSchemas.motion.fields.purpose.type.values) ??
    undefined;
  const allowed = modelSchemas.motion.fields.loop.type.values;
  const loopExpr = p.get('loop')?.value;
  const loop = scope.matchName(loopExpr, allowed);
  if (!loop) {
    const loopName = scope.nameValue(loopExpr);
    s.issue(
      loopExpr?.span ?? decl.span,
      'asset.invalid-motion-loop',
      `Motion loop must be one of ${allowed.join(', ')}.`,
      docsHint('animation'),
      loopName ? choices(loopName, allowed) : undefined,
    );
  }
  if (!duration || !fps || (restField && rest?.kind !== 'boolean') || !loop) return null;
  if (!IR.withinFrameBudget(duration.value, fps.value))
    return s.fail(
      p.get('duration')?.span ?? decl.span,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${IR.ASSET_BUDGET.motionFrames} frames.`,
    );
  return { duration, fps: fps as IR.AssetIntegerValue, loop, purpose };
};

const requiredJoints = (
  s: scope.LowerScope,
  rig: IR.TypedRigContract,
  decl: Decl.AssetMotionDecl,
) =>
  decl.requiredJoints?.map((ref) => {
    const id = ref.segments.join('.');
    if (!rig.joints[id])
      s.issue(ref.span, 'asset.motion-target', 'Unknown required joint ' + id + '.');
    return id;
  });

export const buildMotion = (
  s: scope.LowerScope,
  entry: scope.AssemblyEntry,
  modulePoses: Readonly<Record<string, motion.ModulePose>>,
  trackGroups: Readonly<Record<string, motion.TypedTrackGroup>>,
): IR.TypedMotion | null => {
  const decl = entry.declaration as Decl.AssetMotionDecl;
  const resolved = scope.readRigContract(s, decl.rig);
  if (!resolved) return null;
  const rig = resolved.value;
  const props = scope.propMap(decl.properties);
  const owner = props.get('set');
  const motionSet = scope.nameValue(owner?.value);
  if (owner && (!motionSet || !/^[a-z][a-z0-9_]{0,63}$/u.test(motionSet)))
    return s.fail(owner.span, 'asset.motion-set', 'Expected a lowercase motion set identifier.');
  const header = validateMotionHeader(s, decl, props);
  if (!header) return null;
  const poses = scope.collectRecord(s, decl.poses, 'asset.duplicate-property', 'Pose', (pose) => {
    if (s.state.symbols.get(pose.id)?.symbol.kind === 'pose')
      s.badProp(pose.span, `Duplicate pose "${pose.id}" in motion and module.`);
    return buildPose(s, rig, pose);
  });
  const m: motion.MotionScope = {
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
  const iks: IR.TypedMotionIk[] = decl.iks.map((ik) => {
    motion.checkIkLimb(s, rig, ik.limb, ik.span);
    const footLocks = ik.footLocks.flatMap(
      ([start, end]) =>
        motion.lowerTimeWindow(
          m,
          { ...start.span, end: end.span.end },
          s.num(start, 'second')?.value,
          s.num(end, 'second')?.value,
          'foot_lock times must satisfy 0s <= start <= end <= duration.',
        ) ?? [],
    );
    return { limb: ik.limb, footLocks };
  });
  const layers = buildLayers(m, decl.layers);
  validateGaitBindings(s, layers, decl.layers, iks);
  const secondaries: SecondarySpec[] = decl.secondaries.map((sec) => {
    if (sec.targetKind === 'joint')
      motion.checkJointChannel(s, rig, sec.targetId, 'rotation', sec.span);
    else if (!Object.hasOwn(rig.chains, sec.targetId))
      s.badProp(sec.span, `Unknown rig chain "${sec.targetId}".`);
    else
      for (const j of rig.chains[sec.targetId]!.joints)
        motion.checkJointChannel(s, rig, j, 'rotation', sec.span);
    return {
      id: `${sec.targetKind}:${sec.targetId}`,
      targetKind: sec.targetKind,
      targetId: sec.targetId,
      ...scope.readProps(s, scope.propMap(sec.properties), SECONDARY_FIELDS),
    } as SecondarySpec;
  });
  return {
    symbol: entry.symbol,
    rig: rig.symbol,
    duration: header.duration as IR.TypedMotion['duration'],
    fps: header.fps,
    loop: header.loop,
    ...(motionSet && { motionSet }),
    ...(header.purpose && { purpose: header.purpose }),
    requiredJoints: requiredJoints(s, rig, decl),
    source: readMotionSource(s, rig, props.get('travel')),
    tracks: collectMotionTracks(m, decl),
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
