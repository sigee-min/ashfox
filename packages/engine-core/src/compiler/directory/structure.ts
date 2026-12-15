import { createPropMeasure } from '../assets/assetProfile';
import { structureDefaults, INDEX_PATH, standardPath } from '../../project/stdlib/defaults';
import { virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { buildModuleAliasMap, collectHookModuleClosure } from './hooks';
import { createRecordScope } from '../../project/stdlib/records';
import { resolveStructureCatalog } from '../structure/tiles/catalog';
import { ImportDepth } from './importDepth';
import type { HookFloorFrame, HookRoomBounds, HooksDocument } from '../../hooks/contract';
import { compileHooksForWorkspaceFile } from '../../hooks/resolve';
import type { CompiledModel } from '../../model/compiled';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { lexProgramSource } from '../../project/program/syntax/lex';
import {
  parseStructureSource,
  StructureInputError,
  type StructureSourceUnit,
} from '../../project/structure';
import { countNonEmptySourceLines } from '../sourceLines';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  type StructureAuditEvaluator,
  type StructureProduct,
} from '../structure';
import {
  qualifyCustomAssetKey,
  type EvaluatedStructureResult,
  type StructureGrid,
} from '../structure/contract';
import { SourceFailureError } from '../../project/source/failure';
import type { CachedCustomModel, DirectoryWorkspaceCache } from './cache';
import { hookSourceFailure } from './hooks';
import {
  compileImportedModel,
  resolveStructureImportPath as relativePath,
} from './structureCustom';

interface StructureGraphState {
  readonly packages: DirectoryWorkspace['packages'];
  readonly filesByPath: ReadonlyMap<string, DirectoryFile>;
  readonly entryPath: string;
  readonly units: Map<string, StructureSourceUnit>;
  readonly parsedUnitCache: Map<string, StructureSourceUnit>;
  readonly topKinds: Map<string, string | undefined>;
  readonly assetUnits: Map<string, AssetSourceParseResult>;
  readonly depth: ImportDepth;
  readonly customModels: Record<string, CompiledModel>;
  readonly profiles: Map<string, CachedCustomModel['profile']>;
  readonly modelCache: Map<string, CachedCustomModel>;
  readonly customModelPaths: Set<string>;
}

const topKindOf = (
  state: StructureGraphState,
  filePath: string,
  source: string,
): string | undefined => {
  if (state.topKinds.has(filePath)) return state.topKinds.get(filePath);
  const kind = lexProgramSource(source).tokens[2]?.value;
  state.topKinds.set(filePath, kind);
  return kind;
};

const parseStructureCached = (
  state: StructureGraphState,
  filePath: string,
  source: string,
): StructureSourceUnit => {
  const cached = state.parsedUnitCache.get(filePath);
  if (cached) return cached;
  const parsed = parseStructureSource(source, filePath);
  // Structure defaults are record namespaces. Only the catalog follows their imports.
  const index = state.filesByPath.get(INDEX_PATH);
  const unit =
    index && filePath === standardPath(() => index.source, 'structure_surfaces')
      ? { ...parsed, imports: [] }
      : parsed;
  state.parsedUnitCache.set(filePath, unit);
  return unit;
};

const visitStructureUnit = (
  state: StructureGraphState,
  filePath: string,
  alias?: string,
  ownerPath?: string,
): void => {
  const file = state.filesByPath.get(filePath);
  if (!file) throw new Error(`Missing or ignored source: ${filePath}`);
  if (topKindOf(state, filePath, file.source) === 'model') {
    if (!alias || !ownerPath || filePath === state.entryPath)
      throw new Error(`Unexpected model entry: ${filePath}`);
    const key = qualifyCustomAssetKey(ownerPath, alias);
    const { model, profile } = compileImportedModel(
      filePath,
      state.packages,
      (path) => state.filesByPath.get(path)?.source,
      state.modelCache,
      state.customModelPaths,
      state.assetUnits,
    );
    state.customModels[key] = model;
    state.profiles.set(key, profile);
    return;
  }
  state.depth.visit(filePath, () => {
    const unit = parseStructureCached(state, filePath, file.source);
    if (filePath !== state.entryPath && unit.kind !== 'module') {
      throw new Error(`Structure import must refer to a module or asset: ${filePath}`);
    }
    state.units.set(filePath, unit);
    for (const dep of unit.imports) {
      visitStructureUnit(
        state,
        relativePath(filePath, dep, state.filesByPath),
        dep.alias,
        filePath,
      );
    }
  });
};

