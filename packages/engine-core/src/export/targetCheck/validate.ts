import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import type { ExportAdaptedDocument } from '../adapter';
import { validateExportCompatibilityProfile } from '../compatibility/validate';
import type { FindingSink } from '../../validation/contract';
import { validateAnimationExportCapabilities } from './animation';
import { validateGltfProfile } from './gltf';
import { validateJavaBlockProfile } from './block';
import { validateMinecraftActorProfile } from './actor';

export const validateFormatProfile = (
  document: ExportAdaptedDocument,
  add: FindingSink,
): ProjectAnimationCapabilityReport => {
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  validateExportCompatibilityProfile(document).forEach(add);
  validateJavaBlockProfile(document, visibleNodeIds, add);
  validateMinecraftActorProfile(document, visibleNodeIds, add);
  validateGltfProfile(document, visibleNodeIds, add);
  return validateAnimationExportCapabilities(document, visibleNodeIds, add);
};
