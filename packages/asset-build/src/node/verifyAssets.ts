import { isDeliveryPath } from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import {
  WORLD_DELIVERY_FILE,
  WORLD_DELIVERY_MAX_FILE_BYTES,
  WORLD_HOSTED_MAX_FILE_BYTES,
  WORLD_TERRAIN_ARRAYS_FILE,
  validateKtx2Header,
  validateTerrainArraysDescriptor,
  validateWorldDelivery,
  worldDeliveryPhysicalPaths,
  type WorldDeliveryFileRecord,
  type WorldDeliveryLayout,
} from '../../../library/sdk/spec/worldDelivery';
import { assertBundleFileSize, assertReceiptFileCount } from '../bundle/budget';
import { measureVerifiedPcm, verifyPcm } from '../bundle/audio';
import type { MetadataByKind, CatalogAsset, FileRecord } from '../bundle/contract';
import { terrainArraysGenerationOf, worldDeliveryGenerationOf } from '../bundle/receipt';
import { readGameAssetManifest } from '../packs/game/read';
import { digest } from '../shared/digest';
import { contained, listFiles, noLinks } from './paths';
import {
  fail,
  isHash,
  isSortedText,
  readCachedBytes,
  readJson,
  record,
  sameFileRecords,
  sameTextList,
} from './verifyIo';
import { verifyAssetMetadata } from './verifyMeta';

const verifyOggStream = (bytes: Uint8Array): void => {
  if (
    bytes.length < 4 ||
    bytes[0] !== 0x4f ||
    bytes[1] !== 0x67 ||
    bytes[2] !== 0x67 ||
    bytes[3] !== 0x53
  )
    fail('OGG variant missing OggS capture pattern');
};

/** Verify receipt file records, byte lengths, SHA-256 digests, and directory completeness. */
export const verifyReceiptFiles = (
  directory: string,
  rawFiles: unknown[],
  cache: Map<string, Buffer>,
): { names: string[]; fileRecords: FileRecord[] } => {
  assertReceiptFileCount(rawFiles.length, directory);
  const names: string[] = [],
    fileRecords: FileRecord[] = [],
    seenLower = new Set<string>();
  for (const raw of rawFiles) {
    const file = record(raw, ['path', 'sha256', 'byteLength']);
    if (
      !isDeliveryPath(file.path) ||
      !isHash(file.sha256) ||
      !Number.isSafeInteger(file.byteLength) ||
      (file.byteLength as number) < 0
    )
      fail('Invalid file record');
    const relative = file.path as string;
    assertBundleFileSize(file.byteLength as number, relative);
    if (relative === 'receipt.json') fail('Self-referential receipt');
    const target = contained(directory, relative);
    noLinks(target);
    if (
      fs.statSync(target).size !== file.byteLength ||
      digest(readCachedBytes(target, cache)) !== file.sha256
    )
      fail('Artifact mismatch: ' + relative);
    names.push(relative);
    seenLower.add(relative.toLowerCase());
    fileRecords.push({
      path: relative,
      sha256: file.sha256 as string,
      byteLength: file.byteLength as number,
    });
  }
  if (seenLower.size !== names.length || !isSortedText(names)) fail('Duplicate or unordered files');
  if (!sameTextList(listFiles(directory), [...names, 'receipt.json'].sort(compareText)))
    fail('Missing or additional files');
  return { names, fileRecords };
};

const verifySoundCoverage = (
  directory: string,
  details: MetadataByKind['sound'],
  assetFiles: readonly FileRecord[],
  cache: Map<string, Buffer>,
): void => {
  const wavFiles = assetFiles.filter((f) => !f.path.endsWith('.hooks.json'));
  const variants = new Set(details.variants.map((v) => v.id));
  if (
    variants.size !== details.variants.length ||
    !variants.size ||
    variants.size > 8 ||
    wavFiles.length !== variants.size
  )
    fail('Invalid sound file coverage');
  const wavByVariant = new Map<string, FileRecord>();
  for (const file of wavFiles) {
    const slash = file.path.lastIndexOf('/');
    if (slash >= 0 && file.path.endsWith('.wav'))
      wavByVariant.set(file.path.slice(slash + 1, -4), file);
  }
  for (const variant of details.variants) {
    const file = wavByVariant.get(variant.id);
    if (!file) return fail('Missing sound WAV');
    const pcm = readCachedBytes(contained(directory, file.path), cache);
    const stats = measureVerifiedPcm(pcm, variant.frames, variant.channels);
    for (const key of ['peak', 'rms', 'dc', 'seamDelta', 'maxAdjacentDelta'] as const) {
      if (stats[key] !== variant[key]) fail('Audio statistics do not match PCM');
    }
  }
};

