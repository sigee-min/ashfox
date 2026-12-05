import { compareText } from '@ashfox/internal-contracts';
import { deepFreeze, freeze } from '../../../immutable';
import type { AnimationClip, AnimationLoopMode } from '../../../model/motion';
import type { EntityId } from '../../../model/identity';
import type { ExpressionMotionSlotSpec } from '../../../model/expression';
import { lowerMotionExpressions } from './canonicalExpr';
import type { BoneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { AssetExactNumber } from './value/contract';
import { lowerBones } from './canonicalBones';
import { bakeInstantiatedMotion, shouldUseMotionBake } from './canonicalBake';
import { lowerChannel, lowerStaticChannels, type MotionTiming } from './canonicalChannels';
import { retargetHumanoidClip } from '../../../animation/retarget';
import { compareDiagnostics } from './diagnostics';
import {
  MAX_MOTION_FRAMES,
  MOTION_FPS_BOUNDARY,
  NUMBER_BOUNDARY,
  addIssue,
  canonicalNumber,
  exactValue,
  hashId,
  registerId,
  type Location,
} from './canonicalSupport';
import type { InstantiatedAssetIr, InstantiatedMotion } from './ir';

type CanonicalRigLoweringResult =
  | Readonly<{
      readonly ok: true;
      readonly bones: readonly BoneNode[];
      readonly roots: readonly EntityId[];
      readonly animations: Readonly<Record<string, AnimationClip>>;
      readonly expressionSpecsByClipId: Readonly<
        Record<string, readonly ExpressionMotionSlotSpec[]>
      >;
    }>
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly AssetDiagnostic[];
    }>;

const motionLocation = (motion: InstantiatedMotion): Location => ({
  path: motion.sourcePath,
  span: motion.span,
});

const isLoopMode = (loop: unknown): loop is AnimationLoopMode =>
  loop === 'once' || loop === 'loop' || loop === 'hold_on_last_frame';

const withinFrameBudget = (
  durationExact: AssetExactNumber | null,
  fpsExact: AssetExactNumber | null,
) =>
  durationExact !== null &&
  fpsExact !== null &&
  durationExact.unit === 'second' &&
  fpsExact.unit === 'plain' &&
  durationExact.numerator * fpsExact.numerator <=
    BigInt(MAX_MOTION_FRAMES) * durationExact.denominator * fpsExact.denominator;

const isRestRelative = (motion: InstantiatedMotion): boolean =>
  motion.restRelative?.kind === 'boolean' &&
  motion.restRelative.type === 'bool' &&
  motion.restRelative.value === true;

const readMotionTiming = (
  motion: InstantiatedMotion,
  location: Location,
  diagnostics: AssetDiagnostic[],
): MotionTiming | null => {
  const durationExact = exactValue(motion.duration);
  const fpsExact = exactValue(motion.fps);
  const duration = canonicalNumber(
    motion.duration,
    'second',
    NUMBER_BOUNDARY,
    location,
    diagnostics,
  );
  const fps = canonicalNumber(motion.fps, 'plain', MOTION_FPS_BOUNDARY, location, diagnostics);
  if (duration === null || fps === null || duration <= 0 || !isRestRelative(motion)) {
    if (duration !== null && duration <= 0) {
      addIssue(
        diagnostics,
        location,
        'asset.motion-duration',
        'Motion duration must be strictly positive.',
      );
    }
    if (motion.restRelative?.value !== true) {
      addIssue(
        diagnostics,
        location,
        'asset.motion-space',
        'Canonical rig motion must be rest-space relative.',
      );
    }
    return null;
  }
  if (!isLoopMode(motion.loop)) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-loop',
      'Motion loop must be once, loop, or hold_on_last_frame.',
    );
    return null;
  }
  if (durationExact === null || !withinFrameBudget(durationExact, fpsExact)) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-frame-limit',
      `Motion duration at its fps must not exceed ${MAX_MOTION_FRAMES} frames.`,
    );
    return null;
  }
  return { duration, durationExact, fps, loop: motion.loop };
};

const buildStaticMotionClip = (
  motion: InstantiatedMotion,
  clipId: string,
  timing: MotionTiming,
  location: Location,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
  initialDiagnostics: number,
): AnimationClip | null => {
  const channels = lowerStaticChannels(
    motion,
    motion.symbol.key,
    timing,
    location,
    semanticToId,
    seenIds,
    diagnostics,
  );
  if (!channels || diagnostics.length !== initialDiagnostics) return null;
  return freeze({
    id: clipId,
    name: motion.symbol.name,
    durationSeconds: timing.duration,
    fps: timing.fps,
    loop: timing.loop,
    channels: freeze(Object.fromEntries(channels.map((channel) => [channel.id, channel]))),
    triggers: freeze({}),
    ...(motion.cues && motion.cues.length > 0 ? { cues: freeze(motion.cues) } : {}),
  });
};

