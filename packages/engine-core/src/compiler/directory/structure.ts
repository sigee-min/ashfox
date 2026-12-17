import type { HookFloorFrame, HookRoomBounds, HooksDocument } from '../../hooks/contract';
import { buildHooksBoneContext, compileHooksForWorkspaceFile } from '../../hooks/resolve';
import { measureModelParts } from '../../model/collider';
import type { CompiledModel } from '../../model/compiled';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import {
  selectCustomEntry,
  withStandardAssets,
  workspaceManifest,
} from '../../project/directory/slice';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { parseAssetSource } from '../../project/program/asset/parse';
import { programTopKind } from '../../project/program/syntax/lex';
import {
  parseFailureError,
  SourceFailureError,
  workspaceFailures,
} from '../../project/source/failure';
import { INDEX_PATH, standardPath, structureDefaults } from '../../project/stdlib/defaults';
import { createRecordScope } from '../../project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import {
  parseStructureSource,
  StructureInputError,
  type StructureSourceUnit,
} from '../../project/structure';
import {
  assetProfileId,
  buildAssetProfile,
  createPropMeasure,
  FootprintBudget,
} from '../assets/assetProfile';
import { compileAssetWorkspaceEntry } from '../program/asset/compile';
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
import { resolveStructureCatalog } from '../structure/tiles/catalog';
import { assetImportResolver, ImportDepth } from './imports';
import {
  buildModuleAliasMap,
  collectHookModuleClosure,
  hookSourceFailure,
  readUnit,
  resolveDirectoryHooks,
  type CachedCustomModel,
  type DirectoryWorkspaceCache,
  type FilesByPath,
} from './workspace';

export const resolveStructureImportPath = assetImportResolver(
  'structure.import',
  StructureInputError,
);

const collectModelClosure = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  collected: Map<string, DirectoryFile>,
  packages: DirectoryWorkspace['packages'],
  assetUnits?: Map<string, AssetSourceParseResult>,
): void => {
  if (collected.has(entryPath)) return;
  const source = readSource(entryPath);
  if (source === undefined) throw new Error(`Missing custom model source: ${entryPath}`);
  const parsed = readUnit(assetUnits, parseAssetSource, source, entryPath);
  if (!parsed.unit || parsed.diagnostics.length > 0) {
    throw parseFailureError(entryPath, parsed.diagnostics);
  }
  collected.set(entryPath, { path: entryPath, source });
  for (const imp of parsed.unit.imports) {
    const target = resolveWorkspaceImport(packages, entryPath, imp.path, true);
    if (target) collectModelClosure(target, readSource, collected, packages, assetUnits);
  }
};

export const compileImportedModel = (
  modelPath: string,
  packages: DirectoryWorkspace['packages'],
  readSource: (path: string) => string | undefined,
  cache: Map<string, CachedCustomModel>,
  touched: Set<string>,
  assetUnits?: Map<string, AssetSourceParseResult>,
): CachedCustomModel => {
  const cached = cache.get(modelPath);
  if (cached) {
    for (const p of cached.closurePaths) touched.add(p);
    return cached;
  }
  const closure = new Map<string, DirectoryFile>();
  collectModelClosure(modelPath, readSource, closure, packages, assetUnits);
  const closurePaths = Object.freeze([...closure.keys()]);
  for (const p of closurePaths) touched.add(p);
  const entryUnit = readUnit(
    assetUnits,
    parseAssetSource,
    closure.get(modelPath)!.source,
    modelPath,
  ).unit!;
  const selected = selectCustomEntry(
    withStandardAssets(packages, closurePaths),
    modelPath,
    entryUnit.id,
    closurePaths,
  );
  const entry = {
    packageName: selected.packageName,
    entryName: selected.entryName,
  };
  const compiled = compileAssetWorkspaceEntry(
    {
      manifest: workspaceManifest(selected.packages),
      files: [...closure.values()],
    },
    entry,
  );
  if (!compiled.ok) {
    throw new SourceFailureError(workspaceFailures(compiled.diagnostics, modelPath));
  }
  if (entryUnit.kind !== 'asset') throw new Error('Expected model entry: ' + modelPath);
  const { model } = compiled;
  const resolved = resolveDirectoryHooks(
    modelPath,
    closure,
    undefined,
    buildHooksBoneContext(model.scene.nodes),
    buildModuleAliasMap({ packages }),
  );
  if (resolved.failure) throw new SourceFailureError(resolved.failure.diagnostics);
  const profile = buildAssetProfile(
    assetProfileId(entry),
    entryUnit.traits,
    {
      kind: 'model',
      file: modelPath,
      parts: measureModelParts(model.scene),
      budget: new FootprintBudget(),
    },
    resolved.hooks,
  );
  const result = Object.freeze({ model, profile, closurePaths });
  cache.set(modelPath, result);
  return result;
};

