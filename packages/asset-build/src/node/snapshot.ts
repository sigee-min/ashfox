import { compareText } from '@ashfox/internal-contracts';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  declaredFiles,
  libraryPackages,
  virtualLibraryLogicalPath,
  joinPackagePath,
  workspaceEntryDeclarations,
  type DirectoryFile,
  assertSourceBudget,
  isDeliveryPath,
  isSourcePath,
  canonicalSourceNewlines,
  isDirectorySource,
  mergeVirtualLibraryFiles,
  virtualLibrarySpecifierFromPath,
  DirectorySourceBudget,
  MAX_DIRECTORY_CONFIG_BYTES,
  MAX_DIRECTORY_FILE_BYTES,
  readDirectoryWorkspace,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { toBuildFailure } from '../bundle/failure';
import { decodeStrictUtf8, digest, json } from '../shared/digest';
import {
  WORKSPACE_CONFIG_FILES,
  isExcludedWorkspaceSubtree,
  isWorkspaceConfigFile,
  workspaceExclusionsFromConfig,
  type WorkspaceExclusions,
} from '../shared/exclusions';
import './nodeHash';
import { assertExactPathCase, contained, noLinks } from './paths';
import { readStandalone, selectFileScope } from './standalone';
import { loadLibraryCatalog } from './stdlib';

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
      maxBuffer: MAX_DIRECTORY_CONFIG_BYTES,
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

const readText = (file: string, limit: number): string => {
  noLinks(file);
  const before = fs.statSync(file);
  if (!before.isFile() || before.size > limit)
    throw new BuildFailure('source.budget', `${file}: ${before.size} bytes, maximum ${limit}`);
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
    return canonicalSourceNewlines(decodeStrictUtf8(bytes));
  } finally {
    fs.closeSync(descriptor);
  }
};
export const findWorkspaceConfigInDir = (dir: string): string | undefined => {
  const candidates = WORKSPACE_CONFIG_FILES.map((name) => path.join(dir, name)).filter(
    (candidate) => fs.existsSync(candidate),
  );
  if (candidates.length > 1)
    throw new BuildFailure('workspace.ambiguous', 'Keep one workspace configuration per root', 2);
  return candidates[0];
};

