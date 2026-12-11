import type { DirectoryExport, DirectoryPack } from '@ashfox/engine-core/exports/nonWorld';
import type { Artifact, CatalogAsset, PackEncoder } from '../bundle/contract';
import { compileJavaPack } from './minecraft/compile';
import { compileGamePack } from './game/compile';
import type { GamePackOptions } from './game/contract';
export const compilePack = (
  pack: DirectoryPack,
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
  exports: readonly DirectoryExport[],
  encoder?: PackEncoder,
  gameOptions?: GamePackOptions,
): Promise<readonly Artifact[]> =>
  pack.format === 'minecraft_java'
    ? compileJavaPack(pack, assets, artifacts, exports, encoder)
    : compileGamePack(pack, assets, artifacts, encoder, gameOptions);
