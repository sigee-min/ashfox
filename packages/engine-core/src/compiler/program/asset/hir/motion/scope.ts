import { choices, compareText } from '@ashfox/internal-contracts';
import { resolveRootPositionJointId } from '../../../../../animation/layerSample';
import type * as Decl from '../../../../../project/program/asset/contract';
import type { SourceSpan } from '../../../../../project/source/contract';
import * as IR from '../../ir';
import type { AssetNumberValue } from '../../value';
import type { LowerScope } from '../scope';

export type ModulePose = {
  rig: string;
  pose: IR.TypedPose;
};
export interface TypedTrackGroup {
  readonly symbol: IR.AssetSymbolId;
  readonly slots: readonly string[];
  readonly tracks: readonly IR.TypedMotionTrack[];
}
export interface MotionScope {
  readonly s: LowerScope;
  readonly rig: IR.TypedRigContract;
  readonly duration: AssetNumberValue;
  readonly loop: boolean;
  readonly poses: Record<string, IR.TypedPose>;
  readonly modulePoses: Readonly<Record<string, ModulePose>>;
  readonly trackGroups: Readonly<Record<string, TypedTrackGroup>>;
}

export const withinDuration = (
  start: IR.Fraction,
  duration: IR.Fraction | null,
  end = start,
): boolean =>
  start.numerator >= 0n &&
  (start === end || !IR.exactLess(end, start)) &&
  (!duration || !IR.exactLess(duration, end));

export const checkJointChannel = (
  s: LowerScope,
  rig: IR.TypedRigContract,
  target: string,
  prop: Decl.AssetMotionChannel,
  span: SourceSpan,
  track = false,
): boolean => {
  const joint = rig.joints[target];
  if ((track && target.includes('/')) || !Object.hasOwn(rig.joints, target) || !joint) {
    s.issue(
      span,
      'asset.motion-target',
      track
        ? 'Reusable motions target one semantic joint in their nominal rig.'
        : `Unknown rig joint "${target}".`,
    );
    return false;
  }
  if (!joint.channels.includes(prop))
    s.issue(span, 'asset.motion-channel', `Rig joint "${target}" does not expose ${prop}.`);
  return true;
};

export const requireRootPositionJoint = (
  s: LowerScope,
  rig: IR.TypedRigContract,
  span: SourceSpan,
  message: string,
): void => {
  if (resolveRootPositionJointId(Object.values(rig.joints)) === undefined)
    s.issue(span, 'asset.motion-channel', message);
};
export const badKey = (s: LowerScope, span: SourceSpan, msg: string) =>
  s.fail(span, 'asset.invalid-motion-key', msg);
export const lowerTimeWindow = (
  m: MotionScope,
  span: SourceSpan,
  start: IR.Fraction | undefined,
  end: IR.Fraction | undefined,
  message: string,
) => {
  if (!start || !end) return null;
  if (!withinDuration(start, m.duration.value, end)) return badKey(m.s, span, message);
  return { start: IR.fractionToFloat(start), end: IR.fractionToFloat(end) };
};

export const rigTargetGroups = (rig: IR.TypedRigContract) => [rig.anchors, rig.sockets, rig.joints];
export const uniqueCueTarget = (rig: IR.TypedRigContract, id: string): boolean =>
  rigTargetGroups(rig).filter((group) => Object.hasOwn(group, id)).length === 1;

export const checkIkLimb = (
  s: LowerScope,
  rig: IR.TypedRigContract,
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
