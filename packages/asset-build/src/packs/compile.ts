import type { DirectoryExport, DirectoryPack } from '@ashfox/engine-core';
import type { Artifact, CatalogAsset, PackEncoder } from '../bundle/contract';
import { compileJavaPack } from './minecraft/compile';
import { compileGamePack } from './game/compile';
export const compilePack = (
  pack: DirectoryPack,
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
  exports: readonly DirectoryExport[],
  encoder?: PackEncoder,
): Promise<readonly Artifact[]> =>
  pack.format === 'minecraft_java'
    ? compileJavaPack(pack, assets, artifacts, exports, encoder)
    : compileGamePack(pack, assets, artifacts, encoder);
