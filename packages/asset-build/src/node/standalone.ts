import { compareText } from '@ashfox/internal-contracts';
import * as path from 'node:path';
import {
  buildStandaloneWorkspace,
  buildStructureGlbBytes,
  compileDirectoryWorkspace,
  inspectNativeSource,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  mergeVirtualLibraryFiles,
  parseStructureSource,
  readDirectoryWorkspace,
  validateAssetDeclarations,
  virtualLibraryLogicalPath,
  type DeclaredOutputSpec,
  type DirectoryExport,
  type DirectoryFile,
  type WorldProduct,
} from '@ashfox/engine-core';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { digest, json } from '../shared/digest';
import { assertExactPathCase, contained } from './paths';
import { safeRelative } from '../shared/path';
import { loadBundledStdLibrary, resolveEffectiveStdLibraries } from './stdlib';

const CANONICAL_BUCKETS = new Set(['models', 'sprites', 'sounds', 'structures', 'vfx', 'worlds']);

const resolveStandaloneAnchor = (
  input: string,
): { readonly root: string; readonly entryPath: string } => {
  let cursor = path.dirname(input);
  const segments = [path.basename(input)];
  while (segments.length <= 4) {
    const base = path.basename(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    segments.unshift(base);
    if (CANONICAL_BUCKETS.has(base) && path.basename(parent) === 'assets') {
      return { root: parent, entryPath: segments.join('/') };
    }
    cursor = parent;
  }
  return { root: path.dirname(input), entryPath: path.basename(input) };
};

interface StandaloneVisitState {
  readonly root: string;
  readonly readText: (file: string, limit: number) => string;
  readonly stdLibraries: ReadonlyMap<string, string>;
  readonly files: DirectoryFile[];
  readonly active: Set<string>;
  readonly seen: Set<string>;
  total: number;
}

const assertChildKind = (childKind: string, parentKind: string, target: string): void => {
  const valid =
    childKind === 'module' ||
    (parentKind === 'world' && childKind === 'structure') ||
    ((parentKind === 'structure' || parentKind === 'module') && childKind === 'model');
  if (!valid) throw new BuildFailure('source.import', 'Expected module: ' + target);
};

const readStandaloneSource = (state: StandaloneVisitState, relative: string): string => {
  if (isStdLibraryLogicalPath(relative)) {
    const spec = relative.slice('library/'.length, -'.ashfox'.length);
    const source = state.stdLibraries.get(spec);
    if (source === undefined) {
      throw new BuildFailure('source.import', 'Unknown virtual standard library module: ' + spec);
    }
    return source;
  }
  const file = contained(state.root, relative);
  assertExactPathCase(state.root, relative, 'source.import');
  return state.readText(file, 262144);
};

interface StandaloneImporter {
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

const resolveStandaloneImport = (ownerPath: string, specifier: string): string => {
  if (isVirtualLibrarySpecifier(specifier)) return virtualLibraryLogicalPath(specifier);
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new BuildFailure(
      'source.import',
      'Package imports require optional .ashfoxworkspace configuration: ' + specifier,
    );
  }
  return path.posix.normalize(path.posix.join(path.posix.dirname(ownerPath), specifier));
};

const visitStandaloneModule = (
  state: StandaloneVisitState,
  relative: string,
  depth: number,
  importer?: StandaloneImporter,
): ReturnType<typeof inspectNativeSource> => {
  if (depth > 32 || state.active.has(relative)) throw new BuildFailure('source.cycle', relative);
  if (!safeRelative(relative) || !relative.endsWith('.ashfox'))
    throw new BuildFailure('source.path', relative);
  const source = readImportedSource(state, relative, importer);
  const unit = inspectNativeSource(source, relative);
  if (state.seen.has(relative)) return unit;
  state.total += Buffer.byteLength(source);
  if (state.total > 8 * 1024 * 1024 || state.files.length >= 512)
    throw new BuildFailure('source.budget', relative);
  state.files.push({ path: relative, source });
  state.seen.add(relative);
  state.active.add(relative);
  for (const specifier of unit.imports) {
    const target = resolveStandaloneImport(relative, specifier);
    const child = visitStandaloneModule(state, target, depth + 1, {
      owner: relative,
      specifier,
    });
    assertChildKind(child.kind, unit.kind, target);
  }
  state.active.delete(relative);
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
): DirectoryExport => {
  // Declarations admit each format once, so the format is the stable output identity.
  const multi = outputs.length > 1;
  const name = sanitizeExportId(multi ? `${entryId}_${spec.format}` : entryId);
  const directory = multi ? `dist/${entryId}/exports/${spec.format}` : `dist/${entryId}/exports`;
  if (used.has(name))
    throw new BuildFailure(
      'output.collision',
      `Outputs of ${entryId} resolve to the same export name ${name}`,
      2,
      undefined,
      'Shorten the asset id so each output format keeps a distinct export name.',
    );
  used.add(name);
  const selector = { packageName: 'standalone', entryName: entryId };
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
): string => {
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
  }).configJson;
};

