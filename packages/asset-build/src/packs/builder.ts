import { isDeliveryPath } from '@ashfox/engine-core/exports/nonWorld';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact, type CatalogAsset } from '../bundle/contract';
import { json } from '../shared/digest';
import { indexCatalogAssetFiles, type IndexedCatalogAssetFiles } from './sourceIndex';

export interface PackBuilder {
  readonly add: (filePath: string, content: Uint8Array) => string;
  readonly addJson: (filePath: string, value: unknown) => string;
  readonly asset: (id: string) => CatalogAsset;
  readonly sourceFiles: (id: string) => IndexedCatalogAssetFiles;
  readonly bytes: (filePath: string) => Uint8Array;
  readonly maybeBytes: (filePath: string) => Uint8Array | undefined;
  readonly png: (id: string) => Uint8Array;
  readonly wav: (id: string, variantId: string) => string | undefined;
  readonly files: readonly Artifact[];
}

/** Shared catalog/artifact index and collision-checked output accumulator for all pack compilers. */
export const createPackBuilder = (
  packName: string,
  assets: readonly CatalogAsset[],
  artifacts: readonly Artifact[],
): PackBuilder => {
  const fileMap = new Map<string, Artifact>();
  const assetMap = new Map(assets.map((item) => [item.id, item]));
  const artifactMap = new Map(artifacts.map((item) => [item.path, item]));
  const sourceIndex = new Map(assets.map((item) => [item.id, indexCatalogAssetFiles(item)]));
  const add = (filePath: string, content: Uint8Array): string => {
    const key = filePath.toLowerCase();
    if (!isDeliveryPath(filePath) || fileMap.has(key)) {
      throw new BuildFailure('pack.collision', `${packName}: ${filePath}`);
    }
    fileMap.set(key, { path: filePath, bytes: content });
    return filePath;
  };
  const asset = (id: string): CatalogAsset => {
    const found = assetMap.get(id);
    if (!found) throw new BuildFailure('pack.source', `${packName}: missing export ${id}`);
    return found;
  };
  const sourceFiles = (id: string): IndexedCatalogAssetFiles => {
    const found = sourceIndex.get(id);
    if (!found) throw new BuildFailure('pack.source', `${packName}: missing export ${id}`);
    return found;
  };
  const bytes = (filePath: string): Uint8Array => {
    const found = artifactMap.get(filePath);
    if (!found) throw new BuildFailure('pack.source', filePath);
    return found.bytes;
  };
  const png = (id: string): Uint8Array => {
    const source = asset(id);
    const pngPath = sourceFiles(id).pngPath;
    if (source.kind !== 'sprite' || !pngPath) {
      throw new BuildFailure('pack.source', `${id}: expected sprite`);
    }
    return bytes(pngPath);
  };
  return {
    add,
    addJson: (filePath, value) => add(filePath, encodeUtf8(json(value))),
    asset,
    sourceFiles,
    bytes,
    maybeBytes: (filePath) => artifactMap.get(filePath)?.bytes,
    png,
    wav: (id, variantId) => sourceIndex.get(id)?.wavPaths.get(variantId),
    get files() {
      return [...fileMap.values()];
    },
  };
};
