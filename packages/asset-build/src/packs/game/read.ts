import { decodeStrictUtf8, digest, isSha256Hex } from '../../shared/digest';
import { BuildFailure } from '../../bundle/contract';
import type { GameAssetManifest } from './contract';
import { isClosedContractRecord } from '@ashfox/internal-contracts';
import {
  isDeliveryPath,
  readImpactMatrix,
  readGameAssetsManifest,
  readSpriteAtlas,
  readPngBytesDimensions,
  validatePngBytes,
  type GameAssetWire,
} from '@ashfox/engine-core/exports/nonWorld';

type GameFileWire = GameAssetWire['files'][number];
type Reference = (path: unknown, extension: string) => void;

const ASSET_ID = /^[a-z][a-z0-9_.:/-]{0,127}$/;

const fail = (message: string): never => {
  throw new BuildFailure('output.integrity', 'Game manifest: ' + message, 3);
};

const validateFileEntry = (f: GameFileWire, allPaths: Set<string>, label: string): void => {
  const lower = f.path.toLowerCase();
  if (!isDeliveryPath(f.path) || allPaths.has(lower) || !isSha256Hex(f.sha256)) {
    return fail(label);
  }
  allPaths.add(lower);
};

/** Manifest lists bounded on their own, each far inside the bundle's file limit. */
const MAX_FILES_PER_ASSET = 8192;
const MAX_SHARED_TEXTURES = 8192;

/** File records are closed and typed by the wire schema; this adds pack path and digest rules. */
const readAssetFilePaths = (
  files: readonly GameFileWire[],
  allPaths: Set<string>,
): Map<string, number> => {
  if (files.length > MAX_FILES_PER_ASSET) return fail('Invalid files');
  const paths = new Map<string, number>();
  for (const f of files) {
    if (f.path === 'manifest.json') return fail('Invalid file record');
    validateFileEntry(f, allPaths, 'Invalid file record');
    paths.set(f.path, f.byteLength);
  }
  return paths;
};

/** Pack-only file reference and WAV byte-length integrity checks for sound assets. */
const validateSoundPackRefs = (
  a: Readonly<Record<string, unknown>>,
  reference: Reference,
  fileBytes: ReadonlyMap<string, number>,
): void => {
  const packCodec = String(a.codec);
  for (const raw of a.variants as readonly Readonly<Record<string, unknown>>[]) {
    const effectiveCodec = 'codec' in raw ? String(raw.codec) : packCodec;
    if (effectiveCodec === 'wav') {
      const byteLength = typeof raw.file === 'string' ? fileBytes.get(raw.file) : undefined;
      if (byteLength !== 44 + (raw.frames as number) * 2 * (raw.channels as number)) {
        fail('WAV frame count mismatch');
      }
    }
    reference(raw.file, '.' + effectiveCodec);
  }
};

/** Pack-only file reference checks per asset kind; all schema and semantic checks live in spec/gameManifest.ts. */
const validateKindPackRefs = (
  a: Readonly<Record<string, unknown>>,
  kind: GameAssetWire['kind'],
  reference: Reference,
  paths: ReadonlyMap<string, number>,
): void => {
  if (kind === 'model') {
    reference(a.model, '.glb');
    if ('crowd' in a && isClosedContractRecord(a.crowd)) {
      reference(a.crowd.texture, '.bat.bin');
      reference(a.crowd.meta, '.bat.json');
    }
  } else if (kind === 'structure') {
    reference(a.model, '.glb');
    reference(a.meta, '.structure.json');
  } else if (kind === 'sprite') {
    if (a.image !== undefined) reference(a.image, '.png');
  } else if (kind === 'vfx') {
    reference(a.model, '.glb');
    reference(a.vfxSpec, '.vfx.json');
  } else if (kind === 'world') {
    reference(a.meta, '/current.json');
  } else {
    validateSoundPackRefs(a, reference, paths);
  }
};

