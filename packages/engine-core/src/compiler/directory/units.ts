/**
 * What a directory compile reads of single files and their imports, whatever the entry kind. It
 * holds no asset parser, so a compile that needs no other kind does not load one.
 */
import { SOUND_UNIT_SOURCE } from '@ashfox/audio-core';
import { diagnosticDetails, utf8ContractByteLength } from '@ashfox/internal-contracts';
import type { HookDiagnostic, HooksDocument, HookTransformContext } from '../../hooks/contract';
import { compileHooksForWorkspaceFile, hasHooksContent } from '../../hooks/resolve';
import type { CompiledModel } from '../../model/compiled';
import type { TextureAsset } from '../../model/texture';
import { joinPackagePath, resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { programTopKind } from '../../project/program/syntax/lex';
import { readProvenanceEntry, writeProvenanceEntry } from '../../project/source/cache';
import {
  sourceLocation,
  SourceFailureError,
  type SourceFailure,
} from '../../project/source/failure';
import { defaultPaths, type Bindings } from '../../project/stdlib/defaults';
import type { RecordModuleCache } from '../../project/stdlib/records';
import { libraryPackages } from '../../project/workspace/graph/libraries';
import { mergeVirtualLibraryFiles } from '../../project/stdlib/imports';
import { sourceEdges, virtualLibrarySpecifierFromPath } from '../../project/stdlib/resolve';
import type { StructureSourceUnit } from '../../project/structure';
import type { WorkspaceEntrySelector } from '../../project/workspace';
import {
  DEFAULT_WORKSPACE_LIMITS,
  MAX_DIRECTORY_FILE_BYTES,
  MAX_STD_FILES,
} from '../../project/workspace/limits';
import { isSourcePath } from '../../project/workspace/path';
import { createPropMeasure } from '../assets/assetProfile';
import type { AssetProfile } from '../assets/contract';
import type { EvaluatedStructureResult } from '../structure/contract';

export type FilesByPath = ReadonlyMap<string, DirectoryFile> & Bindings;
export type DirectoryEntry = { readonly entry: WorkspaceEntrySelector; readonly path: string };

export interface DirectoryFailure {
  readonly ok: false;
  readonly diagnostics: readonly SourceFailure[];
}

/** Count LF-delimited lines with non-whitespace content, as with split and trim. */
export const countNonEmptySourceLines = (source: string): number => {
  const nonEmptyLine = /\S[^\n]*/gu;
  let count = 0;
  while (nonEmptyLine.test(source)) count += 1;
  return count;
};

export interface CachedCustomModel {
  readonly profile: AssetProfile;
  readonly model: CompiledModel;
  readonly closurePaths: readonly string[];
}

/** What one structure compile may keep for the next. */
export interface StructureCache {
  readonly recordModules: RecordModuleCache;
  readonly topKinds: Map<string, string | undefined>;
  readonly structureUnits: Map<string, StructureSourceUnit>;
  readonly assetUnits: Map<string, AssetSourceParseResult>;
  readonly measureProp: ReturnType<typeof createPropMeasure>;
  readonly customModels: Map<string, CachedCustomModel>;
  readonly evaluatedGrids: Map<string, EvaluatedStructureResult>;
  readonly tileTextures: Map<string, TextureAsset>;
}

export type PreparedAssetModules = readonly AssetSourceParseResult[];

export const createStructureCache = (modules: PreparedAssetModules = []): StructureCache => ({
  recordModules: new Map(),
  topKinds: new Map(),
  structureUnits: new Map(),
  assetUnits: new Map(
    modules.map((unit) => {
      unitSources.set(unit, unit.source);
      return [unit.path, unit];
    }),
  ),
  measureProp: createPropMeasure(),
  customModels: new Map(),
  evaluatedGrids: new Map(),
  tileTextures: new Map(),
});

const unitSources = new WeakMap<object, string>();
interface WorkspaceEdges {
  readonly imports: Map<string, string | null>;
  /** The files each source reaches, with its defaults. */
  readonly targets: Map<string, readonly (string | null)[]>;
}
const edgeCacheByPackages = new WeakMap<DirectoryWorkspace['packages'], WorkspaceEdges>();
const edgesOf = (packages: DirectoryWorkspace['packages']): WorkspaceEdges => {
  let edges = edgeCacheByPackages.get(packages);
  if (!edges) {
    edges = { imports: new Map(), targets: new Map() };
    edgeCacheByPackages.set(packages, edges);
  }
  return edges;
};
export const readUnit = <T extends object>(
  units: Map<string, T> | undefined,
  parse: (source: string, path: string) => T,
  source: string,
  path: string,
): T => {
  const cached = units?.get(path);
  if (
    cached &&
    (unitSources.get(cached) ??
      (cached as { readonly [SOUND_UNIT_SOURCE]?: string })[SOUND_UNIT_SOURCE]) === source
  ) {
    return cached;
  }
  const unit = parse(source, path);
  if (units) {
    units.set(path, unit);
    unitSources.set(unit, source);
  }
  return unit;
};

export const readTopKind = (
  filePath: string,
  source: string,
  topKinds?: Map<string, string | undefined>,
): string | undefined => {
  if (!topKinds) return programTopKind(source);
  const cached = readProvenanceEntry<string | undefined, string>(
    topKinds,
    filePath,
    (prev) => prev === source,
  );
  if (cached.hit) return cached.value;
  return writeProvenanceEntry(topKinds, filePath, programTopKind(source), source);
};

export const resolveCachedImport = (
  packages: DirectoryWorkspace['packages'],
  owner: string,
  specifier: string,
): string | null => {
  const edges = edgesOf(packages).imports;
  const key = `${owner}\u0000${specifier}`;
  const hit = edges.get(key);
  if (hit !== undefined) return hit;
  const resolved = resolveWorkspaceImport(packages, owner, specifier);
  edges.set(key, resolved);
  return resolved;
};

const walkFileClosure = (
  filesByPath: FilesByPath,
  roots: readonly string[],
  edgesOf: (path: string, file: DirectoryFile) => Iterable<string | null | undefined>,
): Set<string> => {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const file = seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    for (const target of edgesOf(cur, file)) {
      if (target && !seen.has(target) && filesByPath.has(target)) stack.push(target);
    }
  }
  return seen;
};

