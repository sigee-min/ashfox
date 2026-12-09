import type { ExportAdaptedDocument } from '../../adapter';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { ExportBundle } from '../../contract';
import { validateExportTarget } from '../../pipeline/validate';
import { buildMinecraftActorBundle } from '../actor';

export const exportGeckoLib5 = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
): ExportBundle => {
  const validation = validateExportTarget(document, {
    profileId: 'minecraft.java.geckolib5',
    errorMessage: 'GeckoLib 5 export validation failed.',
  });
  const { profile } = validation;
  return buildMinecraftActorBundle(validation, build, {
    rootPath: 'src/main/resources',
    dialect: 'geckolib5',
    textureLayout: 'java',
    animationEmission: 'always',
    paths: {
      geometry: `assets/${profile.namespace}/geckolib/models/${profile.assetKind}/${profile.modelPath}.geo.json`,
      animation: `assets/${profile.namespace}/geckolib/animations/${profile.assetKind}/${profile.animationPath}.animation.json`,
    },
  });
};