const resolveMotionClipId = (
  symbol: InstantiatedMotion['symbol'],
  location: Location,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): string | null => {
  if (
    typeof symbol.key !== 'string' ||
    symbol.key.length === 0 ||
    typeof symbol.name !== 'string' ||
    symbol.name.length === 0 ||
    symbol.kind !== 'motion'
  ) {
    addIssue(
      diagnostics,
      location,
      'asset.motion-symbol',
      'Motion output requires a complete nominal symbol identity.',
    );
    return null;
  }
  const clipId = hashId('clip', symbol.key);
  return registerId(seenIds, clipId, symbol.key, location, 'clip', diagnostics) ? clipId : null;
};

const lowerMotion = (
  ir: InstantiatedAssetIr,
  bones: readonly BoneNode[],
  motion: InstantiatedMotion,
  semanticToId: ReadonlyMap<string, string>,
  seenIds: Map<string, string>,
  diagnostics: AssetDiagnostic[],
  expressionSpecsByClipId: Record<string, readonly ExpressionMotionSlotSpec[]>,
): AnimationClip | null => {
  const initialDiagnostics = diagnostics.length;
  const location = motionLocation(motion);
  const clipId = resolveMotionClipId(motion.symbol, location, seenIds, diagnostics);
  const timing = clipId === null ? null : readMotionTiming(motion, location, diagnostics);
  if (clipId === null || timing === null) return null;
  const exprSpecs = lowerMotionExpressions(motion, location, diagnostics);
  if (exprSpecs.length > 0) expressionSpecsByClipId[clipId] = exprSpecs;
  const clip = shouldUseMotionBake(motion)
    ? bakeInstantiatedMotion(
        ir,
        bones,
        motion,
        clipId,
        timing.duration,
        timing.fps,
        timing.loop,
        semanticToId,
        seenIds,
        diagnostics,
        (c) =>
          lowerChannel(
            c,
            motion.symbol.key,
            timing,
            location.path,
            semanticToId,
            seenIds,
            diagnostics,
          ),
      )
    : buildStaticMotionClip(
        motion,
        clipId,
        timing,
        location,
        semanticToId,
        seenIds,
        diagnostics,
        initialDiagnostics,
      );
  if (diagnostics.length !== initialDiagnostics || clip === null) return null;
  return retargetHumanoidClip(clip, bones, semanticToId, ir.rig.name);
};

/** Lower the canonical skeleton and its already-retargeted rest-space relative motions. */
export const lowerAssetRigAndMotions = (ir: InstantiatedAssetIr): CanonicalRigLoweringResult => {
  const diagnostics: AssetDiagnostic[] = [];
  try {
    const plan = lowerBones(ir.bones, diagnostics);
    if (plan === null) return deepFreeze({ ok: false, diagnostics });
    const seenIds = new Map<string, string>();
    const clips: AnimationClip[] = [];
    const expressionSpecsByClipId: Record<string, readonly ExpressionMotionSlotSpec[]> =
      Object.create(null);
    for (const motion of [...ir.motions].sort((left, right) =>
      compareText(left.symbol.key, right.symbol.key),
    )) {
      const clip = lowerMotion(
        ir,
        plan.bones,
        motion,
        plan.semanticToId,
        seenIds,
        diagnostics,
        expressionSpecsByClipId,
      );
      if (clip !== null) clips.push(clip);
    }
    if (diagnostics.length > 0) {
      return deepFreeze({
        ok: false,
        diagnostics: [...diagnostics].sort(compareDiagnostics),
      });
    }
    const entries = clips
      .sort((left, right) => compareText(left.id, right.id))
      .map((clip) => [clip.id, clip] as const);
    return deepFreeze({
      ok: true,
      bones: plan.bones,
      roots: plan.roots,
      animations: Object.fromEntries(entries),
      expressionSpecsByClipId,
    });
  } catch {
    const first = ir.bones[0];
    if (first !== undefined) {
      addIssue(
        diagnostics,
        { path: first.sourcePath, span: first.span },
        'asset.canonical-lowering',
        'Canonical rig lowering failed closed.',
      );
    }
    return deepFreeze({
      ok: false,
      diagnostics: [...diagnostics].sort(compareDiagnostics),
    });
  }
};
