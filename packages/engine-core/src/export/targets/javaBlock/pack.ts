import type { ExportAdapterInput } from '../../../project/exportInput';
import { compareText } from '@ashfox/internal-contracts';
import type { ProjectDocument } from '../../../model';
import type { AssetBuildIdentity } from '../../../project/asset';
import { exportTargetDescriptorForPreset } from '../../compatibility';
import { createCompactJsonExportFile, createCompactJsonPrimaryExportFile } from '../../json';
import { createTextureCopy } from '../../minecraft';
import { createExportBundle } from '../../pipeline/bundle';
import { validateExportTarget } from '../../pipeline/validate';
import type { ExportBundle } from '../../contract';
import {
  buildMinecraftJavaBlockState,
  buildMinecraftJavaPackMetadata,
  buildMinecraftJavaModel,
} from './exporter';

export const exportMinecraftJavaBlock = (
  document: ProjectDocument,
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
): ExportBundle => {
  const descriptor = exportTargetDescriptorForPreset('java_block');
  const { validation } = validateExportTarget(document, adapter, {
    profileId: descriptor.target.id,
    errorMessage: 'Minecraft Java export validation failed.',
  });
  const validatedDocument = validation.document;
  const profile = validation.profile;
  const packMetadataPath = 'pack.mcmeta';
  const modelPath = `assets/${profile.namespace}/models/block/${profile.modelPath}${descriptor.artifact.primarySuffix}`;
  const blockstatePath = `assets/${profile.namespace}/blockstates/${profile.modelPath}.json`;
  const itemDefinitionPath = `assets/${profile.namespace}/items/${profile.modelPath}.json`;
  const blockModelId = `${profile.namespace}:block/${profile.modelPath}`;
  const model = buildMinecraftJavaModel(validatedDocument);
  const textureFiles = Object.values(validatedDocument.textures)
    .sort((left, right) => compareText(left.id, right.id))
    .map((texture) => createTextureCopy(validatedDocument, texture, 'java'));

  return createExportBundle(
    validatedDocument,
    build,
    validation.findings,
    {
      target: descriptor.target,
      rootPath: descriptor.artifact.rootPath,
      entrypoints: [packMetadataPath, blockstatePath, modelPath, itemDefinitionPath],
      files: [
        createCompactJsonExportFile(
          'manifest',
          packMetadataPath,
          buildMinecraftJavaPackMetadata(validatedDocument),
        ),
        createCompactJsonExportFile(
          'blockstate',
          blockstatePath,
          buildMinecraftJavaBlockState(validatedDocument),
        ),
        createCompactJsonPrimaryExportFile(descriptor.artifact, modelPath, model),
        createCompactJsonExportFile('manifest', itemDefinitionPath, {
          model: { type: 'minecraft:model', model: blockModelId },
        }),
        ...textureFiles,
      ],
    },
    validation.animationCapabilities,
  );
};
