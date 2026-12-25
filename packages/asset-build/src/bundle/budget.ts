import {
  WORLD_DELIVERY_MAX_FILES,
  WORLD_DELIVERY_MAX_FILE_BYTES,
  WORLD_HOSTED_MAX_FILE_BYTES,
} from '../../../library/sdk/spec/worldDelivery';
import { BuildFailure, type Artifact, type CompiledBundle } from './contract';

export const assertBundleFileCount = (count: number, owner: string): void => {
  if (count > WORLD_DELIVERY_MAX_FILES)
    throw new BuildFailure(
      'output.budget',
      `${owner}: bundle has ${count} files, maximum ${WORLD_DELIVERY_MAX_FILES}`,
      3,
    );
};

export const assertBundleFileSize = (size: number, owner: string): void => {
  if (size > WORLD_DELIVERY_MAX_FILE_BYTES)
    throw new BuildFailure(
      'output.budget',
      `${owner}: file has ${size} bytes, maximum ${WORLD_DELIVERY_MAX_FILE_BYTES}`,
      3,
    );
};

/** The receipt describes every published file except itself. */
export const assertReceiptFileCount = (recordCount: number, owner: string): void =>
  assertBundleFileCount(recordCount + 1, owner);

const assertArtifactSizes = (files: readonly Artifact[], owner: string): void => {
  for (const file of files) assertBundleFileSize(file.bytes.byteLength, `${owner}: ${file.path}`);
};

/** Asset artifacts precede the mandatory catalog and receipt. */
export const assertAssetFileCount = (assetFileCount: number, owner: string): void =>
  assertReceiptFileCount(assetFileCount + 1, owner);

/** Reserve the archive, catalog and receipt before assembling a pack. */
export const assertAssetArtifactBudget = (
  files: readonly Artifact[],
  precedingAssetFiles: number,
  archiveFiles: number,
  owner: string,
): void => {
  assertAssetFileCount(precedingAssetFiles + files.length + archiveFiles, owner);
  assertArtifactSizes(files, owner);
};

/** Publication artifacts already include the catalog, but not the receipt. */
export const assertPublicationBudget = (files: readonly Artifact[], owner: string): void => {
  assertReceiptFileCount(files.length, owner);
  assertArtifactSizes(files, owner);
};

/**
 * The public host takes no file over its limit. A world is published in small parts of its own,
 * so the rule is for every other asset's files and for `catalog.json`.
 */
export const assertHostedBudget = ({ catalog, artifacts }: CompiledBundle): void => {
  const checked = new Set(['catalog.json']);
  for (const asset of catalog.assets) {
    if (asset.kind === 'world') continue;
    for (const file of asset.files) checked.add(file.path);
  }
  for (const { path, bytes } of artifacts) {
    if (checked.has(path) && bytes.byteLength > WORLD_HOSTED_MAX_FILE_BYTES) {
      throw new BuildFailure(
        'output.budget',
        `${path}: hosted file has ${bytes.byteLength} bytes, maximum ${WORLD_HOSTED_MAX_FILE_BYTES}`,
        3,
      );
    }
  }
};