const resolveDirectoryStructureHooks = (
  entryPath: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  grid: StructureGrid,
  onPaths: (paths: readonly string[]) => void,
): HooksDocument => {
  const floors: Record<string, HookFloorFrame> = {};
  for (const fl of grid.floors) floors[fl.name] = { id: fl.name, y: fl.y, height: fl.height };
  const rooms: Record<string, HookRoomBounds> = {};
  for (const r of grid.rooms) rooms[r.name] = { id: r.name, min: r.from, max: r.to };
  const res = compileHooksForWorkspaceFile(entryPath, filesByPath, {
    floors,
    rooms,
  });
  if (!res.ok) {
    throw new SourceFailureError(
      res.diagnostics.filter((d) => d.severity === 'error').map(hookSourceFailure),
    );
  }
  onPaths([...res.referencedPaths]);
  return res.document;
};

const assertModularStructureEntry = (
  entryPath: string,
  source: string,
  rootUnit: StructureSourceUnit,
): void => {
  if (rootUnit.imports.length > 0 || rootUnit.prefabs.length < 3) return;
  const nonEmpty = countNonEmptySourceLines(source);
  if (nonEmpty > 140) {
    throw new StructureInputError({
      code: 'structure.monolithic-entry',
      file: entryPath,
      pointer: 'build',
      expected: 'modular imports or fewer inline prefabs',
      actual: `${rootUnit.prefabs.length} inline prefabs across ${nonEmpty} non-empty lines`,
    });
  }
};

interface DirectoryStructureResult {
  readonly structure: StructureProduct;
  /** Own `export design` variants keyed by design name (declaration order); empty without designs. */
  readonly variants: Readonly<Record<string, StructureProduct>>;
  readonly rootUnit: StructureSourceUnit;
  readonly structurePaths: readonly string[];
  readonly customPaths: readonly string[];
}

const createStructureGraphState = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
): StructureGraphState => ({
  filesByPath,
  packages,
  entryPath,
  units: new Map(),
  parsedUnitCache: cache?.structureUnits ?? new Map(),
  topKinds: cache?.topKinds ?? new Map(),
  assetUnits: cache?.assetUnits ?? new Map(),
  depth: new ImportDepth(
    (path) => new Error(`Structure import cycle: ${path}`),
    (_path, limit) => new Error(`Structure import depth exceeds ${limit}`),
  ),
  customModels: {},
  profiles: new Map(),
  modelCache: cache?.customModels ?? new Map(),
  customModelPaths: new Set(),
});

const structureCatalog = (state: StructureGraphState, cache?: DirectoryWorkspaceCache) => {
  const { entryPath, filesByPath, packages } = state;
  const index = filesByPath.get(INDEX_PATH);
  const defaults = index ? structureDefaults(index.source).map(virtualLibraryLogicalPath) : [];
  const paths = collectHookModuleClosure(
    [entryPath, ...defaults],
    filesByPath,
    buildModuleAliasMap({ packages }),
  );
  return resolveStructureCatalog(
    createRecordScope(
      paths,
      (path) => filesByPath.get(path)?.source,
      undefined,
      cache?.recordModules,
    ).records,
  );
};
export const compileDirectoryStructure = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  evaluateAudit: StructureAuditEvaluator,
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
  profileId = entryPath,
): DirectoryStructureResult => {
  const evaluatedGrids: Map<string, EvaluatedStructureResult> | undefined = cache?.evaluatedGrids;
  const state = createStructureGraphState(filesByPath, entryPath, packages, cache);
  visitStructureUnit(state, entryPath);
  const rootUnit = state.units.get(entryPath)!;
  assertModularStructureEntry(entryPath, filesByPath.get(entryPath)!.source, rootUnit);
  let hookPaths: readonly string[] = [];
  const resolveHooks = (grid: StructureGrid): HooksDocument =>
    resolveDirectoryStructureHooks(entryPath, filesByPath, grid, (paths) => {
      hookPaths = paths;
    });
  const { units, customModels } = state;
  const catalog = { ...structureCatalog(state, cache), profiles: state.profiles };
  const measureProp = cache?.measureProp ?? createPropMeasure();
  const structure = compileStructureUnits(
    catalog,
    entryPath,
    units,
    customModels,
    relativePath,
    evaluateAudit,
    evaluatedGrids,
    resolveHooks,
    cache?.tileTextures,
    profileId,
    measureProp,
  );
  const variants = Object.fromEntries(
    compileStructureDesignVariants(
      catalog,
      entryPath,
      units,
      customModels,
      relativePath,
      evaluateAudit,
      resolveHooks,
      cache?.tileTextures,
      profileId,
      measureProp,
    ),
  );
  const hookSet = hookPaths.filter((p) => !state.customModelPaths.has(p));
  return {
    structure,
    variants,
    rootUnit,
    structurePaths: [...new Set([...state.units.keys(), ...hookSet])],
    customPaths: [...state.customModelPaths],
  };
};
