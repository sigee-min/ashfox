import { compareText, decodeUtf8, encodeUtf8 } from '@ashfox/internal-contracts';
import {
  WORLD_DELIVERY_FILE,
  WORLD_DELIVERY_FORMAT,
  WORLD_DELIVERY_VERSION,
  WORLD_HOSTED_MAX_FILE_BYTES,
  isSafeWorldDeliveryPath,
  isWorldDeliveryLayout,
  isWorldDeliveryPartPath,
  mediaTypeForDeliveryPath,
  resolveWorldDeliveryLimits,
  validateWorldDelivery,
  worldDeliveryPartPath,
  type WorldDeliveryFileRecord,
  type WorldDeliveryLayout,
  type WorldDeliveryLimits,
  type WorldDeliveryManifest,
  type WorldDeliveryPartRecord,
} from '../../../../library/sdk/spec/worldDelivery';
import { digest, json } from '../../shared/digest';
import { assertReceiptFileCount } from '../budget';
import {
  BuildFailure,
  type Artifact,
  type CatalogAsset,
  type CompiledBundle,
  type FileRecord,
  type Receipt,
} from '../contract';
import {
  BUNDLE_CATALOG,
  BUNDLE_RECEIPT,
  bundleHashOf,
  worldDeliveryGenerationOf,
} from '../receipt';

export interface WorldDeliveryBuildOptions extends WorldDeliveryLimits {
  readonly layout?: WorldDeliveryLayout;
}

interface WorldDeliverySourceFile extends Artifact {
  readonly sha256?: string;
}

interface WorldDeliveryEmittedFile extends Artifact {
  readonly sha256: string;
}

interface WorldDeliveryBundleOutput {
  readonly manifest: WorldDeliveryManifest;
  readonly files: readonly WorldDeliveryEmittedFile[];
}

const normalizeSourceFiles = (
  files: readonly WorldDeliverySourceFile[],
  owner: string,
): WorldDeliverySourceFile[] => {
  const seen = new Set<string>();
  const normalized = files.map((file) => {
    if (
      !isSafeWorldDeliveryPath(file.path) ||
      file.path.toLowerCase() === WORLD_DELIVERY_FILE ||
      isWorldDeliveryPartPath(file.path)
    ) {
      throw new BuildFailure('export.path', `${owner}: unsafe world delivery path ${file.path}`, 3);
    }
    const lower = file.path.toLowerCase();
    if (seen.has(lower)) {
      throw new BuildFailure('export.collision', `${owner}: duplicate world path ${file.path}`, 3);
    }
    seen.add(lower);
    return file;
  });
  return normalized.sort((a, b) => compareText(a.path, b.path));
};

const assertHostedFileSize = (size: number, owner: string): void => {
  if (size > WORLD_HOSTED_MAX_FILE_BYTES) {
    throw new BuildFailure(
      'output.budget',
      `${owner}: hosted file has ${size} bytes, maximum ${WORLD_HOSTED_MAX_FILE_BYTES}`,
      3,
    );
  }
};

const splitFileIntoParts = (
  file: WorldDeliverySourceFile,
  maxPartBytes: number,
  maxParts: number,
  emitted: WorldDeliveryEmittedFile[],
): readonly WorldDeliveryPartRecord[] => {
  const partCount = Math.ceil(file.bytes.byteLength / maxPartBytes);
  if (partCount > maxParts) {
    throw new BuildFailure(
      'output.budget',
      `${file.path}: requires ${partCount} parts, maximum ${maxParts}`,
      3,
    );
  }
  const parts: WorldDeliveryPartRecord[] = [];
  for (
    let offset = 0, index = 0;
    offset < file.bytes.byteLength;
    offset += maxPartBytes, index += 1
  ) {
    const end = Math.min(offset + maxPartBytes, file.bytes.byteLength);
    const slice = file.bytes.subarray(offset, end);
    const partPath = worldDeliveryPartPath(file.path, index);
    assertHostedFileSize(slice.byteLength, partPath);
    const partSha = digest(slice);
    emitted.push({ path: partPath, bytes: slice, sha256: partSha });
    parts.push({ index, path: partPath, offset, size: slice.byteLength, sha256: partSha });
  }
  return parts;
};

/**
 * Emits a deterministic, generation-bound world `delivery.json` inventory using a
 * single physical representation:
 * - `'portable'` (default): keeps every logical file at its original URI and emits no parts.
 * - `'hosted'`: emits only ordered `.part-NNN.bin` slices (`<= maxPartBytes`) for files larger
 *   than `maxPartBytes`, originals only for smaller files, and enforces the 25 MiB Pages cap on
 *   every physical file including `delivery.json`.
 */