/** A transient compilation context, never a generated project configuration file. */
export const readStandalone = (
  input: string,
  readText: (file: string, limit: number) => string,
): Snapshot => {
  const { root, entryPath } = resolveStandaloneAnchor(input);
  const stdRoots = path.basename(root) === 'assets' ? [path.dirname(root), root] : [root];
  const state: StandaloneVisitState = {
    root,
    readText,
    stdLibraries: resolveEffectiveStdLibraries(undefined, stdRoots),
    files: [],
    active: new Set<string>(),
    seen: new Set<string>(),
    total: 0,
  };
  const entry = visitStandaloneModule(state, entryPath, 0);
  const configuration = buildStandaloneConfig(entry, entryPath, state.files);
  state.files.sort((a, b) => compareText(a.path, b.path));
  return {
    input,
    root,
    configuration,
    config: readDirectoryWorkspace(configuration),
    files: state.files,
    hash: digest(json({ configuration, files: state.files })),
    outputSource: entryPath,
  };
};

const collectSettlementStructureEntries = (
  world: WorldProduct,
  ownerDir: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  allowedStructures?: ReadonlySet<string>,
) => {
  const needed = new Set(
    world.settlements
      .flatMap((s) => s.placements.map((p) => p.structure))
      .filter((id) => !allowedStructures || allowedStructures.has(id)),
  );
  const entries: { readonly name: string; readonly path: string }[] = [];
  const seenIds = new Set<string>();
  const entryPaths = new Set<string>();
  if (needed.size === 0) return { entries, entryPaths };
  for (const imp of world.source.structureImports) {
    const resolved = path.posix.normalize(path.posix.join(ownerDir, imp.path));
    const file = filesByPath.get(resolved);
    if (!file || entryPaths.has(resolved)) continue;
    const unit = parseStructureSource(file.source, resolved);
    if (unit.kind !== 'structure' || !needed.has(unit.id) || seenIds.has(unit.id)) continue;
    seenIds.add(unit.id);
    entryPaths.add(resolved);
    entries.push({ name: unit.id, path: resolved });
  }
  return { entries, entryPaths };
};

const collectReachableStructureFiles = (
  entryPaths: ReadonlySet<string>,
  sourcePath: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): readonly DirectoryFile[] => {
  const seen = new Set<string>();
  const queue = [...entryPaths];
  const out: DirectoryFile[] = [];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (cur === sourcePath || seen.has(cur)) continue;
    const file = filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    out.push(file);
    for (const spec of inspectNativeSource(file.source, cur).imports) {
      if (isVirtualLibrarySpecifier(spec) || !spec.startsWith('.')) continue;
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(cur), spec)));
    }
  }
  return out;
};

/** Compiles settlement structure GLBs referenced by a world product from source files. */
export const compileWorldSettlementStructures = (
  world: WorldProduct,
  sourcePath?: string,
  sourceFiles?: readonly DirectoryFile[],
  allowedStructures?: ReadonlySet<string>,
): ReadonlyMap<string, Uint8Array> => {
  const glbs = new Map<string, Uint8Array>();
  if (!sourcePath || !sourceFiles?.length) return glbs;
  const filesByPath = new Map(sourceFiles.map((f) => [f.path, f]));
  const { entries, entryPaths } = collectSettlementStructureEntries(
    world,
    path.posix.dirname(sourcePath),
    filesByPath,
    allowedStructures,
  );
  if (entries.length === 0) return glbs;
  const stdLibraries = loadBundledStdLibrary();
  const reachable = collectReachableStructureFiles(entryPaths, sourcePath, filesByPath);
  const existingStd = sourceFiles.filter((f) => isStdLibraryLogicalPath(f.path));
  const filteredFiles = mergeVirtualLibraryFiles(
    [...reachable, ...existingStd],
    stdLibraries,
    (p, s) => ({ path: p, source: s }),
  );
  const { configJson } = buildStandaloneWorkspace({
    packageName: 'structures',
    entries,
    filePaths: filteredFiles.map((f) => f.path),
    moduleSubpathPrefix: './m',
  });
  const compiled = compileDirectoryWorkspace(configJson, filteredFiles, stdLibraries);
  if (!compiled.ok) throw new Error(compiled.diagnostics.map((d) => d.message).join('; '));
  for (const product of compiled.products) {
    if (product.kind === 'structure') {
      glbs.set(
        product.structure.id,
        buildStructureGlbBytes(product.structure, { includeLods: false }),
      );
    }
  }
  return glbs;
};
