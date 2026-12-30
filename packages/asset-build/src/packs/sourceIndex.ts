import type { CatalogAsset } from '../bundle/contract';

export interface IndexedCatalogAssetFiles {
  readonly glbPath?: string;
  readonly structureMetaPath?: string;
  readonly hooksPath?: string;
  readonly batBinPath?: string;
  readonly batJsonPath?: string;
  readonly pngPath?: string;
  readonly spriteMetaPath?: string;
  readonly vfxSpecPath?: string;
  readonly worldMetaPath?: string;
  readonly wavPaths: ReadonlyMap<string, string>;
}

const findBySuffix = (files: CatalogAsset['files'], suffix: string): string | undefined =>
  files.find((file) => file.path.endsWith(suffix))?.path;

/** Pre-index an asset's file paths by extension and WAV variant id for O(1) lookup. */
export const indexCatalogAssetFiles = (asset: CatalogAsset): IndexedCatalogAssetFiles => {
  const wavPaths = new Map<string, string>();
  for (const file of asset.files) {
    if (!file.path.endsWith('.wav')) continue;
    const slash = file.path.lastIndexOf('/');
    const variantId = file.path.slice(slash + 1, -4);
    if (slash >= 0 && !wavPaths.has(variantId)) wavPaths.set(variantId, file.path);
  }
  return {
    glbPath: findBySuffix(
      asset.files.filter((f) => !f.path.endsWith('.motion.glb')),
      '.glb',
    ),
    structureMetaPath: findBySuffix(asset.files, '.structure.json'),
    hooksPath: findBySuffix(asset.files, '.hooks.json'),
    batBinPath: findBySuffix(asset.files, '.bat.bin'),
    batJsonPath: findBySuffix(asset.files, '.bat.json'),
    pngPath: findBySuffix(asset.files, '.png'),
    spriteMetaPath: findBySuffix(asset.files, '.sprite.json'),
    vfxSpecPath: findBySuffix(asset.files, '.vfx.json'),
    worldMetaPath: findBySuffix(asset.files, '/current.json'),
    wavPaths,
  };
};