export const collectHookModuleClosure = (
  entryPaths: readonly string[],
  filesByPath: FilesByPath,
  packages: DirectoryWorkspace['packages'],
): ReadonlySet<string> =>
  walkFileClosure(filesByPath, entryPaths, (cur, { source }) => {
    const { targets } = edgesOf(packages);
    const cached = readProvenanceEntry(targets, cur, (prev) => prev === source);
    if (cached.hit) return cached.value;
    const { kind, imports } = sourceEdges(source);
    const reached = [
      ...defaultPaths(packages, kind, cur),
      ...imports.map((spec) => resolveCachedImport(packages, cur, spec)),
    ];
    return writeProvenanceEntry(targets, cur, reached, source);
  });

export const hookSourceFailure = (d: HookDiagnostic): SourceFailure => {
  const location = sourceLocation(d.file, d.span);
  return {
    ...diagnosticDetails(d),
    code: d.code,
    file: d.file,
    message: d.message,
    ...(d.hint !== undefined ? { hint: d.hint } : {}),
    ...(location ? { location } : {}),
  };
};

export const resolveDirectoryHooks = (
  entryPath: string,
  filesByPath: FilesByPath,
  nonModelPaths?: Set<string>,
  context?: HookTransformContext,
  packages?: Bindings['packages'],
): { readonly hooks?: HooksDocument; readonly failure?: DirectoryFailure } => {
  const res = compileHooksForWorkspaceFile(entryPath, filesByPath, context, packages);
  for (const p of res.referencedPaths) nonModelPaths?.add(p);
  if (!res.ok) {
    return { failure: { ok: false, diagnostics: res.diagnostics.map(hookSourceFailure) } };
  }
  return { hooks: hasHooksContent(res.document) ? res.document : undefined };
};

