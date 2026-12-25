/**
 * What a directory compile reads of single files and their imports, whatever the entry kind. It
 * holds no asset parser, so a compile that needs no other kind does not load one.
 */
import { SOUND_UNIT_SOURCE } from '@ashfox/audio-core';
import { diagnosticDetails, utf8ContractByteLength } from '@ashfox/internal-contracts';
import type { HookDiagnostic, HooksDocument, HookTransformContext } from '../../hooks/contract';
import { normalizeWorkspacePath } from '../../hooks/modularityScan';
import { compileHooksForWorkspaceFile, hasHooksContent } from '../../hooks/resolve';
import type { CompiledModel } from '../../model/compiled';
import type { TextureAsset } from '../../model/texture';
import { joinPackagePath, resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { isDirectorySource } from '../../project/directory/read';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { programTopKind } from '../../project/program/syntax/lex';
import { readProvenanceEntry, writeProvenanceEntry } from '../../project/source/cache';
import {
  sourceLocation,
  SourceFailureError,
  type SourceFailure,
} from '../../project/source/failure';
import { defaultImports, INDEX_PATH } from '../../project/stdlib/defaults';
import type { RecordModuleCache } from '../../project/stdlib/records';
import { mergeVirtualLibraryFiles } from '../../project/stdlib/imports';
import {
  extractSourceImports,
  isStdLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../project/stdlib/resolve';
import type { StructureSourceUnit } from '../../project/structure';
import type { WorkspaceEntrySelector } from '../../project/workspace';
import { isSourcePath } from '../../project/workspace/path';
import { createPropMeasure } from '../assets/assetProfile';
import type { AssetProfile } from '../assets/contract';
import type { EvaluatedStructureResult } from '../structure/contract';

export type FilesByPath = ReadonlyMap<string, DirectoryFile>;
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
const edgeCacheByPackages = new WeakMap<
  DirectoryWorkspace['packages'],
  Map<string, string | null>
>();
const aliasCacheByPackages = new WeakMap<
  DirectoryWorkspace['packages'],
  ReadonlyMap<string, string>
>();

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
  allowPackage: boolean,
): string | null => {
  let edges = edgeCacheByPackages.get(packages);
  if (!edges) {
    edges = new Map();
    edgeCacheByPackages.set(packages, edges);
  }
  const key = `${allowPackage ? '1' : '0'}\u0000${owner}\u0000${specifier}`;
  const hit = edges.get(key);
  if (hit !== undefined) return hit;
  const resolved = resolveWorkspaceImport(packages, owner, specifier, allowPackage);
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

export const buildModuleAliasMap = (
  config: Pick<DirectoryWorkspace, 'packages'>,
): ReadonlyMap<string, string> => {
  const cached = aliasCacheByPackages.get(config.packages);
  if (cached) return cached;
  const aliases = new Map<string, string>();
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const subpath = mod.subpath.replace(/^\.\//u, '');
      const fullPath = normalizeWorkspacePath(joinPackagePath(pkg.root, mod.path));
      aliases.set(`${pkg.name}/${subpath}`, fullPath);
    }
  }
  aliasCacheByPackages.set(config.packages, aliases);
  return aliases;
};

export const collectHookModuleClosure = (
  entryPaths: readonly string[],
  filesByPath: FilesByPath,
  packages: DirectoryWorkspace['packages'],
): ReadonlySet<string> =>
  walkFileClosure(filesByPath, entryPaths, (cur, file) =>
    (cur === INDEX_PATH
      ? defaultImports(file.source, 'model')
      : extractSourceImports(file.source)
    ).map((spec) => resolveCachedImport(packages, cur, spec, true)),
  );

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
  moduleAliases?: ReadonlyMap<string, string>,
): { readonly hooks?: HooksDocument; readonly failure?: DirectoryFailure } => {
  const res = compileHooksForWorkspaceFile(entryPath, filesByPath, context, moduleAliases);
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

export const MAX_WORKSPACE_FILES = 512;
export const MAX_STD_FILES = 1024;
export const MAX_WORKSPACE_SOURCE_BYTES = 8 * 1024 * 1024;

export const assertSourceBudget = (
  files: readonly DirectoryFile[],
  bundledLibraries?: ReadonlyMap<string, string>,
): ((bundledSource: string) => void) => {
  const fail = (): never => {
    throw new SourceFailureError([
      {
        code: 'source.budget',
        file: '.ashfoxworkspace',
        message: 'Workspace source budget exceeded',
      },
    ]);
  };
  if (files.length > MAX_WORKSPACE_FILES + MAX_STD_FILES) fail();
  const remainingFiles = { workspace: MAX_WORKSPACE_FILES, stdlib: MAX_STD_FILES };
  let remainingBytes = MAX_WORKSPACE_SOURCE_BYTES;
  const consume = (source: string, budget: 'workspace' | 'stdlib') => {
    if (remainingFiles[budget] === 0) fail();
    const bytes = utf8ContractByteLength(source, remainingBytes);
    if (bytes > remainingBytes) fail();
    remainingFiles[budget] -= 1;
    remainingBytes -= bytes;
  };
  for (const file of files) {
    const spec = virtualLibrarySpecifierFromPath(file.path);
    const bundled = spec === null ? undefined : bundledLibraries?.get(spec);
    consume(file.source, file.source === bundled ? 'stdlib' : 'workspace');
  }
  return (bundledSource) => consume(bundledSource, 'stdlib');
};

export const declaredFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  bundledLibraries: ReadonlyMap<string, string> | undefined = virtualLibraries,
): FilesByPath => {
  const consumeBundled = assertSourceBudget(files, bundledLibraries);
  const effectiveFiles = mergeVirtualLibraryFiles(files, virtualLibraries, (path, source) => {
    consumeBundled(source);
    return { path, source };
  });
  const declared = new Set(
    config.packages.flatMap((p) =>
      [...p.manifest.entries, ...p.manifest.modules].map((e) => joinPackagePath(p.root, e.path)),
    ),
  );
  const seen = new Set<string>();
  const filesByPath = new Map<string, DirectoryFile>();
  for (const f of effectiveFiles) {
    const folded = f.path.toLowerCase();
    const accepted =
      isSourcePath(f.path) &&
      !seen.has(folded) &&
      (isStdLibraryLogicalPath(f.path) ||
        (declared.has(f.path) && isDirectorySource(config, f.path)));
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
  return filesByPath;
};
