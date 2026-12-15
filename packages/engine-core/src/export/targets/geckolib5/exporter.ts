import type { ExportAdapterInput } from '../../../project/exportInput';
import type { ProjectDocument } from '../../../model';
import type { AssetBuildIdentity } from '../../../project/asset';
import { exportTargetDescriptorForPreset } from '../../compatibility';
import type { ExportBundle } from '../../contract';
import { validateExportTarget } from '../../pipeline/validate';
import { buildMinecraftActorBundle } from '../actor';

export const exportGeckoLib5 = (
  document: ProjectDocument,
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
): ExportBundle => {
  const { artifact, target } = exportTargetDescriptorForPreset('geckolib5');
  const { validation } = validateExportTarget(document, adapter, {
    profileId: target.id,
    errorMessage: 'GeckoLib 5 export validation failed.',
  });
  const { profile } = validation;
  return buildMinecraftActorBundle(validation, build, {
    dialect: 'geckolib5',
    textureLayout: 'java',
    animationEmission: 'always',
    paths: {
      geometry: `assets/${profile.namespace}/geckolib/models/${profile.assetKind}/${profile.modelPath}${artifact.primarySuffix}`,
      animation: `assets/${profile.namespace}/geckolib/animations/${profile.assetKind}/${profile.animationPath}.animation.json`,
    },
  });
};
