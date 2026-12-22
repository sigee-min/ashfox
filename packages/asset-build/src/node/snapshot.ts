import { compareText, utf8ContractByteLength } from '@ashfox/internal-contracts';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertSourceBudget,
  isDeliveryPath,
  isSourcePath,
  joinPackagePath,
  canonicalSourceNewlines,
  isDirectorySource,
  isStdLibraryLogicalPath,
  MAX_STD_FILES,
  MAX_WORKSPACE_FILES,
  MAX_WORKSPACE_SOURCE_BYTES,
  readDirectoryWorkspace,
  type DirectoryFile,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { digest, json } from '../shared/digest';
import {
  WORKSPACE_CONFIG_FILES,
  isExcludedWorkspaceSubtree,
  isWorkspaceConfigFile,
  workspaceExclusionsFromConfig,
  type WorkspaceExclusions,
} from '../shared/exclusions';
import './nodeHash';
import { contained, noLinks } from './paths';
import { readStandalone } from './standalone';
import {
  LOCAL_STD_ROOT,
  collectLocalStdOverrides,
  collectWorldFixtureFiles,
  loadBundledStdLibrary,
  resolveStdLibraryFiles,
  type LocalStdOverrides,
} from './stdlib';

const evaluateConfiguration = (file: string): string => {
  const script = `
    const configuration = (await import(process.argv[1])).default;
    if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration))
      throw new Error('Export a default workspace object');
    process.stdout.write(JSON.stringify(configuration, (key, value) => {
      if (['function', 'undefined', 'symbol', 'bigint'].includes(typeof value) ||
          (typeof value === 'number' && !Number.isFinite(value)))
        throw new Error('Configuration must contain only JSON data: ' + key);
      return value;
    }));
  `;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, pathToFileURL(file).href],
    {
      cwd: path.dirname(file),
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 262144,
      killSignal: 'SIGKILL',
    },
  );
  if (result.error || result.status !== 0)
    throw new BuildFailure(
      'workspace.evaluate',
      `${file}: ${(result.error?.message ?? result.stderr.trim()) || 'Configuration failed'}`,
      2,
    );
  return result.stdout;
};

const EXECUTABLE_WORKSPACE_FILE = '.ashfoxworkspace.mjs';

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const readText = (file: string, limit: number): string => {
  noLinks(file);
  const before = fs.statSync(file);
  if (!before.isFile() || before.size > limit) throw new BuildFailure('source.budget', file);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const bytes = fs.readFileSync(descriptor),
      after = fs.fstatSync(descriptor);
    if (
      bytes.length > limit ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      throw new BuildFailure('source.changed', file);
    }
    return canonicalSourceNewlines(STRICT_UTF8_DECODER.decode(bytes));
  } finally {
    fs.closeSync(descriptor);
  }
};
type WorkspaceConfigResolution =
  | { readonly kind: 'standalone'; readonly snapshot: Snapshot }
  | { readonly kind: 'config'; readonly file: string };

const resolveWorkspaceConfigFile = (selectedFile: string): WorkspaceConfigResolution => {
  let file = selectedFile;
  noLinks(file);
  if (!fs.statSync(file).isFile())
    throw new BuildFailure('source.file', 'Expected a source or configuration file', 2);
  if (file.endsWith('.ashfox')) {
    let directory = path.dirname(file);
    while (true) {
      const candidates = WORKSPACE_CONFIG_FILES.map((name) => path.join(directory, name)).filter(
        (candidate) => fs.existsSync(candidate),
      );
      if (candidates.length > 1)
        throw new BuildFailure(
          'workspace.ambiguous',
          'Keep one workspace configuration per root',
          2,
        );
      if (candidates.length) {
        file = candidates[0];
        break;
      }
      if (fs.existsSync(path.join(directory, '.git')) || path.dirname(directory) === directory)
        return { kind: 'standalone', snapshot: readStandalone(file, readText) };
      directory = path.dirname(directory);
    }
  }
  if (!isWorkspaceConfigFile(path.basename(file)))
    throw new BuildFailure(
      'workspace.filename',
      'Expected .ashfox source, .ashfoxworkspace or .ashfoxworkspace.mjs',
      2,
    );
  return { kind: 'config', file };
};

