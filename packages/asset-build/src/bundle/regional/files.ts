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
  RegionalHeader,
  RegionalFileRef,
  RegionalVoxelDirectory,
} from '../../../../library/sdk/spec/regionalIndex';
import { decodeStrictUtf8 } from '../../shared/digest';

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
  return masks;
}

export function checkBlockNames(
  directory: RegionalVoxelDirectory,
  masks: ReadonlyMap<string, number>,
) {
  for (const { block } of directory.materials)
    if (masks.has(block)) refuse('ambiguous block ' + block);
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
  const textOf = (path: string): string => {
    if (!files.includes(path)) refuse(`${path} is missing`);
    return decodeUtf8(read(path));
  };
  const pointer = JSON.parse(textOf('current.json')) as RegionalPointer;
  const { generation } = pointer;
  if (typeof generation !== 'string') refuse('current.json names no generation');
  const under = `generations/${generation}/`;
  const index = regionalIndexFile(pointer);
  const part = (path: string) => {
    if (!files.includes(under + path)) refuse(`${under}${path} is missing`);
    return read(under + path);
  };
  const listed = readRegionalIndex(decodeUtf8(joinRegionalFile(index, part)));
  const masks = blockMasks(listed.header, (file) => joinRegionalFile(file, part));
  for (const { voxels } of listed.header.archetypes) if (voxels) checkBlockNames(voxels, masks);
  for (const { voxels } of listed.tiles.values()) if (voxels) checkBlockNames(voxels, masks);
  const named = regionalGenerationFiles(listed, pointer).flatMap(regionalPartPaths);
  const expected = new Set(['current.json', ...named.map((path) => under + path)]);
  const actual = new Set(files);
  const missing = [...expected].find((path) => !actual.has(path));
  if (missing) refuse(`${missing} is missing`);
  const unlisted = files.find((path) => !expected.has(path));
  if (unlisted) refuse(`${unlisted} is not listed by the index`);
};
