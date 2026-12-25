import { diagnosticDetails, compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import { parseAssetSource } from '../program/asset/parse';
import { defaultImports, INDEX_PATH } from '../stdlib/defaults';
import { implicitStdModules, virtualLibraryLogicalPath } from '../stdlib/resolve';
import type {
  AssetDeclaration,
  AssetImportDecl,
  AssetSourceParseResult,
  AssetSourceUnit,
} from '../program/asset/contract';

import {
  type AuthoredAssetWorkspace,
  type WorkspacePackage,
  type WorkspaceAbiExport,
  type WorkspaceFile,
  type WorkspaceParsedImport,
} from './contract';
import { errorDiagnostic, type SourceRef, type WorkspaceDiagnostic } from './diagnostic';
import type { NodeRef, PackageIndex } from './graph/contract';
import { resolveImport } from './graph/resolve';
import { type WorkspaceLimits } from './limits';
import type { PbrAssetMapRef } from './pbrAssets';

export interface ParsedState {
  readonly unit: AssetSourceUnit;
  readonly imports: readonly WorkspaceParsedImport[];
  readonly abi: readonly WorkspaceAbiExport[];
  readonly assetRefs: readonly PbrAssetMapRef[];
}

export type AssetSourceReader = (source: string, path: string) => AssetSourceParseResult;

/** Memoized parser boundary shared by selected and whole-workspace passes. */
export interface WorkspaceSourceParseCache {
  readonly readAsset: AssetSourceReader;
  readonly attempted: Set<string>;
  readonly states: Map<string, ParsedState>;
}

export interface ImportTraversal {
  readonly indexes: ReadonlyMap<string, PackageIndex>;
  readonly cache: WorkspaceSourceParseCache;
  readonly diagnostics: WorkspaceDiagnostic[];
  readonly limits: WorkspaceLimits;
  readonly visiting: Map<string, string>;
  edgeCount: number;
}

interface ImportValidationState extends ImportTraversal {
  readonly visited: Set<string>;
}

export const createWorkspaceSourceParseCache = (
  readAsset: AssetSourceReader = parseAssetSource,
): WorkspaceSourceParseCache => ({
  readAsset,
  attempted: new Set<string>(),
  states: new Map<string, ParsedState>(),
});

export const keyFor = (packageName: string, path: string): string => `${packageName}\u0000${path}`;
export const qualified = (packageName: string, path: string): string => `${packageName}:${path}`;
export const sourceKey = (ref: NodeRef): string => keyFor(ref.packageName, ref.path);

const sourceRefFor = (packageName: string, path: string, ref: SourceRef): SourceRef =>
  Object.freeze({ packageName, path, start: ref.start, end: ref.end });

const addDiagnostic = (
  diagnostics: WorkspaceDiagnostic[],
  limits: WorkspaceLimits,
  diagnostic: WorkspaceDiagnostic,
): boolean => {
  if (diagnostics.length >= limits.maxDiagnostics) return false;
  diagnostics.push(diagnostic);
  return true;
};

const sourcePath = (pkg: WorkspacePackage, relative: string): string =>
  pkg.root.length === 0 ? relative : `${pkg.root}/${relative}`;

/** Builds fast per-package lookup indexes for workspace graph resolution. */
export const makeIndexes = (
  workspace: AuthoredAssetWorkspace,
): ReadonlyMap<string, PackageIndex> => {
  const filesByPath = new Map(workspace.files.map((file) => [file.path, file]));
  const indexes = new Map<string, PackageIndex>();
  for (const pkg of workspace.manifest.packages) {
    const entries = pkg.manifest.entries.map(
      (entry) => [entry.name, sourcePath(pkg, entry.path)] as const,
    );
    const modules = pkg.manifest.modules.map((module) => ({
      subpath: module.subpath,
      path: sourcePath(pkg, module.path),
    }));
    indexes.set(pkg.name, {
      view: pkg,
      filesByPath,
      entriesByName: new Map(entries),
      modulesByPath: new Map(modules.map((module) => [module.path, module])),
      modulesBySubpath: new Map(modules.map((module) => [module.subpath, module])),
    });
  }
  return indexes;
};

const IGNORED_ABI_KEYS = new Set(['span', 'ref', 'path', 'source']);
const ABI_JSON_OPTIONS = { omitKeys: IGNORED_ABI_KEYS };

const declarationAbi = (declaration: AssetDeclaration): WorkspaceAbiExport => ({
  name: declaration.id,
  signature: canonicalJsonString(declaration, ABI_JSON_OPTIONS),
});

const buildParsedImports = (
  packageName: string,
  path: string,
  unit: AssetSourceUnit,
): readonly WorkspaceParsedImport[] =>
  Object.freeze(
    unit.imports.map((item: AssetImportDecl) => ({
      packageName,
      path,
      specifier: item.path,
      alias: item.alias,
      source: sourceRefFor(packageName, path, {
        packageName,
        path,
        start: item.ref.span.start,
        end: item.ref.span.end,
      }),
    })),
  );

/**
 * Directory model workspaces include an implicit camera module. Lower-level model
 * workspaces without a virtual library still compile the geometry alone.
 * These dependencies have no lexical import alias.
 */
const implicitEntryImports = (
  ref: NodeRef,
  unit: AssetSourceUnit,
  indexes: ReadonlyMap<string, PackageIndex>,
): readonly WorkspaceParsedImport[] => {
  if (unit.kind !== 'asset') return [];
  const std = indexes.get('std');
  const index = std?.filesByPath.get(INDEX_PATH);
  return [...implicitStdModules('model'), ...(index ? defaultImports(index.source, 'model') : [])]
    .filter((specifier) => std?.modulesByPath.has(virtualLibraryLogicalPath(specifier)))
    .map((specifier) => ({
      packageName: ref.packageName,
      path: ref.path,
      specifier,
      alias: null,
      source: sourceRefFor(ref.packageName, ref.path, {
        packageName: ref.packageName,
        path: ref.path,
        start: unit.span.start,
        end: unit.span.end,
      }),
    }));
};

const convertParserDiagnostic = (
  packageName: string,
  path: string,
  diagnostic: AssetSourceParseResult['diagnostics'][number],
): WorkspaceDiagnostic =>
  Object.freeze({
    ...diagnosticDetails(diagnostic),
    ...errorDiagnostic(
      `workspace.source.${diagnostic.code.replace(/^asset\./u, '')}`,
      diagnostic.message,
      sourceRefFor(packageName, path, {
        packageName,
        path,
        start: diagnostic.span.start,
        end: diagnostic.span.end,
      }),
      undefined,
      diagnostic.hint,
    ),
  });

const PBR_MAP_FIELDS = ['albedo', 'normal', 'height', 'orm'] as const;

const extractPbrAssetRefs = (
  packageName: string,
  path: string,
  unit: AssetSourceUnit,
): readonly PbrAssetMapRef[] => {
  const refs: PbrAssetMapRef[] = [];
  for (const decl of unit.declarations) {
    if (decl.kind !== 'design' || decl.typedDesign?.schema !== 'surface_texture') continue;
    const val = decl.typedDesign.value as {
      readonly source?: string;
      readonly maps?: Readonly<Record<string, unknown>>;
    };
    if (val.source !== 'pbr_maps' || !val.maps) continue;
    const ref = sourceRefFor(packageName, path, {
      packageName,
      path,
      start: decl.span.start,
      end: decl.span.end,
    });
    for (const field of PBR_MAP_FIELDS) {
      const target = val.maps[field];
      if (typeof target === 'string') {
        refs.push(
          Object.freeze({
            field,
            path: target,
            ownerFile: path,
            textureId: decl.id,
            source: ref,
          }),
        );
      }
    }
  }
  return Object.freeze(refs);
};

const parseSource = (
  packageName: string,
  path: string,
  expectedKind: AssetSourceUnit['kind'],
  source: string,
  diagnostics: WorkspaceDiagnostic[],
  limits: WorkspaceLimits,
  readAsset: AssetSourceReader,
): ParsedState | undefined => {
  const parsed = readAsset(source, path);
  for (const diagnostic of parsed.diagnostics) {
    if (
      !addDiagnostic(diagnostics, limits, convertParserDiagnostic(packageName, path, diagnostic))
    ) {
      return undefined;
    }
  }
  if (parsed.unit === null) return undefined;
  if (parsed.unit.kind !== expectedKind) {
    addDiagnostic(
      diagnostics,
      limits,
      errorDiagnostic(
        'workspace.source.unit_kind',
        `Source ${path} must declare a ${expectedKind} unit.`,
        sourceRefFor(packageName, path, {
          packageName,
          path,
          start: parsed.unit.span.start,
          end: parsed.unit.span.end,
        }),
      ),
    );
    return undefined;
  }
  // Index imports are namespace exports, consumed by implicitEntryImports.
  // They are not lexical imports of the model language.
  const unit =
    path === INDEX_PATH
      ? Object.freeze({ ...parsed.unit, imports: Object.freeze([]) })
      : parsed.unit;
  return Object.freeze({
    unit,
    imports: buildParsedImports(packageName, path, unit),
    abi:
      expectedKind === 'module'
        ? Object.freeze(unit.declarations.filter((d) => d.exported).map(declarationAbi))
        : [],
    assetRefs: extractPbrAssetRefs(packageName, path, unit),
  });
};

export const parseWorkspaceSource = (
  indexes: ReadonlyMap<string, PackageIndex>,
  ref: NodeRef,
  cache: WorkspaceSourceParseCache,
  diagnostics: WorkspaceDiagnostic[],
  limits: WorkspaceLimits,
): ParsedState | undefined => {
  const key = sourceKey(ref);
  if (cache.attempted.has(key)) return cache.states.get(key);
  cache.attempted.add(key);
  const pkg = indexes.get(ref.packageName);
  const source = pkg?.filesByPath.get(ref.path);
  if (pkg === undefined || source === undefined) return undefined;
  const parsed = parseSource(
    pkg.view.name,
    ref.path,
    ref.kind === 'entry' ? 'asset' : 'module',
    source.source,
    diagnostics,
    limits,
    cache.readAsset,
  );
  if (parsed !== undefined) cache.states.set(key, parsed);
  return parsed;
};

export const parseWorkspaceSources = (
  indexes: ReadonlyMap<string, PackageIndex>,
  diagnostics: WorkspaceDiagnostic[],
  limits: WorkspaceLimits,
  cache: WorkspaceSourceParseCache,
): boolean => {
  for (const [packageName, pkg] of indexes) {
    for (const [name, path] of pkg.entriesByName) {
      parseWorkspaceSource(
        indexes,
        { kind: 'entry', name, path, packageName },
        cache,
        diagnostics,
        limits,
      );
      if (diagnostics.length >= limits.maxDiagnostics) return false;
    }
    for (const [name, { path }] of pkg.modulesBySubpath) {
      parseWorkspaceSource(
        indexes,
        { kind: 'module', name, path, packageName },
        cache,
        diagnostics,
        limits,
      );
      if (diagnostics.length >= limits.maxDiagnostics) return false;
    }
  }
  return true;
};

// The active DFS path already has insertion order and contains exactly the ancestors.
export const checkTraversalLimits = (
  state: ImportTraversal,
  ref: NodeRef,
  key: string,
  source?: SourceRef,
): boolean => {
  const { diagnostics, limits, visiting } = state;
  const tooDeep = visiting.size > limits.maxImportDepth;
  if (!tooDeep && !visiting.has(key)) return true;
  const chain = [...visiting.values(), qualified(ref.packageName, ref.path)];
  const diagnostic = tooDeep
    ? errorDiagnostic(
        'workspace.budget.import_depth',
        `Import depth exceeds ${limits.maxImportDepth}.`,
        source,
        chain,
      )
    : errorDiagnostic(
        'workspace.import.cycle',
        `Import cycle detected: ${chain.join(' -> ')}.`,
        source,
        chain,
      );
  addDiagnostic(diagnostics, limits, diagnostic);
  return false;
};

export const traversalSource = (
  state: ImportTraversal,
  ref: NodeRef,
  pkg: PackageIndex | undefined,
): WorkspaceFile | undefined => {
  const file = pkg?.filesByPath.get(ref.path);
  if (file) return file;
  addDiagnostic(
    state.diagnostics,
    state.limits,
    errorDiagnostic(
      'workspace.import.source_missing',
      `Imported source is unavailable: ${qualified(ref.packageName, ref.path)}.`,
    ),
  );
  return undefined;
};

export const orderedImports = (
  ref: NodeRef,
  parsed: ParsedState,
  indexes: ReadonlyMap<string, PackageIndex>,
) => {
  const records =
    ref.kind === 'entry'
      ? [...parsed.imports, ...implicitEntryImports(ref, parsed.unit, indexes)]
      : [...parsed.imports];
  return records.sort(
    (a, b) =>
      compareText(a.specifier, b.specifier) || a.source.start.offset - b.source.start.offset,
  );
};

export const resolveTraversalEdge = (
  state: ImportTraversal,
  ref: NodeRef,
  pkg: PackageIndex,
  record: WorkspaceParsedImport,
  aliases: Set<string>,
): NodeRef | undefined => {
  const { diagnostics, limits, indexes } = state;
  if (state.edgeCount >= limits.maxImportEdges) {
    addDiagnostic(
      diagnostics,
      limits,
      errorDiagnostic(
        'workspace.budget.import_edges',
        `Workspace import edges exceed ${limits.maxImportEdges}.`,
        record.source,
      ),
    );
    return undefined;
  }
  state.edgeCount += 1;
  if (record.alias === null ? ref.kind !== 'entry' : aliases.has(record.alias)) {
    addDiagnostic(
      diagnostics,
      limits,
      errorDiagnostic(
        'workspace.import.duplicate_alias',
        `Import alias is declared more than once in ${qualified(ref.packageName, ref.path)}.`,
        record.source,
      ),
    );
    return undefined;
  }
  if (record.alias !== null) aliases.add(record.alias);
  const target = resolveImport(ref, pkg, record, indexes);
  if ('severity' in target) {
    addDiagnostic(diagnostics, limits, target);
    return undefined;
  }
  return target;
};

const walkModuleImports = (
  state: ImportValidationState,
  ref: NodeRef,
  offendingSource?: SourceRef,
): boolean => {
  const { visited, visiting, cache, indexes } = state;
  const key = sourceKey(ref);
  if (visited.has(key)) return true;
  if (!checkTraversalLimits(state, ref, key, offendingSource)) return false;
  const pkg = indexes.get(ref.packageName);
  const source = traversalSource(state, ref, pkg);
  const parsed = cache.states.get(key);
  if (!pkg || !source || !parsed) {
    visited.add(key);
    return false;
  }
  visiting.set(key, qualified(ref.packageName, ref.path));
  const aliases = new Set<string>();
  let valid = true;
  for (const record of orderedImports(ref, parsed, indexes)) {
    const target = resolveTraversalEdge(state, ref, pkg, record, aliases);
    if (!target || !walkModuleImports(state, target, record.source)) {
      valid = false;
      break;
    }
  }
  visiting.delete(key);
  visited.add(key);
  return valid;
};

/** Resolves imports for all declared modules during whole-workspace validation. */
export const validateDeclaredModuleImports = (
  indexes: ReadonlyMap<string, PackageIndex>,
  cache: WorkspaceSourceParseCache,
  diagnostics: WorkspaceDiagnostic[],
  limits: WorkspaceLimits,
): void => {
  const state: ImportValidationState = {
    indexes,
    cache,
    diagnostics,
    limits,
    visited: new Set<string>(),
    visiting: new Map(),
    edgeCount: 0,
  };
  const refs: NodeRef[] = [];
  for (const pkg of indexes.values()) {
    for (const module of pkg.view.manifest.modules) {
      refs.push({
        kind: 'module',
        packageName: pkg.view.name,
        name: module.subpath,
        path: sourcePath(pkg.view, module.path),
      });
    }
  }
  refs.sort(
    (left, right) =>
      compareText(left.packageName, right.packageName) || compareText(left.path, right.path),
  );
  for (const ref of refs) {
    walkModuleImports(state, ref);
    if (diagnostics.length >= limits.maxDiagnostics) return;
  }
};
