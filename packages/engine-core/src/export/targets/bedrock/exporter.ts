import type { ExportAdaptedDocument } from '../../adapter';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { ExportBundle } from '../../contract';
import { validateExportTarget } from '../../pipeline/validate';
import { buildMinecraftActorBundle } from '../actor';

export const exportMinecraftBedrock = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
): ExportBundle => {
  const validation = validateExportTarget(document, {
    profileId: 'minecraft.bedrock',
    errorMessage: 'Minecraft Bedrock export validation failed.',
  });
  const { profile } = validation;
  return buildMinecraftActorBundle(validation, build, {
    rootPath: 'bedrock-resource-pack-assets',
    dialect: 'bedrock',
    textureLayout: 'bedrock',
    animationEmission: 'when-present',
    paths: {
      geometry: `models/${profile.geometryKind}/${profile.modelPath}.geo.json`,
      animation: `animations/${profile.animationPath}.animation.json`,
    },
  });
};
