import { narrowSnapshotToEntries } from './planLayout';
import { compareText } from '@ashfox/internal-contracts';
import * as path from 'node:path';
import {
  packageSpecifier,
  assertSourceBudget,
  mergeVirtualLibraryFiles,
  isSourcePath,
  buildStandaloneWorkspace,
  entrySourceImports,
  inspectNativeSource,
  readDirectoryWorkspace,
  validateAssetDeclarations,
  type DeclaredOutputSpec,
  type DirectoryExport,
  type DirectoryFile,
} from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { loadLibraryCatalog } from './stdlib';
import { digest, json } from '../shared/digest';
import { assertExactPathCase, contained } from './paths';

const CANONICAL_BUCKETS = new Set(['models', 'sprites', 'sounds', 'structures', 'vfx', 'worlds']);

const resolveStandaloneAnchor = (
  input: string,
): { readonly root: string; readonly entryPath: string; readonly assetRoot: boolean } => {
  let cursor = path.dirname(input);
  const segments = [path.basename(input)];
  while (segments.length <= 4) {
    const base = path.basename(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    segments.unshift(base);
    if (CANONICAL_BUCKETS.has(base) && path.basename(parent) === 'assets') {
      return { root: parent, entryPath: ['assets', ...segments].join('/'), assetRoot: true };
    }
    cursor = parent;
  }
  return { root: path.dirname(input), entryPath: path.basename(input), assetRoot: false };
};

interface StandaloneVisitState {
  readonly root: string;
  readonly assetRoot: boolean;
  readonly memory: boolean;
  readonly readText: (file: string, limit: number) => string;

  readonly files: DirectoryFile[];
  readonly external: { owner: string; specifier: string }[];
  readonly active: Set<string>;
  readonly metadataByPath: Map<string, ReturnType<typeof inspectNativeSource>>;
  total: number;
}

const assertChildKind = (childKind: string, parentKind: string, target: string): void => {
  const valid =
    childKind === 'module' ||
    // A pack module exports structure and model files, as a world may name them itself.
    ((parentKind === 'world' || parentKind === 'module') &&
      (childKind === 'structure' || childKind === 'model')) ||
    (parentKind === 'structure' && childKind === 'model');
  if (!valid) throw new BuildFailure('source.import', 'Expected module: ' + target);
};

/** Logical source paths retain the canonical assets bucket; disk and output ownership remain root-relative. */
const standaloneLocalPath = (assetRoot: boolean, logicalPath: string): string =>
  assetRoot ? path.posix.relative('assets', logicalPath) : logicalPath;

const readStandaloneSource = (state: StandaloneVisitState, relative: string): string => {
  const local = standaloneLocalPath(state.assetRoot, relative);
  const file = contained(state.root, local);
  if (!state.memory) assertExactPathCase(state.root, local, 'source.import');
  return state.readText(file, 262144);
};

interface StandaloneImporter {
  readonly entry: ReturnType<typeof inspectNativeSource>;
  readonly owner: string;
  readonly specifier: string;
}

const isMissingFileError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** A missing import target is a source error owned by the importer, not a host crash. */
const readImportedSource = (
  state: StandaloneVisitState,
  relative: string,
  importer: StandaloneImporter | undefined,
): string => {
  try {
    return readStandaloneSource(state, relative);
  } catch (error) {
    if (!importer || !isMissingFileError(error)) throw error;
    const message = `${importer.owner}: import "${importer.specifier}" not found`;
    throw new BuildFailure('source.import', message, 1, [
      { severity: 'error', code: 'source.import', file: importer.owner, message },
    ]);
  }
};

const visitStandaloneModule = (
  state: StandaloneVisitState,
  relative: string,
  depth: number,
  importer?: StandaloneImporter,
): ReturnType<typeof inspectNativeSource> => {
  if (depth > 32 || state.active.has(relative)) throw new BuildFailure('source.cycle', relative);
  if (!isSourcePath(relative) || !relative.endsWith('.ashfox'))
    throw new BuildFailure('source.path', relative);
  const cached = state.metadataByPath.get(relative);
  if (cached) return cached;
  const source = readImportedSource(state, relative, importer);
  const unit = inspectNativeSource(source, relative);
  state.total += Buffer.byteLength(source);
  if (state.total > 8 * 1024 * 1024 || state.files.length >= 512)
    throw new BuildFailure('source.budget', relative);
  state.files.push({ path: relative, source });
  state.active.add(relative);
  const entry = importer?.entry ?? unit;
  for (const specifier of entrySourceImports(unit, entry.kind, entry.needsStructureDesigns)) {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
      state.external.push({ owner: relative, specifier });
      continue;
    }
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier));
    const child = visitStandaloneModule(state, target, depth + 1, {
      entry,
      owner: relative,
      specifier,
    });
    assertChildKind(child.kind, unit.kind, target);
  }
  state.active.delete(relative);
  state.metadataByPath.set(relative, unit);
  return unit;
};

const sanitizeExportId = (id: string): string => {
  const clean = id.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const prefixed = /^[a-z]/.test(clean) ? clean : 'a_' + clean;
  return prefixed.slice(0, 48);
};

