import {
  layoutAssetTexture,
  textureOperations,
} from '../../../src/compiler/program/asset/texturePlan';

export const materializeAssetTexturePlan = (...args: Parameters<typeof layoutAssetTexture>) =>
  layoutAssetTexture(...args)?.materialize(null, textureOperations) ?? null;
