import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  canonicalSourceNewlines,
  extractSourceImports,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  resolveSourceImport,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '@ashfox/engine-core';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure } from '../bundle/contract';
import { digest } from '../shared/digest';
import { readRegularFileBounded, type BoundedFile } from './boundedRead';
import { cacheJson } from './cacheSchema';
import { readCacheJson, writeCacheJson, type DiskCacheContext } from './diskCache';
import { contained, noLinks } from './paths';
import { safeRelative } from '../shared/path';

declare global {
  // Optional compile-time or test-time embedded standard library map keyed by "std/..." or "library/std/...".
  var ASHFOX_STD_LIBRARY: Readonly<Record<string, string>> | undefined;
}

export const LOCAL_STD_ROOT = 'library/std';

const MAX_STD_FILES = 1024;
const MAX_STD_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_CACHE_ENTRIES = 2048;

export interface LocalStdOverrides {
  readonly root: string;
  readonly entries: ReadonlyMap<string, string>;
}

let cachedDiskStdLibrary: {
  readonly root: string | null;
  readonly entries: ReadonlyMap<string, string>;
} | null = null;
const sourceImportCache = new Map<string, readonly string[]>();

const normalizeStdEntries = (
  entries: Iterable<readonly [string, string]>,
): ReadonlyMap<string, string> => {
  const sorted: Array<readonly [string, string]> = [];
  for (const [key, source] of entries) {
    if (typeof source !== 'string') continue;
    const spec = isStdLibraryLogicalPath(key)
      ? virtualLibrarySpecifierFromPath(key)
      : virtualLibrarySpecifierFromPath(`library/${key}.ashfox`);
    if (spec) sorted.push([spec, canonicalSourceNewlines(source)]);
  }
  sorted.sort((a, b) => compareText(a[0], b[0]));
  return new Map(sorted);
};

const readGlobalStdLibrary = (): ReadonlyMap<string, string> | null => {
  const embedded =
    typeof ASHFOX_STD_LIBRARY !== 'undefined' ? ASHFOX_STD_LIBRARY : globalThis.ASHFOX_STD_LIBRARY;
  if (!embedded || typeof embedded !== 'object') return null;
  return normalizeStdEntries(Object.entries(embedded));
};

const hasRepoLibraryDir = (dir: string): boolean => {
  const stdDir = path.join(dir, LOCAL_STD_ROOT);
  try {
    return (
      fs.statSync(stdDir).isDirectory() && fs.statSync(path.join(dir, 'package.json')).isFile()
    );
  } catch {
    return false;
  }
};

const findRepoRootFrom = (startDir: string): string | null => {
  let cursor = path.resolve(startDir);
  while (true) {
    if (hasRepoLibraryDir(cursor)) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
};

const findRepoLibraryRoot = (): string | null => {
  const moduleDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const root = findRepoRootFrom(moduleDir) ?? findRepoRootFrom(process.cwd());
  return root ? path.join(root, LOCAL_STD_ROOT) : null;
};

// A workspace scan can subscribe to the same bounded read for an explicitly included file.
type StdEntryObserver = (
  logicalPath: string,
  entry: fs.Dirent,
) => ((source: string) => void) | undefined;

interface StdWalkState {
  readonly baseDir: string;
  readonly entries: Array<readonly [string, string]>;
  readonly observeEntry?: StdEntryObserver;
  rawBytes: number;
  normalizedBytes: number;
}

const isSymlinkError = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ELOOP';

const sameSourceVersion = (expected: fs.Stats, actual: fs.Stats): boolean =>
  actual.isFile() &&
  expected.dev === actual.dev &&
  expected.ino === actual.ino &&
  expected.size === actual.size &&
  expected.mtimeMs === actual.mtimeMs &&
  expected.ctimeMs === actual.ctimeMs;

const assertStdSourceUnchanged = (target: string, before: fs.Stats, file: BoundedFile): void => {
  const after = fs.statSync(target);
  if (
    !sameSourceVersion(before, file.initialStat) ||
    !sameSourceVersion(before, file.finalStat) ||
    !sameSourceVersion(before, after) ||
    before.size !== file.bytes.length
  ) {
    throw new BuildFailure('source.changed', target);
  }
};

const inspectIncludedStdFile = (target: string): fs.Stats => {
  noLinks(target);
  return fs.statSync(target);
};

const recordStdFile = (
  state: StdWalkState,
  relative: string,
  observeSource: ((source: string) => void) | undefined,
): void => {
  if (!relative.endsWith('.ashfox')) return;
  const logicalPath = `${LOCAL_STD_ROOT}/${relative}`;
  const spec = virtualLibrarySpecifierFromPath(logicalPath);
  if (!spec) return;
  if (state.entries.length >= MAX_STD_FILES) {
    throw new BuildFailure('source.budget', logicalPath);
  }
  const remainingRawBytes = MAX_STD_BYTES - state.rawBytes;
  const target = contained(state.baseDir, relative);
  const before = observeSource ? inspectIncludedStdFile(target) : undefined;
  const file = readRegularFileBounded(target, remainingRawBytes);
  if (file.status === 'over-budget') throw new BuildFailure('source.budget', logicalPath);
  if (file.status === 'not-file') throw new BuildFailure('source.file', logicalPath);
  if (file.status === 'open-error') {
    if (isSymlinkError(file.error)) throw new BuildFailure('source.symlink', logicalPath);
    throw file.error;
  }
  state.rawBytes += file.bytes.byteLength;
  if (state.rawBytes > MAX_STD_BYTES) {
    throw new BuildFailure('source.budget', logicalPath);
  }
  if (before) assertStdSourceUnchanged(target, before, file);
  const source = canonicalSourceNewlines(
    before
      ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes)
      : file.bytes.toString('utf8'),
  );
  state.normalizedBytes += Buffer.byteLength(source);
  if (state.normalizedBytes > MAX_STD_BYTES) {
    throw new BuildFailure('source.budget', logicalPath);
  }
  state.entries.push([spec, source]);
  observeSource?.(source);
};