const verifyGameSoundAssets = (
  directory: string,
  root: string,
  assets: ReturnType<typeof readGameAssetManifest>['assets'],
  cache: Map<string, Buffer>,
): void => {
  for (const sound of assets) {
    if (sound.kind !== 'sound') continue;
    for (const variant of sound.variants) {
      const bytes = readCachedBytes(contained(directory, root + variant.file), cache);
      if ((variant.codec ?? sound.codec) === 'ogg') verifyOggStream(bytes);
      else verifyPcm(bytes, variant.frames, variant.channels === 2 ? 2 : 1);
    }
  }
};

const verifyGameManifestAssets = (
  directory: string,
  root: string,
  manifestFile: string,
  assetFiles: readonly FileRecord[],
  cache: Map<string, Buffer>,
): void => {
  const manifest = readGameAssetManifest(
    readJson(contained(directory, root + manifestFile), cache),
  );
  const references = [
    ...manifest.assets.flatMap((a) => a.files),
    ...(manifest.sharedTextures ?? []),
    ...(manifest.spriteAtlas ? [manifest.spriteAtlas.image, manifest.spriteAtlas.manifest] : []),
  ]
    .map((f) => ({ ...f, path: root + f.path }))
    .sort((a, b) => compareText(a.path, b.path));
  const actual = assetFiles
    .filter((f) => f.path.startsWith(root) && f.path !== root + manifestFile)
    .sort((a, b) => compareText(a.path, b.path));
  if (!sameFileRecords(references, actual)) fail('Game manifest lineage mismatch');
  verifyGameSoundAssets(directory, root, manifest.assets, cache);
};

const verifyPackCoverage = (
  directory: string,
  assetId: string,
  details: MetadataByKind['pack'],
  assetFiles: readonly FileRecord[],
  cache: Map<string, Buffer>,
): void => {
  const prefix = `assets/${assetId}/`;
  const root = prefix + details.resourceRoot + '/';
  const entry = details.resourceRoot === 'resource-pack' ? 'pack.mcmeta' : details.manifest;
  if (
    !assetFiles.some((f) => f.path === root + entry) ||
    (details.archive !== null && !assetFiles.some((f) => f.path === prefix + details.archive)) ||
    assetFiles.some((f) => !f.path.startsWith(root) && f.path !== prefix + details.archive)
  )
    fail('Invalid pack file coverage');
  if (details.resourceRoot === 'game-assets')
    verifyGameManifestAssets(directory, root, details.manifest, assetFiles, cache);
};

const verifyWorldMultipart = (
  directory: string,
  prefix: string,
  entry: WorldDeliveryFileRecord,
  byRelPath: ReadonlyMap<string, FileRecord>,
): void => {
  const hash = crypto.createHash('sha256');
  let totalBytes = 0;
  for (const part of entry.parts!) {
    const rec = byRelPath.get(part.path);
    if (!rec || rec.byteLength !== part.size || rec.sha256 !== part.sha256) {
      fail(`World delivery part mismatch: ${entry.path}[${part.index}]`);
    }
    const bytes = fs.readFileSync(contained(directory, prefix + part.path));
    totalBytes += bytes.byteLength;
    hash.update(bytes);
  }
  if (totalBytes !== entry.size || hash.digest('hex') !== entry.sha256) {
    fail(`World delivery reassembly mismatch: ${entry.path}`);
  }
};

const verifyWorldDeliveryCoverage = (
  directory: string,
  assetId: string,
  assetFiles: readonly FileRecord[],
  cache: Map<string, Buffer>,
  expectedLayout: WorldDeliveryLayout = 'portable',
): void => {
  const prefix = `assets/${assetId}/`;
  const byRelPath = new Map(assetFiles.map((file) => [file.path.slice(prefix.length), file]));
  const manifestRec = byRelPath.get(WORLD_DELIVERY_FILE);
  if (!manifestRec) fail('Missing world delivery manifest');
  const raw = readJson(contained(directory, prefix + WORLD_DELIVERY_FILE), cache);
  let manifest;
  try {
    manifest = validateWorldDelivery(raw, { expectedId: assetId, expectedLayout });
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Invalid world delivery manifest');
  }
  if (manifest.layout === 'hosted' && manifestRec!.byteLength > WORLD_HOSTED_MAX_FILE_BYTES) {
    fail(`Hosted world delivery manifest exceeds Pages cap: ${manifestRec!.byteLength}`);
  }
  if (
    worldDeliveryGenerationOf(manifest.id, manifest.layout, manifest.files) !== manifest.generation
  ) {
    fail('World delivery generation mismatch');
  }
  const expected = [...worldDeliveryPhysicalPaths(manifest), WORLD_DELIVERY_FILE].sort(compareText);
  const actual = [...byRelPath.keys()].sort(compareText);
  if (!sameTextList(expected, actual)) fail('World delivery coverage mismatch');
  for (const entry of manifest.files) {
    if (entry.parts) {
      verifyWorldMultipart(directory, prefix, entry, byRelPath);
      continue;
    }
    const rec = byRelPath.get(entry.path);
    if (!rec || rec.byteLength !== entry.size || rec.sha256 !== entry.sha256) {
      fail(`World delivery file mismatch: ${entry.path}`);
    }
  }
  const terrainRec = byRelPath.get(WORLD_TERRAIN_ARRAYS_FILE);
  if (terrainRec) {
    verifyTerrainArraysDescriptor(directory, prefix, byRelPath, cache);
  }
};