export const findAncestorWorkspaceConfig = (startDir: string): string | undefined => {
  for (let dir = startDir; ; dir = path.dirname(dir)) {
    const configFile = findWorkspaceConfigInDir(dir);
    if (configFile) return configFile;
    if (fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) return undefined;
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
    const configFile = findAncestorWorkspaceConfig(path.dirname(file));
    if (!configFile) return { kind: 'standalone', snapshot: readStandalone(file, readText) };
    file = configFile;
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
  findWorkspaceConfigInDir(root);
  noLinks(file);
  if (!fs.statSync(file).isFile())
    throw new BuildFailure('source.file', 'Expected a configuration file', 2);
  const configuration =
    path.basename(file) === EXECUTABLE_WORKSPACE_FILE
      ? evaluateConfiguration(file)
      : readText(file, MAX_DIRECTORY_CONFIG_BYTES);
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

const assertEntryIncluded = (config: Snapshot['config'], root: string, selectedFile: string) => {
  const relative = path.relative(root, selectedFile).split(path.sep).join('/');
  const declared = workspaceEntryDeclarations(config).find((e) => e.path === relative);
  if (!declared || !isDirectorySource(config, relative)) {
    throw new BuildFailure(
      'source.entry',
      'Source is not an included entry in the repository configuration: ' + relative,
      2,
    );
  }
  return declared;
};

interface WorkspaceScanState {
  readonly root: string;
  readonly config: Snapshot['config'];
  readonly exclusions: WorkspaceExclusions;
  readonly files: { path: string; source: string }[];
  readonly catalog: ReadonlyMap<string, string>;
  visited: number;
  readonly budget: DirectorySourceBudget;
}

const appendWorkspaceSource = (state: WorkspaceScanState, next: string, source: string): void => {
  state.budget.charge(next, source);
  state.files.push({ path: next, source });
};

const appendWorkspaceSourceFile = (state: WorkspaceScanState, next: string): void => {
  if (!isSourcePath(next)) throw new BuildFailure('source.path', next);
  appendWorkspaceSource(
    state,
    next,
    readText(contained(state.root, next), MAX_DIRECTORY_FILE_BYTES),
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

const visitWorkspaceEntry = (
  state: WorkspaceScanState,
  relative: string,
  entry: fs.Dirent,
): void => {
  const next = relative ? `${relative}/${entry.name}` : entry.name;
  if (!includeWorkspaceEntry(state, next, entry)) return;
  if (entry.isDirectory()) return visitWorkspaceDirectory(state, next);
  const spec = virtualLibrarySpecifierFromPath(next);
  if (spec && state.catalog.has(spec)) appendWorkspaceSourceFile(state, next);
  else if (isDirectorySource(state.config, next)) appendWorkspaceSourceFile(state, next);
};

const visitWorkspaceDirectory = (state: WorkspaceScanState, relative: string): void => {
  const entries = fs
    .readdirSync(path.join(state.root, relative), { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name));
  for (const entry of entries) visitWorkspaceEntry(state, relative, entry);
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
    catalog: loadLibraryCatalog(config),
    visited: 0,
    budget: new DirectorySourceBudget(),
  };
  let selected;
  try {
    visitWorkspaceDirectory(state, '');
    selected = mergeVirtualLibraryFiles(config, state.files, state.catalog);
    assertSourceBudget(selected.files, state.catalog, config);
  } catch (error) {
    throw toBuildFailure(error);
  }
  const files = selected.files;
  const source = config === selected.config ? configuration : JSON.stringify(selected.config);
  return selectFileScope({
    input: selectedFile,
    root,
    configuration: source,
    config: selected.config,
    files,
    hash: digest(json({ configuration: source, files })),
  });
};
export const assertSnapshot = (snapshot: Snapshot): void => {
  if (readSnapshot(snapshot.input).hash !== snapshot.hash) {
    throw new BuildFailure('source.changed', 'Source changed during compilation');
  }
};

// Materialize only files the directory sound resolver actually visits.
export const readSoundInputs = (input: string) => {
  const resolved = resolveWorkspaceConfigFile(input);
  if (resolved.kind === 'standalone') {
    const { config, files } = resolved.snapshot;
    return { ...workspaceEntryDeclarations(config)[0]!, files: declaredFiles(config, files) };
  }
  const { root, config } = loadWorkspaceConfig(resolved.file);
  const selected = assertEntryIncluded(config, root, input);
  const catalog = loadLibraryCatalog(config);
  const packages = libraryPackages(config, Array.from(catalog.keys(), virtualLibraryLogicalPath));
  const files = new Map<string, DirectoryFile>();
  const budget = new DirectorySourceBudget();
  for (const pkg of packages) {
    for (const item of [...pkg.manifest.entries, ...pkg.manifest.modules]) {
      const name = joinPackagePath(pkg.root, item.path);
      const spec = virtualLibrarySpecifierFromPath(name);
      const bundled = spec ? catalog.get(spec) : undefined;
      if (bundled === undefined && !isDirectorySource(config, name)) continue;
      let text: string | undefined;
      files.set(name, {
        path: name,
        get source() {
          if (text !== undefined) return text;
          const file = contained(root, name);
          assertExactPathCase(root, name, 'source.import');
          text =
            bundled !== undefined && !fs.existsSync(file)
              ? bundled
              : readText(file, MAX_DIRECTORY_FILE_BYTES);
          budget.charge(name, text, text === bundled);
          return text;
        },
      });
    }
  }
  return { ...selected, files: Object.assign(files, { packages }) };
};
