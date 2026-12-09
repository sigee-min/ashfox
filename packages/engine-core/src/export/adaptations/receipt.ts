import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import type { ExportAdaptedDocument } from '../adapter';
import type { ExportAdaptationReceipt } from '../contract';
import { animationExportAdaptations } from './animation';
import { minecraftNameAdaptations } from '../minecraft/adapt';
import { sceneExportAdaptations, sceneExportConversions } from './scene';

export const createExportAdaptationReceipt = (
  document: ExportAdaptedDocument,
  animationCapabilities: ProjectAnimationCapabilityReport,
): ExportAdaptationReceipt => {
  if (animationCapabilities.targetId !== document.formatProfile.id) {
    throw new TypeError(
      `Animation capability report target "${animationCapabilities.targetId}" does not match export profile "${document.formatProfile.id}".`,
    );
  }
  const animation = animationExportAdaptations(animationCapabilities);
  return {
    omitted: [...animation.omitted, ...sceneExportAdaptations(document)],
    converted: [
      ...animation.converted,
      ...sceneExportConversions(document),
      ...minecraftNameAdaptations(document),
    ],
  };
};