interface StructureGraphState {
  readonly packages: DirectoryWorkspace['packages'];
  readonly filesByPath: FilesByPath;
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

const parseStructureCached = (
  state: StructureGraphState,
  filePath: string,
  source: string,
): StructureSourceUnit => {
  let unit = state.parsedUnitCache.get(filePath);
  if (!unit) {
    const parsed = parseStructureSource(source, filePath);
    const index = state.filesByPath.get(INDEX_PATH);
    unit =
      index && filePath === standardPath(() => index.source, 'structure_surfaces')
        ? { ...parsed, imports: [] }
        : parsed;
    state.parsedUnitCache.set(filePath, unit);
  }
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
  const topKind = state.topKinds.has(filePath)
    ? state.topKinds.get(filePath)
    : (() => {
        const k = programTopKind(file.source);
        state.topKinds.set(filePath, k);
        return k;
      })();
  if (topKind === 'model') {
    if (!alias || !ownerPath || filePath === state.entryPath) {
      throw new Error(`Unexpected model entry: ${filePath}`);
    }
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
        resolveStructureImportPath(filePath, dep, state.filesByPath),
        dep.alias,
        filePath,
      );
    }
  });
};

const resolveDirectoryStructureHooks = (
  entryPath: string,
  filesByPath: FilesByPath,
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

export const compileDirectoryStructure = (
  filesByPath: FilesByPath,
  entryPath: string,
  evaluateAudit: StructureAuditEvaluator,
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
  profileId = entryPath,
) => {
  const evaluatedGrids: Map<string, EvaluatedStructureResult> | undefined = cache?.evaluatedGrids;
  const state: StructureGraphState = {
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
  };
  visitStructureUnit(state, entryPath);
  const rootUnit = state.units.get(entryPath)!;
  if (rootUnit.imports.length === 0 && rootUnit.prefabs.length >= 3) {
    const nonEmpty = countNonEmptySourceLines(filesByPath.get(entryPath)!.source);
    if (nonEmpty > 140) {
      throw new StructureInputError({
        code: 'structure.monolithic-entry',
        file: entryPath,
        pointer: 'build',
        expected: 'modular imports or fewer inline prefabs',
        actual: `${rootUnit.prefabs.length} inline prefabs across ${nonEmpty} non-empty lines`,
      });
    }
  }
  let hookPaths: readonly string[] = [];
  const resolveHooks = (grid: StructureGrid): HooksDocument =>
    resolveDirectoryStructureHooks(entryPath, filesByPath, grid, (paths) => {
      hookPaths = paths;
    });
  const index = filesByPath.get(INDEX_PATH);
  const defaults = index ? structureDefaults(index.source).map(virtualLibraryLogicalPath) : [];
  const catPaths = collectHookModuleClosure(
    [entryPath, ...defaults],
    filesByPath,
    buildModuleAliasMap({ packages }),
  );
  const catalog = {
    ...resolveStructureCatalog(
      createRecordScope(
        catPaths,
        (p) => filesByPath.get(p)?.source,
        undefined,
        cache?.recordModules,
      ).records,
    ),
    profiles: state.profiles,
  };
  const measureProp = cache?.measureProp ?? createPropMeasure();
  const structure: StructureProduct = compileStructureUnits(
    catalog,
    entryPath,
    state.units,
    state.customModels,
    resolveStructureImportPath,
    evaluateAudit,
    evaluatedGrids,
    resolveHooks,
    cache?.tileTextures,
    profileId,
    measureProp,
  );
  const variants: Readonly<Record<string, StructureProduct>> = Object.fromEntries(
    compileStructureDesignVariants(
      catalog,
      entryPath,
      state.units,
      state.customModels,
      resolveStructureImportPath,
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