/** Wire and nested semantics are enforced by `readGameAssetsManifest`; this adds pack-build integrity checks. */
const validateManifestAsset = (asset: GameAssetWire, allPaths: Set<string>): void => {
  if (!ASSET_ID.test(asset.id) || !isClosedContractRecord(asset)) return fail('Invalid asset ID');
  const paths = readAssetFilePaths(asset.files, allPaths);
  const referenced: string[] = [];
  const reference: Reference = (filePath, extension) => {
    if (typeof filePath !== 'string' || !paths.has(filePath) || !filePath.endsWith(extension))
      return fail('Missing typed file reference');
    referenced.push(filePath);
  };
  validateKindPackRefs(asset, asset.kind, reference, paths);
  if (referenced.length !== paths.size || new Set(referenced).size !== paths.size)
    fail('Incomplete file references');
};

const isSharedTexPath = (p: string) =>
  (p.startsWith('textures/') || p.startsWith('shared/')) && p.endsWith('.png');

const validateSharedTextures = (files: readonly GameFileWire[], allPaths: Set<string>): void => {
  if (files.length > MAX_SHARED_TEXTURES) return fail('Invalid sharedTextures');
  for (const file of files) {
    if (!isSharedTexPath(file.path)) fail('Invalid shared texture record');
    validateFileEntry(file, allPaths, 'Invalid shared texture record');
  }
};

const checkedPackBytes = (file: GameFileWire, read: (path: string) => Uint8Array) => {
  const bytes = read(file.path);
  if (bytes.length !== file.byteLength || digest(bytes) !== file.sha256)
    fail('Game file integrity mismatch: ' + file.path);
  return bytes;
};

/**
 * Validate the generated runtime contract before consuming file references:
 * the canonical wire and nested semantic schema (`spec/gameManifest.ts`) first,
 * then pack-build-only path, digest, and file-coverage checks.
 */
export const readGameAssetManifest = (
  value: unknown,
  read?: (path: string) => Uint8Array,
): GameAssetManifest => {
  const wire = readGameAssetsManifest(value, fail);
  const allPaths = new Set<string>();
  for (const asset of wire.assets) validateManifestAsset(asset, allPaths);
  if (wire.sharedTextures) validateSharedTextures(wire.sharedTextures, allPaths);
  checkSidecars(wire, allPaths, read);
  if (wire.uiTokens) {
    validateFileEntry(wire.uiTokens, allPaths, 'Invalid UI file');
    if (read) checkedPackBytes(wire.uiTokens, read);
  }
  if (wire.spriteAtlas) {
    const { image, manifest } = wire.spriteAtlas;
    validateFileEntry(image, allPaths, 'Invalid spriteAtlas image record');
    validateFileEntry(manifest, allPaths, 'Invalid spriteAtlas manifest record');
    if (read) {
      try {
        const bytes = checkedPackBytes(manifest, read);
        const doc = readSpriteAtlas(JSON.parse(decodeStrictUtf8(bytes)), wire);
        const png = checkedPackBytes(image, read);
        const size = readPngBytesDimensions(png);
        if (size?.width !== doc.width || size.height !== doc.height || !validatePngBytes(png))
          throw new Error('Sprite atlas PNG mismatch');
      } catch (error) {
        if (error instanceof BuildFailure) throw error;
        return fail(error instanceof Error ? error.message : 'Invalid sprite atlas');
      }
    }
  }
  return wire as GameAssetManifest;
};

function checkSidecars(
  wire: ReturnType<typeof readGameAssetsManifest>,
  allPaths: Set<string>,
  read?: (path: string) => Uint8Array,
) {
  for (const { file } of wire.motions ?? []) {
    validateFileEntry(file, allPaths, 'Invalid motion file');
    if (read) checkedPackBytes(file, read);
  }
  if (wire.impacts) {
    validateFileEntry(wire.impacts, allPaths, 'Invalid impact file');
    if (read) {
      try {
        readImpactMatrix(
          JSON.parse(decodeStrictUtf8(checkedPackBytes(wire.impacts, read))),
          wire.assets,
        );
      } catch (error) {
        return fail((error as Error).message);
      }
    }
  }
}
