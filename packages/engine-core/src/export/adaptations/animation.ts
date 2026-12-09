import type {
  AnimationExportAdaptation,
  ProjectAnimationCapabilityReport,
} from '../../animation/capability/types';
import type { ExportAdaptation, ExportAdaptationReceipt } from '../contract';

const toExportAdaptation = (adaptation: AnimationExportAdaptation): ExportAdaptation => ({
  code: adaptation.code,
  path: adaptation.path,
  message: adaptation.message,
  clipId: adaptation.clipId,
  ...(adaptation.channelId ? { channelId: adaptation.channelId } : {}),
  ...(adaptation.triggerId ? { triggerId: adaptation.triggerId } : {}),
  ...(adaptation.keyframeId ? { keyframeId: adaptation.keyframeId } : {}),
});

export const animationExportAdaptations = (
  report: ProjectAnimationCapabilityReport,
): ExportAdaptationReceipt => {
  const adaptations = report.clips.flatMap((clip) => clip.exportAdaptations);
  return {
    omitted: adaptations
      .filter((adaptation) => adaptation.disposition === 'omitted')
      .map(toExportAdaptation),
    converted: adaptations
      .filter((adaptation) => adaptation.disposition === 'converted')
      .map(toExportAdaptation),
  };
};