const toStandaloneExport = (
  entryId: string,
  spec: DeclaredOutputSpec,
  outputs: readonly DeclaredOutputSpec[],
  used: Set<string>,
  packageName = 'standalone',
  prefix = '',
): DirectoryExport => {
  // Declarations admit each format once, so the format is the stable output identity.
  const multi = outputs.length > 1;
  const name = sanitizeExportId(multi ? `${entryId}_${spec.format}` : entryId);
  const directory =
    prefix + (multi ? `dist/${entryId}/exports/${spec.format}` : `dist/${entryId}/exports`);
  if (used.has(name))
    throw new BuildFailure(
      'output.collision',
      `Outputs of ${entryId} resolve to the same export name ${name}`,
      2,
      undefined,
      'Shorten the asset id so each output format keeps a distinct export name.',
    );
  used.add(name);
  const selector = { packageName, entryName: entryId };
  if (spec.format === 'java_block' || spec.format === 'geckolib5' || spec.format === 'bedrock') {
    return {
      name,
      entry: selector,
      directory,
      format: spec.format,
      namespace: spec.namespace ?? 'ashfox',
      modelPath: spec.modelPath ?? entryId,
    };
  }
  if (spec.format === 'glb') {
    return {
      name,
      entry: selector,
      directory,
      format: spec.format,
      ...(spec.modelPath ? { modelPath: spec.modelPath } : {}),
    };
  }
  return { name, entry: selector, directory, format: spec.format };
};

const buildStandaloneConfig = (
  entry: ReturnType<typeof inspectNativeSource>,
  entryPath: string,
  files: readonly DirectoryFile[],
) => {
  if (entry.kind === 'module')
    throw new BuildFailure('source.entry', 'A module is not a build entry', 2);
  const { outputs } = validateAssetDeclarations(entry.kind, entry.outputs, [], entryPath);
  const used = new Set<string>();
  const exports = outputs.map((spec) => toStandaloneExport(entry.id, spec, outputs, used));
  return buildStandaloneWorkspace({
    workspaceName: 'standalone',
    packageName: 'standalone',
    entries: [{ name: entry.id, path: entryPath }],
    filePaths: files.map((f) => f.path),
    buildDirectory: 'dist/' + entry.id + '/build',
    exports,
  }).directoryWorkspace;
};

/** A transient compilation context, never a generated project configuration file. */
export const readStandalone = (
  input: string,
  readText: (file: string, limit: number) => string,
  memory?: { readonly libraries?: unknown },
): Snapshot => {
  const { root, entryPath, assetRoot } = resolveStandaloneAnchor(input);
  const state: StandaloneVisitState = {
    root,
    assetRoot,
    readText,
    memory: !!memory,
    external: [],
    files: [],
    active: new Set<string>(),
    metadataByPath: new Map(),
    total: 0,
  };
  const entry = visitStandaloneModule(state, entryPath, 0);
  const configuration = JSON.stringify({
    ...buildStandaloneConfig(entry, entryPath, state.files),
    libraries: memory?.libraries,
  });
  const config = readDirectoryWorkspace(configuration);
  for (const { owner, specifier } of state.external) {
    const name = packageSpecifier(specifier)?.packageName ?? specifier;
    if (!config.libraries?.some((d) => (d.as ?? d.name) === name))
      throw new BuildFailure(
        'source.import',
        `${owner}: import "${specifier}" requires "libraries": [{"name":${JSON.stringify(name)}}]. Include this entry and build through the workspace or pass the declaration with source in --input-json.`,
      );
  }
  state.files.sort((a, b) => compareText(a.path, b.path));
  const catalog = loadLibraryCatalog(config);
  const { files } = mergeVirtualLibraryFiles(config, state.files, catalog);
  assertSourceBudget(files, catalog, config);
  return {
    input,
    root,
    configuration,
    config,
    files,
    hash: digest(json({ configuration, files })),
    outputSource: standaloneLocalPath(assetRoot, entryPath),
  };
};

/** A direct file in a source-only workspace retains that workspace's package graph. */
export const selectFileScope = (snapshot: Snapshot): Snapshot => {
  const { input, config, root } = snapshot;
  if (!input.endsWith('.ashfox') || config.exports.length || config.packs?.length) return snapshot;
  const file = path.relative(root, input).split(path.sep).join('/');
  const source = snapshot.files.find((f) => f.path === file);
  if (!source) throw new BuildFailure('source.missing', 'Missing entry ' + file);
  const entry = inspectNativeSource(source.source, file);
  if (entry.kind !== 'model' && entry.kind !== 'sprite' && entry.kind !== 'sound') return snapshot;
  const selected = narrowSnapshotToEntries(snapshot, [file]);
  const owner = selected.config.packages.find((pkg) => pkg.manifest.entries.length)!;
  const outputs = validateAssetDeclarations(entry.kind, entry.outputs, [], file).outputs;
  const used = new Set<string>();
  const anchor = resolveStandaloneAnchor(input).root;
  const relative = path.relative(root, anchor).split(path.sep).join('/');
  const prefix = relative && !relative.startsWith('..') ? relative + '/' : '';
  const exports = outputs.map((spec) =>
    toStandaloneExport(entry.id, spec, outputs, used, owner.name, prefix),
  );
  const configuration = JSON.stringify({
    ...selected.config,
    build: { directory: prefix + 'dist/' + entry.id + '/build' },
    exports,
  });
  return {
    ...selected,
    configuration,
    config: readDirectoryWorkspace(configuration),
    outputSource: file,
    hash: digest(json({ configuration, files: selected.files })),
  };
};