export const buildWorldDeliveryArtifacts = (
  id: string,
  files: readonly WorldDeliverySourceFile[],
  options?: WorldDeliveryBuildOptions,
): WorldDeliveryBundleOutput => {
  const layout = options?.layout ?? 'portable';
  if (!isWorldDeliveryLayout(layout)) {
    throw new BuildFailure(
      'output.layout',
      `${id}: invalid world delivery layout ${String(layout)}`,
      3,
    );
  }
  const resolved = resolveWorldDeliveryLimits(options);
  const sorted = normalizeSourceFiles(files, id);
  const emitted: WorldDeliveryEmittedFile[] = [];
  const records: WorldDeliveryFileRecord[] = [];
  for (const file of sorted) {
    const size = file.bytes.byteLength;
    if (size > resolved.maxFileBytes) {
      throw new BuildFailure(
        'output.budget',
        `${id}: ${file.path} has ${size} bytes, maximum ${resolved.maxFileBytes}`,
        3,
      );
    }
    const sha256 = file.sha256 ?? digest(file.bytes);
    const mediaType = mediaTypeForDeliveryPath(file.path);
    if (layout === 'portable' || size <= resolved.maxPartBytes) {
      if (layout === 'hosted') assertHostedFileSize(size, `${id}: ${file.path}`);
      emitted.push({ path: file.path, bytes: file.bytes, sha256 });
      records.push({ path: file.path, mediaType, size, sha256 });
    } else {
      const parts = splitFileIntoParts(file, resolved.maxPartBytes, resolved.maxParts, emitted);
      records.push({ path: file.path, mediaType, size, sha256, parts });
    }
    if (emitted.length + 1 > resolved.maxFiles) {
      throw new BuildFailure(
        'output.budget',
        `${id}: world delivery exceeds maximum ${resolved.maxFiles} files`,
        3,
      );
    }
  }
  const generation = worldDeliveryGenerationOf(id, layout, records);
  const manifest = validateWorldDelivery(
    {
      format: WORLD_DELIVERY_FORMAT,
      version: WORLD_DELIVERY_VERSION,
      layout,
      id,
      generation,
      files: records,
    },
    { ...resolved, expectedId: id, expectedLayout: layout, expectedGeneration: generation },
  );
  const manifestBytes = encodeUtf8(json(manifest));
  if (manifestBytes.byteLength > resolved.maxFileBytes) {
    throw new BuildFailure(
      'output.budget',
      `${id}: ${WORLD_DELIVERY_FILE} has ${manifestBytes.byteLength} bytes, maximum ${resolved.maxFileBytes}`,
      3,
    );
  }
  if (layout === 'hosted')
    assertHostedFileSize(manifestBytes.byteLength, `${id}: ${WORLD_DELIVERY_FILE}`);
  emitted.push({ path: WORLD_DELIVERY_FILE, bytes: manifestBytes, sha256: digest(manifestBytes) });
  return { manifest, files: emitted };
};

const assertPackNoEmbeddedWorld = (
  asset: CatalogAsset<'pack'>,
  byPath: ReadonlyMap<string, Artifact>,
): void => {
  if (asset.metadata.resourceRoot !== 'game-assets') return;
  const manifestPath = `assets/${asset.id}/game-assets/${asset.metadata.manifest}`;
  const manifestArtifact = byPath.get(manifestPath);
  if (!manifestArtifact) {
    throw new BuildFailure('output.integrity', `Missing game manifest: ${manifestPath}`, 3);
  }
  const parsed = JSON.parse(decodeUtf8(manifestArtifact.bytes)) as {
    assets?: readonly { kind?: unknown }[];
  };
  if (parsed.assets?.some((entry) => entry.kind === 'world')) {
    throw new BuildFailure(
      'output.layout',
      `Pack "${asset.id}" embeds a world asset and cannot be mixed with hosted delivery projection`,
      3,
    );
  }
};

