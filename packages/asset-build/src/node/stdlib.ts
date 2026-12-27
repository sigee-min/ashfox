import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isDeliveryPath,
  isSourcePath,
  canonicalSourceNewlines,
  providers,
  MAX_STD_FILES,
  virtualLibrarySpecifierFromPath,
  type DirectoryWorkspace,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure } from '../bundle/contract';
import { readRegularFileBounded, type BoundedFile } from './boundedRead';
import { contained, noLinks } from './paths';

declare const ASHFOX_LIBRARY_CATALOG: Readonly<Record<string, string>>;
const MAX_LIBRARY_BYTES = 8 * 1024 * 1024;

interface WalkState {
  readonly root: string;
  readonly baseDir: string;
  readonly entries: Map<string, string>;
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

const assertSourceUnchanged = (target: string, before: fs.Stats, file: BoundedFile): void => {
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

const inspectIncludedSource = (target: string): fs.Stats => {
  noLinks(target);
  return fs.statSync(target);
};

const recordSource = (state: WalkState, relative: string): void => {
  if (!relative.endsWith('.ashfox')) return;
  const logicalPath = `${state.root}/${relative}`;
  if (!isSourcePath(logicalPath)) throw new BuildFailure('source.path', logicalPath);
  const spec = virtualLibrarySpecifierFromPath(logicalPath);
  if (!spec) return;
  if (state.entries.size >= MAX_STD_FILES) {
    throw new BuildFailure('source.budget', logicalPath);
  }
  const remainingRawBytes = MAX_LIBRARY_BYTES - state.rawBytes;
  const target = contained(state.baseDir, relative);
  const before = inspectIncludedSource(target);
  const file = readRegularFileBounded(target, remainingRawBytes);
  if (file.status === 'over-budget') throw new BuildFailure('source.budget', logicalPath);
  if (file.status === 'not-file') throw new BuildFailure('source.file', logicalPath);
  if (file.status === 'open-error') {
    if (isSymlinkError(file.error)) throw new BuildFailure('source.symlink', logicalPath);
    throw file.error;
  }
  state.rawBytes += file.bytes.byteLength;
  if (state.rawBytes > MAX_LIBRARY_BYTES) {
    throw new BuildFailure('source.budget', logicalPath);
  }
  assertSourceUnchanged(target, before, file);
  const source = canonicalSourceNewlines(
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes),
  );
  state.normalizedBytes += Buffer.byteLength(source);
  if (state.normalizedBytes > MAX_LIBRARY_BYTES) {
    throw new BuildFailure('source.budget', logicalPath);
  }
  state.entries.set(spec, source);
};

const walkLibrary = (state: WalkState, relative: string): void => {
  const dir = relative ? path.join(state.baseDir, relative) : state.baseDir;
  const items = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name));
  for (const item of items) {
    const next = relative ? `${relative}/${item.name}` : item.name;
    const logicalPath = `${state.root}/${next}`;

    if (!isDeliveryPath(logicalPath)) throw new BuildFailure('source.path', logicalPath);
    if (item.isSymbolicLink()) throw new BuildFailure('source.symlink', logicalPath);
    if (item.isDirectory()) walkLibrary(state, next);
    else if (item.isFile()) recordSource(state, next);
  }
};

const installed = new Map<string, ReadonlyMap<string, string>>();

/** Only the installed catalog is trusted. Never discover providers by walking a project or cwd. */
export const loadLibraryCatalog = (
  config?: Pick<DirectoryWorkspace, 'libraries' | 'packages'>,
): ReadonlyMap<string, string> => {
  const entries = new Map<string, string>();
  const selected = providers.filter(
    (p) =>
      !config ||
      (config.libraries?.some((d) => d.name === p.name) &&
        !config.packages.some((local) => local.name === p.name)),
  );
  for (const provider of selected) {
    let catalog = installed.get(provider.name);
    if (!catalog) {
      catalog = readProvider(provider);
      installed.set(provider.name, catalog);
    }
    for (const [spec, source] of catalog) entries.set(spec, source);
  }
  return entries;
};

const readProvider = (provider: (typeof providers)[number]) => {
  const entries = new Map<string, string>();
  if (typeof ASHFOX_LIBRARY_CATALOG !== 'undefined') {
    for (const [spec, source] of Object.entries(ASHFOX_LIBRARY_CATALOG))
      if (spec.startsWith(provider.name + '/')) entries.set(spec, canonicalSourceNewlines(source));
  } else {
    const baseDir = path.resolve(__dirname, '../../..', provider.root);
    noLinks(baseDir);
    walkLibrary({ baseDir, root: provider.root, entries, rawBytes: 0, normalizedBytes: 0 }, '');
  }
  return entries;
};