const walkStdDir = (state: StdWalkState, relative: string): void => {
  const dir = relative ? path.join(state.baseDir, relative) : state.baseDir;
  const items = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name));
  for (const item of items) {
    const next = relative ? `${relative}/${item.name}` : item.name;
    const logicalPath = `${LOCAL_STD_ROOT}/${next}`;
    const observeSource = state.observeEntry?.(logicalPath, item);
    if (!safeRelative(next)) throw new BuildFailure('source.path', next);
    if (item.isSymbolicLink()) throw new BuildFailure('source.symlink', logicalPath);
    if (item.isDirectory()) walkStdDir(state, next);
    else if (item.isFile()) recordStdFile(state, next, observeSource);
  }
};

const readStdDirectoryMap = (
  stdDir: string,
  observeEntry?: StdEntryObserver,
): ReadonlyMap<string, string> => {
  if (!fs.existsSync(stdDir)) return new Map();
  noLinks(stdDir);
  if (!fs.statSync(stdDir).isDirectory()) return new Map();
  const state: StdWalkState = {
    baseDir: stdDir,
    entries: [],
    observeEntry,
    rawBytes: 0,
    normalizedBytes: 0,
  };
  walkStdDir(state, '');
  state.entries.sort((a, b) => compareText(a[0], b[0]));
  return new Map(state.entries);
};

const resolveBundledStdLibrary = (
  localOverrides: readonly LocalStdOverrides[],
): ReadonlyMap<string, string> => {
  const fromGlobal = readGlobalStdLibrary();
  if (fromGlobal) return fromGlobal;
  const libraryRoot = cachedDiskStdLibrary ? cachedDiskStdLibrary.root : findRepoLibraryRoot();
  // The local walk is authoritative when the workspace is the source repository.
  // Reuse it even when the disk fallback was previously cached.
  const collected = localOverrides.find((local) => local.root === libraryRoot);
  cachedDiskStdLibrary = collected ??
    cachedDiskStdLibrary ?? {
      root: libraryRoot,
      entries: libraryRoot ? readStdDirectoryMap(libraryRoot) : new Map(),
    };
  return cachedDiskStdLibrary.entries;
};

/** Loads the bundled standard library from `ASHFOX_STD_LIBRARY` or walks `<repoRoot>/library/std`. */
export const loadBundledStdLibrary = (): ReadonlyMap<string, string> =>
  resolveBundledStdLibrary([]);

/** Reads workspace-local `library/std/**` overrides beneath `workspaceRoot`, if present. */
export const collectLocalStdOverrides = (
  workspaceRoot: string,
  observeEntry?: StdEntryObserver,
): LocalStdOverrides => {
  const root = path.resolve(workspaceRoot, LOCAL_STD_ROOT);
  return { root, entries: readStdDirectoryMap(root, observeEntry) };
};

/** Merges base virtual stdlib entries with workspace-local `library/std/**` overrides. */
export const resolveEffectiveStdLibraries = (
  virtualLibraries?: ReadonlyMap<string, string>,
  workspaceRoots: readonly string[] = [],
): ReadonlyMap<string, string> =>
  mergeStdLibraries(
    virtualLibraries,
    workspaceRoots.map((root) => collectLocalStdOverrides(root)),
  );

