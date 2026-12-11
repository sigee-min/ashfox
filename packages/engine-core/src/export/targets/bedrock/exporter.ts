import type { ExportAdaptedDocument } from '../../adapter';
import type { AssetBuildIdentity } from '../../../project/asset';
import { exportTargetDescriptorForPreset } from '../../compatibility';
import type { ExportBundle } from '../../contract';
import { validateExportTarget } from '../../pipeline/validate';
import { buildMinecraftActorBundle } from '../actor';

export const exportMinecraftBedrock = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
): ExportBundle => {
  const { artifact, target } = exportTargetDescriptorForPreset('bedrock');
  const validation = validateExportTarget(document, {
    profileId: target.id,
    errorMessage: 'Minecraft Bedrock export validation failed.',
  });
  const { profile } = validation;
  return buildMinecraftActorBundle(validation, build, {
    dialect: 'bedrock',
    textureLayout: 'bedrock',
    animationEmission: 'when-present',
    paths: {
      geometry: `models/${profile.geometryKind}/${profile.modelPath}${artifact.primarySuffix}`,
      animation: `animations/${profile.animationPath}.animation.json`,
    },
  });
};