const verifyTerrainArraysDescriptor = (
  directory: string,
  prefix: string,
  byRelPath: ReadonlyMap<string, FileRecord>,
  cache: Map<string, Buffer>,
): void => {
  const raw = readJson(contained(directory, prefix + WORLD_TERRAIN_ARRAYS_FILE), cache);
  let desc;
  try {
    desc = validateTerrainArraysDescriptor(raw);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Invalid terrain arrays descriptor');
  }
  const expectedGen = terrainArraysGenerationOf({
    format: desc.format,
    version: desc.version,
    encoder: desc.encoder,
    profile: desc.profile,
    sourceCols: desc.sourceCols,
    sourceRows: desc.sourceRows,
    tilePx: desc.tilePx,
    layerCount: desc.layerCount,
    mipLevels: desc.mipLevels,
    layerMap: desc.layerMap,
    slots: desc.slots,
  });
  if (desc.generation !== expectedGen) fail('Terrain arrays generation mismatch');
  for (const slot of desc.slots) {
    const rec = byRelPath.get(slot.path);
    if (!rec || rec.byteLength !== slot.size || rec.sha256 !== slot.sha256) {
      return fail(`Terrain array slot mismatch: ${slot.path}`);
    }
    const srcRec = byRelPath.get(slot.sourcePath);
    if (!srcRec || srcRec.sha256 !== slot.sourceSha256) {
      return fail(`Terrain array source mismatch: ${slot.sourcePath}`);
    }
    if (rec.byteLength > WORLD_DELIVERY_MAX_FILE_BYTES) {
      return fail(`Terrain array exceeds ${WORLD_DELIVERY_MAX_FILE_BYTES} byte cap: ${slot.path}`);
    }
    const bytes = readCachedBytes(contained(directory, prefix + slot.path), cache);
    try {
      validateKtx2Header(bytes, {
        tilePx: desc.tilePx,
        layerCount: desc.layerCount,
        mipLevels: desc.mipLevels,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : `Invalid KTX2: ${slot.path}`);
    }
  }
};

/** Validate one catalog asset entry, its file lineage, and domain-specific coverage. */
export const verifyCatalogAsset = (
  directory: string,
  rawAsset: unknown,
  fileByPath: ReadonlyMap<string, FileRecord>,
  ids: Set<string>,
  referenced: string[],
  cache: Map<string, Buffer>,
  expectedWorldDeliveryLayout: WorldDeliveryLayout = 'portable',
): CatalogAsset => {
  const asset = record(rawAsset, ['id', 'kind', 'directory', 'files', 'metadata']);
  if (
    typeof asset.id !== 'string' ||
    !/^[a-z][a-z0-9_]{0,47}$/u.test(asset.id) ||
    ids.has(asset.id) ||
    !isDeliveryPath(asset.directory) ||
    !Array.isArray(asset.files)
  )
    fail('Invalid asset');
  ids.add(asset.id as string);
  const assetFiles: FileRecord[] = [];
  for (const rawFile of asset.files as unknown[]) {
    const file = record(rawFile, ['path', 'sha256', 'byteLength']);
    const match = typeof file.path === 'string' ? fileByPath.get(file.path) : undefined;
    if (
      !match ||
      !match.path.startsWith(`assets/${asset.id}/`) ||
      file.sha256 !== match.sha256 ||
      file.byteLength !== match.byteLength
    )
      return fail('Catalog lineage mismatch');
    referenced.push(match.path);
    assetFiles.push(match);
  }
  const details = verifyAssetMetadata(asset.kind, asset.metadata);
  if (details.kind === 'sound') verifySoundCoverage(directory, details.metadata, assetFiles, cache);
  if (details.kind === 'world')
    verifyWorldDeliveryCoverage(
      directory,
      asset.id as string,
      assetFiles,
      cache,
      expectedWorldDeliveryLayout,
    );
  if (details.kind === 'pack')
    verifyPackCoverage(directory, asset.id as string, details.metadata, assetFiles, cache);
  return {
    id: asset.id as string,
    ...details,
    directory: asset.directory as string,
    files: assetFiles,
  };
};
