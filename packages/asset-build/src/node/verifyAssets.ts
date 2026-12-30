import { isDeliveryPath } from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import * as fs from 'node:fs';
import { assertBundleFileSize, assertReceiptFileCount } from '../bundle/budget';
import { measureVerifiedPcm, verifyPcm } from '../bundle/audio';
import type { MetadataByKind, CatalogAsset, FileRecord } from '../bundle/contract';
import { checkWorldFiles } from '../bundle/regional/files';
import { readGameAssetManifest } from '../packs/game/read';
import { digest, isSha256Hex } from '../shared/digest';
import { contained, listFiles, noLinks } from './paths';
import {
  fail,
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
      !isSha256Hex(file.sha256) ||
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
    const pcm = fs.readFileSync(contained(directory, file.path));
    if (digest(pcm) !== file.sha256) fail('Artifact mismatch: ' + file.path);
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

/** The files under `prefix` are one world: its pointer and what the index of its generation names. */
const verifyWorldFiles = (
  directory: string,
  prefix: string,
  files: readonly FileRecord[],
  cache: Map<string, Buffer>,
): void => {
  try {
    checkWorldFiles(
      files.map((file) => file.path.slice(prefix.length)),
      (path) => readCachedBytes(contained(directory, prefix + path), cache),
    );
  } catch (error) {
    fail(`${prefix} ${error instanceof Error ? error.message : 'Invalid world'}`);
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
    (path) => readCachedBytes(contained(directory, root + path), cache),
  );
  const references = [
    ...manifest.assets.flatMap((a) => a.files),
    ...(manifest.motions ?? []).map((m) => m.file),
    ...(manifest.impacts ? [manifest.impacts] : []),
    ...(manifest.uiTokens ? [manifest.uiTokens] : []),
    ...(manifest.sharedTextures ?? []),
    ...(manifest.spriteAtlas ? [manifest.spriteAtlas.image, manifest.spriteAtlas.manifest] : []),
  ]
    .map((f) => ({ ...f, path: root + f.path }))
    .sort((a, b) => compareText(a.path, b.path));
  // The manifest names the pointer of a world; the index of its generation names the rest.
  const indexed = new Set<string>();
  for (const asset of manifest.assets) {
    if (asset.kind !== 'world') continue;
    const under = root + asset.meta.slice(0, asset.meta.lastIndexOf('/') + 1);
    const files = assetFiles.filter((f) => f.path.startsWith(under));
    verifyWorldFiles(directory, under, files, cache);
    for (const { path } of files) if (path !== root + asset.meta) indexed.add(path);
  }
  const actual = assetFiles
    .filter((f) => f.path.startsWith(root) && f.path !== root + manifestFile)
    .filter((f) => !indexed.has(f.path))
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

/** Validate one catalog asset entry, its file lineage, and domain-specific coverage. */
export const verifyCatalogAsset = (
  directory: string,
  rawAsset: unknown,
  fileByPath: ReadonlyMap<string, FileRecord>,
  ids: Set<string>,
  referenced: string[],
  cache: Map<string, Buffer>,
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
  if (details.kind === 'sound') verifySoundCoverage(directory, details.metadata, assetFiles);
  if (details.kind === 'world')
    verifyWorldFiles(directory, `assets/${asset.id}/`, assetFiles, cache);
  if (details.kind === 'pack')
    verifyPackCoverage(directory, asset.id as string, details.metadata, assetFiles, cache);
  return {
    id: asset.id as string,
    ...details,
    directory: asset.directory as string,
    files: assetFiles,
  };
};
