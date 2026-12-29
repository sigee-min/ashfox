import { compareText } from '@ashfox/internal-contracts';
import type { AnimationClip, ProjectDocument } from '../../model';
import { analyzeAnimationExport, analyzeAnimationExportAdaptations } from './exportAnalysis';
import type {
  AnimationExportTarget,
  ClipAnimationCapability,
  ProjectAnimationCapabilityReport,
} from './types';

const analyzeClipAnimationCapability = (
  clip: AnimationClip,
  targetId: AnimationExportTarget,
): ClipAnimationCapability => {
  const exportAdaptations = analyzeAnimationExportAdaptations(clip, targetId);
  const exportIssues = analyzeAnimationExport(clip, targetId);
  return {
    clipId: clip.id,
    exportable: exportIssues.length === 0,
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
    exportable: clips.every((clip) => clip.exportable),
    clips,
  };
};