const mergeStdLibraries = (
  virtualLibraries: ReadonlyMap<string, string> | undefined,
  localOverrides: readonly LocalStdOverrides[],
): ReadonlyMap<string, string> => {
  const base = virtualLibraries ?? resolveBundledStdLibrary(localOverrides);
  const overrides = localOverrides.map((local) => local.entries).filter((m) => m.size > 0);
  if (
    virtualLibraries === undefined &&
    (overrides.length === 0 || (overrides.length === 1 && overrides[0] === base))
  ) {
    return base;
  }
  const merged = new Map(base);
  for (const map of overrides) {
    for (const [spec, source] of map) merged.set(spec, source);
  }
  const sorted = [...merged.entries()].sort((a, b) => compareText(a[0], b[0]));
  return new Map(sorted);
};

interface ImportLookupState {
  readonly disk: Record<string, readonly string[]>;
  readonly nextDisk: Record<string, readonly string[]>;
  dirty: boolean;
}

const getCachedSourceImports = (
  source: string,
  state: ImportLookupState | null,
): readonly string[] => {
  const key = digest(source);
  const mem = sourceImportCache.get(key);
  if (mem) {
    if (state) state.nextDisk[key] = mem;
    return mem;
  }
  const diskHit = state && Object.hasOwn(state.disk, key) ? state.disk[key] : undefined;
  const imports = diskHit ?? extractSourceImports(source);
  if (state) {
    if (!diskHit) state.dirty = true;
    state.nextDisk[key] = imports;
  }
  if (sourceImportCache.size >= MAX_IMPORT_CACHE_ENTRIES) sourceImportCache.clear();
  sourceImportCache.set(key, imports);
  return imports;
};

const buildAvailableStdMap = (
  effective: ReadonlyMap<string, string>,
  files: readonly DirectoryFile[],
): Map<string, string> => {
  const available = new Map<string, string>();
  for (const [spec, source] of effective) {
    if (isVirtualLibrarySpecifier(spec)) available.set(virtualLibraryLogicalPath(spec), source);
  }
  for (const file of files) available.set(file.path, file.source);
  return available;
};

const enqueueStdDependencies = (
  current: DirectoryFile,
  available: ReadonlyMap<string, string>,
  present: Set<string>,
  queue: DirectoryFile[],
  added: DirectoryFile[],
  state: ImportLookupState | null,
): void => {
  for (const spec of getCachedSourceImports(current.source, state)) {
    const target = resolveSourceImport(current.path, spec, available);
    if (!target || !isStdLibraryLogicalPath(target) || present.has(target)) continue;
    const source = available.get(target);
    if (source === undefined) continue;
    present.add(target);
    const created = { path: target, source };
    added.push(created);
    queue.push(created);
  }
};

/** Injects transitively referenced virtual `std/*` files deterministically; local overrides win. */
export const resolveStdLibraryFiles = (
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  localOverrides?: LocalStdOverrides,
  cache?: DiskCacheContext,
): readonly DirectoryFile[] => {
  const effective = mergeStdLibraries(virtualLibraries, localOverrides ? [localOverrides] : []);
  const withLocalOverrides = applyLocalOverridesToExisting(files, localOverrides?.entries);
  if (effective.size === 0) return withLocalOverrides;
  const indexKey = cache ? `std-imp-${cache.fingerprint}` : '';
  const state: ImportLookupState | null = cache?.enabled
    ? {
        disk: readCacheJson(cache, indexKey, cacheJson.stdImports) ?? {},
        nextDisk: {},
        dirty: false,
      }
    : null;
  const available = buildAvailableStdMap(effective, withLocalOverrides);
  const present = new Set(withLocalOverrides.map((f) => f.path));
  const queue = [...withLocalOverrides];
  const added: DirectoryFile[] = [];
  while (queue.length > 0) {
    enqueueStdDependencies(queue.pop()!, available, present, queue, added, state);
  }
  if (
    state &&
    (state.dirty || Object.keys(state.disk).length !== Object.keys(state.nextDisk).length)
  ) {
    writeCacheJson(cache!, indexKey, state.nextDisk);
  }
  if (added.length === 0) return withLocalOverrides;
  added.sort((a, b) => compareText(a.path, b.path));
  return [...withLocalOverrides, ...added];
};

const applyLocalOverridesToExisting = (
  files: readonly DirectoryFile[],
  overrides: ReadonlyMap<string, string> | undefined,
): readonly DirectoryFile[] => {
  if (!overrides || overrides.size === 0) return files;
  let changed = false;
  const updated = files.map((file) => {
    const spec = virtualLibrarySpecifierFromPath(file.path);
    const localSource = spec ? overrides.get(spec) : undefined;
    if (localSource === undefined || localSource === file.source) return file;
    changed = true;
    return { path: file.path, source: localSource };
  });
  return changed ? updated : files;
};
