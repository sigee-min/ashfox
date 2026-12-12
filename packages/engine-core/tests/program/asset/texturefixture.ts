import assert from 'node:assert/strict';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import { lowerAssetTextures } from '../../../src/compiler/program/asset/textureBinding';
import { body, compileWorkspace, root, surface } from './parserfixture';
import {
  layoutAssetTexture,
  textureOperations,
} from '../../../src/compiler/program/asset/texturePlan';

export const materializeAssetTexturePlan = (...args: Parameters<typeof layoutAssetTexture>) =>
  layoutAssetTexture(...args)?.materialize(null, textureOperations) ?? null;

export const bindConflictingCharts = () => {
  const hir = compileWorkspace(root, {
    surface: surface.replace(
      'texture atlas {',
      `texture atlas {
      background = bg; background_alpha = 255; palette { bg = #101010; }`,
    ),
    body: body.replace('(2u, 2u, 2u)', '(12u, 12u, 12u)'),
  });
  assert.ok(hir.ok);
  const instantiated = instantiateAsset(hir.hir);
  assert.ok(instantiated.ok);
  const ir = instantiated.ir;
  return lowerAssetTextures(hir.hir, {
    ...ir,
    instances: [...ir.instances].reverse(),
  });
};