const projectWorldAssetToHosted = (
  asset: CatalogAsset<'world'>,
  byPath: ReadonlyMap<string, Artifact>,
  recordByPath: ReadonlyMap<string, FileRecord>,
  limits: WorldDeliveryLimits | undefined,
  artifacts: Artifact[],
  hashesByPath: Map<string, string>,
): CatalogAsset<'world'> => {
  const prefix = `assets/${asset.id}/`;
  const manifestArtifact = byPath.get(`${prefix}${WORLD_DELIVERY_FILE}`);
  if (!manifestArtifact) {
    throw new BuildFailure('output.integrity', `${asset.id}: missing ${WORLD_DELIVERY_FILE}`, 3);
  }
  validateWorldDelivery(JSON.parse(decodeUtf8(manifestArtifact.bytes)), {
    expectedId: asset.id,
    expectedLayout: 'portable',
  });
  const sourceFiles: WorldDeliverySourceFile[] = asset.files
    .filter((rec) => rec.path !== `${prefix}${WORLD_DELIVERY_FILE}`)
    .map((rec) => {
      const artifact = byPath.get(rec.path);
      if (!artifact) {
        throw new BuildFailure('output.integrity', `${asset.id}: missing ${rec.path}`, 3);
      }
      return {
        path: rec.path.slice(prefix.length),
        bytes: artifact.bytes,
        sha256: recordByPath.get(rec.path)?.sha256 ?? rec.sha256,
      };
    });
  const projected = buildWorldDeliveryArtifacts(asset.id, sourceFiles, {
    ...limits,
    layout: 'hosted',
  });
  const records: FileRecord[] = projected.files
    .map((file) => {
      const path = `${prefix}${file.path}`;
      artifacts.push({ path, bytes: file.bytes });
      hashesByPath.set(path, file.sha256);
      return { path, sha256: file.sha256, byteLength: file.bytes.byteLength };
    })
    .sort((a, b) => compareText(a.path, b.path));
  return { ...asset, files: records };
};

/**
 * Projects a compiled portable bundle into an explicit hosted bundle through the same
 * `buildWorldDeliveryArtifacts` emitter, updating `catalog.json`, `receipt.json`, and
 * `bundleHash` while enforcing the 25 MiB Pages limit on every physical file.
 */
export const projectHostedBundle = (
  bundle: CompiledBundle,
  limits?: WorldDeliveryLimits,
): CompiledBundle => {
  const byPath = new Map(bundle.artifacts.map((file) => [file.path, file]));
  const recordByPath = new Map(bundle.receipt.files.map((rec) => [rec.path, rec]));
  const nextArtifacts: Artifact[] = [];
  const hashesByPath = new Map<string, string>();
  const nextAssets: CatalogAsset[] = bundle.catalog.assets.map((asset) => {
    if (asset.kind === 'world') {
      return projectWorldAssetToHosted(
        asset,
        byPath,
        recordByPath,
        limits,
        nextArtifacts,
        hashesByPath,
      );
    }
    if (asset.kind === 'pack') assertPackNoEmbeddedWorld(asset, byPath);
    for (const file of asset.files) {
      const artifact = byPath.get(file.path);
      if (!artifact) {
        throw new BuildFailure('output.integrity', `${asset.id}: missing ${file.path}`, 3);
      }
      assertHostedFileSize(artifact.bytes.byteLength, file.path);
      nextArtifacts.push({ path: file.path, bytes: artifact.bytes });
      hashesByPath.set(file.path, file.sha256);
    }
    return asset;
  });
  const catalog = { ...BUNDLE_CATALOG, assets: nextAssets };
  const catalogBytes = encodeUtf8(json(catalog));
  assertHostedFileSize(catalogBytes.byteLength, 'catalog.json');
  nextArtifacts.push({ path: 'catalog.json', bytes: catalogBytes });
  hashesByPath.set('catalog.json', digest(catalogBytes));
  assertReceiptFileCount(nextArtifacts.length, 'Bundle');
  nextArtifacts.sort((a, b) => compareText(a.path, b.path));
  if (new Set(nextArtifacts.map((file) => file.path.toLowerCase())).size !== nextArtifacts.length) {
    throw new BuildFailure('export.collision', 'Duplicate output path');
  }
  const receipt: Receipt = {
    ...BUNDLE_RECEIPT,
    sourceHash: bundle.receipt.sourceHash,
    requestKey: digest(json({ base: bundle.receipt.requestKey, deliveryLayout: 'hosted' })),
    toolchain: bundle.receipt.toolchain,
    catalogHash: hashesByPath.get('catalog.json')!,
    files: nextArtifacts.map((file) => ({
      path: file.path,
      sha256: hashesByPath.get(file.path)!,
      byteLength: file.bytes.byteLength,
    })),
  };
  return {
    ...bundle,
    receipt,
    catalog,
    artifacts: nextArtifacts,
    bundleHash: bundleHashOf(receipt),
  };
};
