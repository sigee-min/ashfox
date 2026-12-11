import {
  isStdLibraryLogicalPath,
  summarizeSourceModularity,
  type DirectoryFile,
  type SourceModularitySummary,
} from '@ashfox/engine-core/exports/nonWorld';
import { digest } from '../shared/digest';
import { cacheJson } from './cacheSchema';
import { readCacheJson, writeCacheJson, type DiskCacheContext } from './diskCache';

const recordSeenBlocks = (
  filePath: string,
  blocks: readonly string[],
  seenBlocks: Map<string, string>,
): boolean => {
  const fileIsStd = isStdLibraryLogicalPath(filePath);
  for (const block of blocks) {
    const prev = seenBlocks.get(block);
    if (!prev) {
      seenBlocks.set(block, filePath);
      continue;
    }
    if (prev !== filePath && (!fileIsStd || !isStdLibraryLogicalPath(prev))) return true;
  }
  return false;
};

/**
 * Incremental workspace modularity check: caches per-file block signatures across edits and
 * invokes `fallbackCheck` whenever any inline schema or cross-file duplicate block is seen.
 */
export const checkModularityIncremental = (
  files: readonly DirectoryFile[],
  fileHashByPath: ReadonlyMap<string, string>,
  cache: DiskCacheContext,
  fallbackCheck: () => boolean,
): boolean => {
  if (!cache.enabled) return fallbackCheck();
  const indexKey = `mod-files-v3-${cache.fingerprint}`;
  const cached = readCacheJson(cache, indexKey, cacheJson.modularityIndex) ?? {};
  const nextIndex: Record<string, SourceModularitySummary> = {};
  const seenBlocks = new Map<string, string>();
  let dirty = false;
  let potentialError = false;
  for (const file of files) {
    const hash = fileHashByPath.get(file.path) ?? digest(file.source);
    const fileKey = digest(`${file.path}\u0000${hash}`);
    let summary = Object.hasOwn(cached, fileKey) ? cached[fileKey] : undefined;
    if (!summary) {
      summary = summarizeSourceModularity(file.source);
      dirty = true;
    }
    nextIndex[fileKey] = summary;
    if (summary.inlineSchema) potentialError = true;
    if (recordSeenBlocks(file.path, summary.blocks, seenBlocks)) potentialError = true;
  }
  if (dirty || Object.keys(cached).length !== Object.keys(nextIndex).length) {
    writeCacheJson(cache, indexKey, nextIndex);
  }
  return potentialError ? fallbackCheck() : true;
};
