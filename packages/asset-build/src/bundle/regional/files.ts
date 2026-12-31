import { decodeUtf8 } from '@ashfox/internal-contracts';
import { readGameAssetsManifest } from '../../../../library/sdk/spec/gameManifest';
import type { ModelBlock } from '../../../../library/sdk/spec/gameNested';
import {
  regionalIndexFile,
  regionalPartPaths,
  joinRegionalFile,
  readRegionalIndex,
  regionalGenerationFiles,
} from '../../../../library/sdk/spec/regionalIndex';
import type {
  RegionalPointer,
  RegionalRange,
  RegionalTileRecord,
  RegionalHeader,
  RegionalFileRef,
  RegionalVoxelDirectory,
} from '../../../../library/sdk/spec/regionalIndex';
import { assertBundleFileCount } from '../budget';
import { decodeStrictUtf8, digest } from '../../shared/digest';

export const refuse = (message: string): never => {
  throw new Error(`Regional output refused: ${message}`);
};

export function blockMasks(header: RegionalHeader, read: (file: RegionalFileRef) => Uint8Array) {
  const masks = new Map<string, number>();
  const manifests = header.archetypes
    .flatMap((a) => a.files)
    .filter((f) => f.role === 'game-assets/manifest.json');
  const file = manifests[0];
  if (!file) return masks;
  if (manifests.length !== 1 || file.path !== file.role) refuse('ambiguous game manifest');
  const pack = readGameAssetsManifest(JSON.parse(decodeStrictUtf8(read(file))));
  for (const asset of pack.assets) {
    const { block } = asset as { block?: ModelBlock };
    if (block) masks.set(asset.id, block.mask);
  }
  // A variant holds the poses of its block.
  for (const { id, proxy } of header.archetypes)
    if (proxy) masks.set(id, masks.get(proxy.block) ?? refuse('variant of no block ' + id));
  return masks;
}

export function checkBlockNames(
  directory: RegionalVoxelDirectory,
  masks: ReadonlyMap<string, number>,
) {
  for (const { block } of directory.materials)
    if (masks.has(block)) refuse('ambiguous block ' + block);
}

export function checkedRange(
  bytes: Uint8Array,
  { offset, length, sha256 }: RegionalRange,
  label: string,
) {
  const part = bytes.subarray(offset, offset + length);
  if (part.length !== length || 'sha256:' + digest(part) !== sha256) refuse(label);
  return part;
}

export function checkSections(tile: RegionalTileRecord, bytes: Uint8Array) {
  for (const [name, range] of Object.entries(tile.sections))
    checkedRange(bytes, range, tile.pack.path + ' has a broken ' + name + ' section');
}

function checkContainers(tiles: Iterable<RegionalTileRecord>, read: (path: string) => Uint8Array) {
  let last: { path: string; bytes: Uint8Array } | undefined;
  const load = (ref: RegionalFileRef) => {
    if (last?.path === ref.path) return last.bytes;
    const bytes = read(ref.path);
    if (bytes.length !== ref.bytes || 'sha256:' + digest(bytes) !== ref.sha256)
      refuse('invalid regional container ' + ref.path);
    last = { path: ref.path, bytes };
    return bytes;
  };
  for (const tile of tiles) {
    checkSections(tile, load(tile.pack));
    for (const { file, ranges } of tile.voxels?.packs ?? []) {
      const bytes = load(file);
      for (const range of ranges)
        checkedRange(bytes, range, file.path + ' has a broken brick range');
    }
  }
}

/**
 * A world directory holds `current.json` and exactly the files the index of its generation names,
 * in parts where they lie so.
 * `files` are its paths from that directory; the index and model catalog share one block namespace.
 */
export const checkWorldFiles = (
  files: readonly string[],
  read: (path: string) => Uint8Array,
): void => {
  assertBundleFileCount(files.length, 'regional generation');
  const actual = new Set(files);
  const textOf = (path: string): string => {
    if (!actual.has(path)) refuse(`${path} is missing`);
    return decodeUtf8(read(path));
  };
  const pointer = JSON.parse(textOf('current.json')) as RegionalPointer;
  const { generation } = pointer;
  if (typeof generation !== 'string') refuse('current.json names no generation');
  const under = `generations/${generation}/`;
  const index = regionalIndexFile(pointer);
  const part = (path: string) => {
    if (!actual.has(under + path)) refuse(`${under}${path} is missing`);
    return read(under + path);
  };
  const bytes = joinRegionalFile(index, part);
  const listed = readRegionalIndex(decodeStrictUtf8(bytes));
  const masks = blockMasks(listed.header, (file) => joinRegionalFile(file, part));
  for (const { voxels } of listed.header.archetypes) if (voxels) checkBlockNames(voxels, masks);
  for (const { voxels } of listed.tiles.values()) if (voxels) checkBlockNames(voxels, masks);
  if (digest(bytes) !== generation) refuse('wrong regional index digest');
  const named = regionalGenerationFiles(listed, pointer).flatMap(regionalPartPaths);
  const expected = new Set(['current.json', ...named.map((path) => under + path)]);
  const missing = [...expected].find((path) => !actual.has(path));
  if (missing) refuse(`${missing} is missing`);
  checkContainers(listed.tiles.values(), part);
  const unlisted = files.find((path) => !expected.has(path));
  if (unlisted) refuse(`${unlisted} is not listed by the index`);
};
