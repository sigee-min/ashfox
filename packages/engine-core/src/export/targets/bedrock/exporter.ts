import { compareText } from '@ashfox/internal-contracts';
import type { ExportAdaptedDocument } from '../../adapter';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { MinecraftBedrockExportProfile } from '../../../model/exportFormat';
import { createCompactJsonExportFile } from '../../json';
import { createExportBundle } from '../../pipeline/bundle';
import { validateExportTarget } from '../../pipeline/validate';
import { buildMinecraftActorAnimation, createTextureCopy } from '../../minecraft';
import { buildMinecraftGeometry } from '../../minecraft/geometry';
import type { ExportBundle } from '../../contract';
import { exportTargetDescriptorForPreset } from '../../compatibility';

const buildMinecraftBedrockGeometry = (
  document: ExportAdaptedDocument,
  profile: MinecraftBedrockExportProfile,
) => {
  return buildMinecraftGeometry(document, {
    formatVersion: profile.geometryFormatVersion,
    identifier: profile.geometryIdentifier,
    ...(profile.visibleBounds ? { visibleBounds: profile.visibleBounds } : {}),
  });
};

const buildMinecraftBedrockAnimations = (
  document: ExportAdaptedDocument,
  profile: MinecraftBedrockExportProfile,
) => {
  return buildMinecraftActorAnimation(document, {
    formatVersion: profile.animationFormatVersion,
    dialect: 'bedrock',
  });
};

export const exportMinecraftBedrock = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
): ExportBundle => {
  const validation = validateExportTarget(document, {
    profileId: 'minecraft.bedrock',
    errorMessage: 'Minecraft Bedrock export validation failed.',
  });
  const validatedDocument = validation.document;
  const profile = validation.profile;
  const directory = profile.geometryKind;
  const geometryPath = `models/${directory}/${profile.modelPath}.geo.json`;
  const animationPath = `animations/${profile.animationPath}.animation.json`;
  const geometry = buildMinecraftBedrockGeometry(validatedDocument, profile);
  const hasAnimations = Object.keys(validatedDocument.animations).length > 0;
  const textureFiles = Object.values(validatedDocument.textures)
    .sort((left, right) => compareText(left.id, right.id))
    .map((texture) => createTextureCopy(validatedDocument, texture, 'bedrock'));

  return createExportBundle(validatedDocument, build, validation.findings, {
    target: exportTargetDescriptorForPreset('bedrock').target,
    rootPath: 'bedrock-resource-pack-assets',
    entrypoints: [geometryPath, ...(hasAnimations ? [animationPath] : [])],
    files: [
      createCompactJsonExportFile('geometry', geometryPath, geometry),
      ...(hasAnimations
        ? [
            createCompactJsonExportFile(
              'animation',
              animationPath,
              buildMinecraftBedrockAnimations(validatedDocument, profile),
            ),
          ]
        : []),
      ...textureFiles,
    ],
  });
};