export const loadWorkspaceConfig = (
  input: string,
): { root: string; configuration: string; config: Snapshot['config'] } => {
  const root = fs.realpathSync(path.dirname(input));
  const file = path.join(root, path.basename(input));
  const alternatives = WORKSPACE_CONFIG_FILES.filter((name) =>
    fs.existsSync(path.join(root, name)),
  );
  if (alternatives.length > 1)
    throw new BuildFailure('workspace.ambiguous', 'Keep one workspace configuration per root', 2);
  noLinks(file);
  if (!fs.statSync(file).isFile())
    throw new BuildFailure('source.file', 'Expected a configuration file', 2);
  const configuration =
    path.basename(file) === EXECUTABLE_WORKSPACE_FILE
      ? evaluateConfiguration(file)
      : readText(file, 262144);
  try {
    return { root, configuration, config: readDirectoryWorkspace(configuration) };
  } catch (error) {
    throw new BuildFailure(
      'workspace.config',
      `${file}: ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
};

const assertEntryIncluded = (
  config: Snapshot['config'],
  root: string,
  selectedFile: string,
): void => {
  const relative = path.relative(root, selectedFile).split(path.sep).join('/');
  const declared = config.packages.some((pkg) =>
    pkg.manifest.entries.some(
      (entry) => [pkg.root, entry.path].filter(Boolean).join('/') === relative,
    ),
  );
  if (!declared || !isDirectorySource(config, relative)) {
    throw new BuildFailure(
      'source.entry',
      'Source is not an included entry in the repository configuration: ' + relative,
      2,
    );
  }
};

interface WorkspaceScanState {
  readonly root: string;
  readonly config: Snapshot['config'];
  readonly exclusions: WorkspaceExclusions;
  readonly files: { path: string; source: string }[];
  localOverrides: LocalStdOverrides | null;
  visited: number;
  workspaceFiles: number;
  total: number;
}

const appendWorkspaceSource = (state: WorkspaceScanState, next: string, source: string): void => {
  const remaining = MAX_WORKSPACE_SOURCE_BYTES - state.total;
  state.total += utf8ContractByteLength(source, remaining);
  if (!isStdLibraryLogicalPath(next)) state.workspaceFiles += 1;
  if (
    state.total > MAX_WORKSPACE_SOURCE_BYTES ||
    state.workspaceFiles > MAX_WORKSPACE_FILES ||
    state.files.length >= MAX_WORKSPACE_FILES + MAX_STD_FILES
  )
    throw new BuildFailure('source.budget', 'Source budget exceeded');
  state.files.push({ path: next, source });
};

const appendWorkspaceSourceFile = (state: WorkspaceScanState, next: string): void => {
  if (!isSourcePath(next)) throw new BuildFailure('source.path', next);
  appendWorkspaceSource(
    state,
    next,
    readText(contained(state.root, next), MAX_WORKSPACE_SOURCE_BYTES),
  );
};

const includeWorkspaceEntry = (
  state: WorkspaceScanState,
  next: string,
  entry: fs.Dirent,
): boolean => {
  if (++state.visited > 20000)
    throw new BuildFailure('source.budget', 'Directory scan exceeds 20000 entries');
  if (isExcludedWorkspaceSubtree(next, state.exclusions)) return false;
  // Traversal admits portable literal names, including ancestors of delivery destinations.
  if (!isDeliveryPath(next)) throw new BuildFailure('source.path', next);
  if (entry.isSymbolicLink()) throw new BuildFailure('source.symlink', next);
  return true;
};

// The stdlib reader owns this subtree. Observe the same walk for workspace
// scan budgets and explicitly included files, without reopening overrides.
const visitWorkspaceStdDirectory = (state: WorkspaceScanState): void => {
  let excluded: string | undefined;
  state.localOverrides = collectLocalStdOverrides(state.root, (next, entry) => {
    if (excluded && next.startsWith(excluded + '/')) return;
    excluded = undefined;
    if (!includeWorkspaceEntry(state, next, entry)) {
      if (entry.isDirectory()) excluded = next;
      return;
    }
    if (entry.isDirectory() || !isDirectorySource(state.config, next)) return;
    if (entry.isFile() && isStdLibraryLogicalPath(next)) {
      return (source) => appendWorkspaceSource(state, next, source);
    }
    appendWorkspaceSourceFile(state, next);
  });
};

const visitWorkspaceEntry = (
  state: WorkspaceScanState,
  relative: string,
  entry: fs.Dirent,
): void => {
  const next = relative ? `${relative}/${entry.name}` : entry.name;
  if (!includeWorkspaceEntry(state, next, entry)) return;
  if (next === LOCAL_STD_ROOT && entry.isDirectory()) visitWorkspaceStdDirectory(state);
  else if (entry.isDirectory()) visitWorkspaceDirectory(state, next);
  else if (isDirectorySource(state.config, next)) appendWorkspaceSourceFile(state, next);
};

const visitWorkspaceDirectory = (state: WorkspaceScanState, relative: string): void => {
  const entries = fs
    .readdirSync(path.join(state.root, relative), { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name));
  for (const entry of entries) visitWorkspaceEntry(state, relative, entry);
};

const appendWorldFixtureFiles = (
  config: Snapshot['config'],
  rawFiles: readonly DirectoryFile[],
  localOverrides: LocalStdOverrides,
): readonly DirectoryFile[] => {
  const files = resolveStdLibraryFiles(rawFiles, undefined, localOverrides);
  const byPath = new Map(files.map((f) => [f.path, f]));
  const worlds = config.packages
    .flatMap((p) => p.manifest.entries.map((e) => joinPackagePath(p.root, e.path)))
    .filter((p) => /\bworld\b/.test(byPath.get(p)?.source ?? ''));
  if (!worlds.length) return files;
  const added = new Map<string, DirectoryFile>();
  for (const entry of worlds)
    for (const f of collectWorldFixtureFiles(config, files, entry, localOverrides))
      if (!byPath.has(f.path)) added.set(f.path, f);
  return added.size
    ? [...files, ...[...added.values()].sort((a, b) => compareText(a.path, b.path))]
    : files;
};

export const readSnapshot = (input: string): Snapshot => {
  const requested = path.resolve(input);
  const selectedFile = path.join(
    fs.realpathSync(path.dirname(requested)),
    path.basename(requested),
  );
  const resolved = resolveWorkspaceConfigFile(selectedFile);
  if (resolved.kind === 'standalone') return resolved.snapshot;
  const { root, configuration, config } = loadWorkspaceConfig(resolved.file);
  if (input.endsWith('.ashfox')) assertEntryIncluded(config, root, selectedFile);
  const exclusions = workspaceExclusionsFromConfig(config);
  exclusions.prefixes.forEach((directory) => {
    if (directory !== '.git') noLinks(contained(root, directory));
  });
  const state: WorkspaceScanState = {
    root,
    config,
    exclusions,
    files: [],
    localOverrides: null,
    visited: 0,
    workspaceFiles: 0,
    total: 0,
  };
  visitWorkspaceDirectory(state, '');
  const localOverrides = state.localOverrides ?? collectLocalStdOverrides(root);
  const files = appendWorldFixtureFiles(config, state.files, localOverrides);
  const bundledLibraries = loadBundledStdLibrary();
  try {
    assertSourceBudget(files, bundledLibraries);
  } catch (error) {
    throw new BuildFailure(
      'source.budget',
      error instanceof Error ? error.message : 'Source budget exceeded',
    );
  }
  return {
    input: selectedFile,
    root,
    configuration,
    config,
    files,
    hash: digest(json({ configuration, files })),
  };
};
export const assertSnapshot = (snapshot: Snapshot): void => {
  if (readSnapshot(snapshot.input).hash !== snapshot.hash) {
    throw new BuildFailure('source.changed', 'Source changed during compilation');
  }
};

/** Observation deliberately ignores ancestor build configuration. */
export const readSingleSnapshot = (input: string): Snapshot =>
  readStandalone(path.resolve(input), readText);
