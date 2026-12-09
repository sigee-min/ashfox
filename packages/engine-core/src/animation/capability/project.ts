import { compareText } from '@ashfox/internal-contracts';
import type { AnimationClip, ProjectDocument } from '../../model';
import { analyzeAnimationExport, analyzeAnimationExportAdaptations } from './exportAnalysis';
import { analyzeAnimationPreview } from './preview';
import type {
  AnimationExportAdaptation,
  AnimationExportTarget,
  AnimationPreviewIssue,
  AnimationPreviewIssueCode,
  ClipAnimationCapability,
  ProjectAnimationCapabilityReport,
} from './types';

const NON_TRANSFORM_PREVIEW_ISSUES = new Set<AnimationPreviewIssueCode>([
  'sound_trigger',
  'particle_trigger',
  'timeline_trigger',
]);

const blockingAnimationPreviewIssues = (
  clip: AnimationClip,
  targetId: AnimationExportTarget,
  exportAdaptations: readonly AnimationExportAdaptation[],
): readonly AnimationPreviewIssue[] => {
  if (targetId === 'minecraft.java_block') return [];
  const omittedByTarget = new Set<string>(
    exportAdaptations.filter((item) => item.disposition === 'omitted').map((item) => item.code),
  );
  return analyzeAnimationPreview(clip).filter(
    (item) => !NON_TRANSFORM_PREVIEW_ISSUES.has(item.code) && !omittedByTarget.has(item.code),
  );
};

/**
 * The workbench previews the canonical asset, before any target adapter has
 * converted or omitted data.  Its review contract must therefore not depend
 * on a delivery format.
 */
export const blockingCanonicalAnimationPreviewIssues = (
  clip: AnimationClip,
): readonly AnimationPreviewIssue[] =>
  analyzeAnimationPreview(clip).filter((item) => !NON_TRANSFORM_PREVIEW_ISSUES.has(item.code));

const analyzeClipAnimationCapability = (
  clip: AnimationClip,
  targetId: AnimationExportTarget,
): ClipAnimationCapability => {
  const exportAdaptations = analyzeAnimationExportAdaptations(clip, targetId);
  const previewIssues = blockingAnimationPreviewIssues(clip, targetId, exportAdaptations);
  const exportIssues = analyzeAnimationExport(clip, targetId);
  return {
    clipId: clip.id,
    previewable: previewIssues.length === 0,
    exportable: exportIssues.length === 0,
    previewIssues,
    exportIssues,
    exportAdaptations,
  };
};

export const analyzeProjectAnimationCapabilities = (
  document: ProjectDocument,
  targetId: AnimationExportTarget,
): ProjectAnimationCapabilityReport => {
  const clips = Object.values(document.animations)
    .sort((left, right) => compareText(left.id, right.id))
    .map((clip) => analyzeClipAnimationCapability(clip, targetId));
  return {
    targetId,
    previewable: clips.every((clip) => clip.previewable),
    exportable: clips.every((clip) => clip.exportable),
    clips,
  };
};