// --- Entry keys, source budgets and declared workspace closure ---

export const entryKey = (entry: {
  readonly packageName: string;
  readonly entryName: string;
}): string => JSON.stringify([entry.packageName, entry.entryName]);

export class DirectorySourceBudget {
  private files = 0;
  private installed = 0;
  private bytes = 0;
  charge(file: string, source: string, installed = false): void {
    const limits = DEFAULT_WORKSPACE_LIMITS;
    const limit = installed ? MAX_STD_FILES : limits.maxFiles;
    const count = installed ? ++this.installed : ++this.files;
    const bytes = utf8ContractByteLength(source, MAX_DIRECTORY_FILE_BYTES);
    this.bytes += bytes;
    if (count > limit || bytes > MAX_DIRECTORY_FILE_BYTES || this.bytes > limits.maxSourceBytes) {
      throw new SourceFailureError([
        {
          code: 'source.budget',
          file,
          message: `${file}: ${installed ? 'installed' : 'workspace'} files=${count}/${limit}, file bytes=${bytes}/${MAX_DIRECTORY_FILE_BYTES}, UTF-8 bytes=${this.bytes}/${limits.maxSourceBytes}`,
        },
      ]);
    }
  }
}

export const assertSourceBudget = (
  files: readonly DirectoryFile[],
  bundledLibraries?: ReadonlyMap<string, string>,
  config?: DirectoryWorkspace,
): void => {
  const budget = new DirectorySourceBudget();
  const trusted = new Set(
    config?.libraries
      ?.filter((dep) => !config.packages.some((pkg) => pkg.name === dep.name))
      .map((dep) => dep.name),
  );
  for (const file of files) {
    const spec = virtualLibrarySpecifierFromPath(file.path);
    const bundled =
      spec && bundledLibraries?.has(spec) && [...trusted].some((id) => spec.startsWith(id + '/'))
        ? bundledLibraries.get(spec)
        : undefined;
    budget.charge(file.path, file.source, file.source === bundled);
  }
};

export const declaredFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  bundledLibraries: ReadonlyMap<string, string> | undefined = virtualLibraries,
): FilesByPath => {
  assertSourceBudget(files, bundledLibraries, config);
  const selected = mergeVirtualLibraryFiles(config, files, virtualLibraries);
  const effectiveFiles = selected.files;
  config = selected.config;
  const packages = libraryPackages(
    config,
    effectiveFiles.map((f) => f.path),
  );
  assertSourceBudget(effectiveFiles, bundledLibraries, config);
  const declared = new Set(
    packages.flatMap((p) =>
      [...p.manifest.entries, ...p.manifest.modules].map((e) => joinPackagePath(p.root, e.path)),
    ),
  );
  const seen = new Set<string>();
  const filesByPath = new Map<string, DirectoryFile>();
  for (const f of effectiveFiles) {
    const folded = f.path.toLowerCase();
    const accepted = isSourcePath(f.path) && !seen.has(folded) && declared.has(f.path);
    if (!accepted) {
      throw new SourceFailureError([
        {
          code: 'source.invalid',
          file: f.path,
          message: 'Undeclared, ignored or duplicate source: ' + f.path,
        },
      ]);
    }
    seen.add(folded);
    filesByPath.set(f.path, f);
  }
  for (const p of declared) {
    if (!filesByPath.has(p)) {
      throw new SourceFailureError([
        { code: 'source.missing', file: p, message: 'Missing source: ' + p },
      ]);
    }
  }
  return Object.assign(filesByPath, { packages });
};
