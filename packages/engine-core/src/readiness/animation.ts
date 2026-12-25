import { blockingCanonicalAnimationPreviewIssues } from '../animation/capability/project';
import { isRestPurpose } from '../../../library/sdk/language/motion';
import { idleClipNumericallyCloses } from '../animation/idle/contract';
import { loopClipTransformChannelsClose } from '../animation/loopClosure';
import type { AnimationClip, ProjectDocument, TransformChannel } from '../model';
import type { ProductionReadinessFinding } from './contract';

const RECOMPILE_FIX = 'Correct the owning workspace source and compile it again.';

interface AnimationReadiness {
  readonly findings: readonly ProductionReadinessFinding[];
  readonly counts: {
    readonly idleClips: number;
    readonly idleChannels: number;
    readonly animationClips: number;
    readonly previewableAnimationClips: number;
  };
}

const missingIdleFinding = (): ProductionReadinessFinding => ({
  code: 'production.idle_missing',
  severity: 'error',
  message:
    'No animation clip declares a rest purpose. Add `purpose = rest;` to the resting motion.',
  path: 'animations',
  fix: RECOMPILE_FIX,
});

const idleClipFindings = (
  clip: AnimationClip,
  visibleChannels: readonly TransformChannel[],
): readonly ProductionReadinessFinding[] => {
  if (visibleChannels.length === 0) {
    return [
      {
        code: 'production.idle_channels_missing',
        severity: 'error',
        message:
          `Idle clip "${clip.name}" has no transform channel targeting a node ` +
          'whose subtree carries effectively visible geometry, so it cannot ' +
          'demonstrate a reviewed pose.',
        path: `animations.${clip.id}.channels`,
        clipIds: [clip.id],
        fix: RECOMPILE_FIX,
      },
    ];
  }
  if (!idleClipNumericallyCloses(clip)) {
    return [
      {
        code: 'production.idle_loop_invalid',
        severity: 'error',
        message:
          `Every channel in Idle clip "${clip.name}" must be numeric and ` +
          'closed from time 0 through the clip duration.',
        path: `animations.${clip.id}`,
        clipIds: [clip.id],
        fix: RECOMPILE_FIX,
      },
    ];
  }
  return [];
};

const loopFindings = (document: ProjectDocument): readonly ProductionReadinessFinding[] =>
  Object.values(document.animations).flatMap((clip) => {
    if (
      isRestPurpose(clip.purpose) ||
      clip.loop !== 'loop' ||
      loopClipTransformChannelsClose(clip)
    ) {
      return [];
    }
    return [
      {
        code: 'production.animation_loop_invalid' as const,
        severity: 'error' as const,
        message:
          `Every transform channel in loop clip "${clip.name}" must ` +
          'start at time 0 and close at the clip duration.',
        path: `animations.${clip.id}`,
        clipIds: [clip.id],
        fix: RECOMPILE_FIX,
      },
    ];
  });

const canonicalPreviewFindings = (
  document: ProjectDocument,
): readonly ProductionReadinessFinding[] =>
  Object.values(document.animations).flatMap((clip) => {
    const previewIssues = blockingCanonicalAnimationPreviewIssues(clip);
    if (previewIssues.length === 0) return [];
    const issueCodes = [...new Set(previewIssues.map((issue) => issue.code))];
    return [
      {
        code: 'production.animation_preview_unfaithful',
        severity: 'error',
        message:
          `Animation "${clip.name}" uses semantics the live numeric ` +
          `renderer cannot faithfully preview: ${issueCodes.join(', ')}.`,
        path: `animations.${clip.id}`,
        clipIds: [clip.id],
        fix: RECOMPILE_FIX,
      },
    ];
  });

export const evaluateAnimationReadiness = (
  document: ProjectDocument,
  /** Nodes that are, or parent, visible geometry with enabled faces. */
  geometryCarrierIds: ReadonlySet<string>,
  requireIdle = true,
): AnimationReadiness => {
  const idleClips = Object.values(document.animations).filter((clip) =>
    isRestPurpose(clip.purpose),
  );
  const visibleIdleChannels = idleClips.map((clip) =>
    Object.values(clip.channels).filter((channel) => geometryCarrierIds.has(channel.targetNodeId)),
  );
  const clips = Object.values(document.animations);
  const previewableClips = clips.filter(
    (clip) => blockingCanonicalAnimationPreviewIssues(clip).length === 0,
  );
  const findings: ProductionReadinessFinding[] = [];
  if (requireIdle && idleClips.length === 0) {
    findings.push(missingIdleFinding());
  }
  idleClips.forEach((clip, index) => {
    findings.push(...idleClipFindings(clip, visibleIdleChannels[index] ?? []));
  });
  findings.push(...loopFindings(document), ...canonicalPreviewFindings(document));
  return {
    findings,
    counts: {
      idleClips: idleClips.length,
      idleChannels: visibleIdleChannels.reduce((count, channels) => count + channels.length, 0),
      animationClips: clips.length,
      previewableAnimationClips: previewableClips.length,
    },
  };
};
