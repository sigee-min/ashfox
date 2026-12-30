import { canonicalJsonString } from '../../canonicalJson';
import { parseHooksSource } from '../../hooks/parse';
import type {
  HookAnchorPlacement,
  HookFloorFrame,
  HookRoomBounds,
  HooksDocument,
} from '../../hooks/contract';
import { buildHooksBoneContext, compileHooksForWorkspaceFile } from '../../hooks/resolve';
import { measureFurniture } from '../structure/interior/opening';
import { deepFreeze } from '../../immutable';
import type { CompiledModel } from '../../model/compiled';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { selectCustomEntry, workspaceManifest } from '../../project/directory/slice';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { parseAssetSource } from '../../project/program/asset/parse';
import type { SourceImport } from '../../project/program/syntax/blockAst';
import {
  readProvenanceEntry,
  sourcesMatch,
  writeProvenanceEntry,
} from '../../project/source/cache';
import {
  parseFailureError,
  SourceFailureError,
  workspaceFailures,
} from '../../project/source/failure';
import {
  defaultPaths,
  sourceReader,
  optionalDefault,
  capabilityPath,
} from '../../project/stdlib/defaults';
import { createRecordScope } from '../../project/stdlib/records';
import {
  parseStructureSource,
  StructureInputError,
  type StructureSourceUnit,
} from '../../project/structure';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import {
  assetProfileId,
  buildAssetProfile,
  createPropMeasure,
  FootprintBudget,
} from '../assets/assetProfile';
import { prepareCompilationSnapshot } from '../../project/workspace/graph';
import { compileAssetWorkspaceEntryFromSnapshot } from '../program/asset/compile';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  type StructureAuditEvaluator,
  type StructureProduct,
} from '../structure';
import { qualifyCustomAssetKey, type StructureGrid } from '../structure/contract';
import { resolveStructureCatalog } from '../structure/tiles';
import { assetImportResolver, ImportDepth } from './imports';
import type { ModelCompileProduct } from './models';
import {
  collectHookModuleClosure,
  countNonEmptySourceLines,
  hookSourceFailure,
  readTopKind,
  readUnit,
  resolveCachedImport,
  resolveDirectoryHooks,
  type CachedCustomModel,
  type FilesByPath,
  type StructureCache,
} from './units';

const importPath = assetImportResolver('structure.import', StructureInputError);

const packagesKeyCache = new WeakMap<DirectoryWorkspace['packages'], string>();

const compileImportedModel = (
  modelPath: string,
  packages: DirectoryWorkspace['packages'],
  readSource: (path: string) => string | undefined,
  cache: Map<string, CachedCustomModel>,
  touched: Set<string>,
  assetUnits?: Map<string, AssetSourceParseResult>,
): CachedCustomModel => {
  let packagesKey = packagesKeyCache.get(packages);
  if (packagesKey === undefined) {
    packagesKey = canonicalJsonString(packages);
    packagesKeyCache.set(packages, packagesKey);
  }
  const cached = readProvenanceEntry<
    CachedCustomModel,
    { readonly packagesKey: string; readonly sources: ReadonlyMap<string, string | undefined> }
  >(
    cache,
    modelPath,
    (proof) => proof.packagesKey === packagesKey && sourcesMatch(proof.sources, readSource),
  );
  if (cached.hit) {
    for (const p of cached.value.closurePaths) touched.add(p);
    return cached.value;
  }
  const closure = new Map<string, DirectoryFile>();
  const stack = [modelPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (closure.has(cur)) continue;
    const source = readSource(cur);
    if (source === undefined) throw new Error(`Missing custom model source: ${cur}`);
    const parsed = readUnit(assetUnits, parseAssetSource, source, cur);
    if (!parsed.unit || parsed.diagnostics.length > 0)
      throw parseFailureError(cur, parsed.diagnostics);
    closure.set(cur, { path: cur, source });
    for (const imp of parsed.unit.imports) {
      const target = resolveCachedImport(packages, cur, imp.path);
      if (target && !closure.has(target)) stack.push(target);
    }
  }
  const closurePaths = Object.freeze([...closure.keys()]);
  for (const p of closurePaths) touched.add(p);
  const entryUnit = readUnit(
    assetUnits,
    parseAssetSource,
    closure.get(modelPath)!.source,
    modelPath,
  ).unit!;
  const selected = selectCustomEntry(packages, modelPath, entryUnit.id, closurePaths);
  const entry = { packageName: selected.packageName, entryName: selected.entryName };
  const snapshot = prepareCompilationSnapshot(
    { manifest: workspaceManifest(selected.packages), files: [...closure.values()] },
    {},
    (source, path) => readUnit(assetUnits, parseAssetSource, source, path),
  );
  if (!snapshot.ok)
    throw new SourceFailureError(workspaceFailures(snapshot.diagnostics, modelPath));
  const compiled = compileAssetWorkspaceEntryFromSnapshot(snapshot.value, entry);
  if (!compiled.ok)
    throw new SourceFailureError(workspaceFailures(compiled.diagnostics, modelPath));
  if (entryUnit.kind !== 'asset') throw new Error('Expected model entry: ' + modelPath);
  const resolved = resolveDirectoryHooks(
    modelPath,
    closure,
    undefined,
    buildHooksBoneContext(compiled.model),
    packages,
  );
  if (resolved.failure) throw new SourceFailureError(resolved.failure.diagnostics);
  const { parts, furniture, collisionBoxes } = measureFurniture(compiled.model);
  const profile = buildAssetProfile(
    assetProfileId(entry),
    entryUnit.traits,
    {
      kind: 'model',
      file: modelPath,
      parts,
      budget: new FootprintBudget(),
    },
    resolved.hooks,
  );
  return writeProvenanceEntry(
    cache,
    modelPath,
    Object.freeze({
      model: compiled.model,
      profile: deepFreeze({ ...profile, furniture, collisionBoxes }),
      closurePaths,
    }),
    { packagesKey, sources: new Map(closurePaths.map((p) => [p, closure.get(p)!.source])) },
  );
};

const furnitureModelFromProduct = (product: ModelCompileProduct): CachedCustomModel => {
  const { furniture, collisionBoxes } = measureFurniture(product.model);
  const sockets = product.assetProfile.sockets.filter(
    (s) => s.schema !== 'rig.anchor' && s.schema !== 'rig.socket',
  );
  return Object.freeze({
    model: product.model,
    profile: deepFreeze({ ...product.assetProfile, sockets, furniture, collisionBoxes }),
    closurePaths: Object.freeze([product.sourcePath]),
  });
};

const collectStructureGraph = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  packages: DirectoryWorkspace['packages'],
  cache?: Partial<
    Pick<StructureCache, 'structureUnits' | 'topKinds' | 'assetUnits' | 'customModels'>
  >,
  loadModel?: (path: string) => ModelCompileProduct | undefined,
) => {
  const units = new Map<string, StructureSourceUnit>();
  const customModels: Record<string, CompiledModel> = {};
  const profiles = new Map<string, CachedCustomModel['profile']>();
  const modelSources: Record<string, string> = {};
  const modelCache = cache?.customModels ?? new Map<string, CachedCustomModel>();
  const customModelPaths = new Set<string>();
  const depth = new ImportDepth(
    (path) => new Error(`Structure import cycle: ${path}`),
    (_path, limit) => new Error(`Structure import depth exceeds ${limit}`),
  );
  const visitUnit = (filePath: string, unit: StructureSourceUnit): void => {
    depth.visit(filePath, () => {
      if (filePath !== entryPath && unit.kind !== 'module') {
        throw new Error(`Structure import must refer to a module or asset: ${filePath}`);
      }
      units.set(filePath, unit);
      for (const dep of unit.imports) {
        visitPath(
          resolveCachedImport(packages, filePath, dep.path) ?? importPath(filePath, dep),
          dep,
          filePath,
        );
      }
    });
  };
  const visitPath = (filePath: string, imp?: SourceImport, ownerPath?: string): void => {
    const source = readSource(filePath);
    if (source === undefined) {
      if (!ownerPath || !imp) throw new Error(`Missing or ignored source: ${filePath}`);
      throw new StructureInputError({
        code: 'structure.import',
        file: ownerPath,
        pointer: 'import',
        expected: 'existing module file',
        actual: `Missing or ignored source: ${filePath}`,
        span: imp.pathSpan,
      });
    }
    if (readTopKind(filePath, source, cache?.topKinds) === 'model') {
      if (!imp || !ownerPath || filePath === entryPath) {
        throw new Error(`Unexpected model entry: ${filePath}`);
      }
      const key = qualifyCustomAssetKey(ownerPath, imp.alias);
      const shared = loadModel?.(filePath);
      const { model, profile, closurePaths } = shared
        ? furnitureModelFromProduct(shared)
        : compileImportedModel(
            filePath,
            packages,
            readSource,
            modelCache,
            customModelPaths,
            cache?.assetUnits,
          );
      for (const p of closurePaths) customModelPaths.add(p);
      customModels[key] = model;
      profiles.set(key, profile);
      modelSources[key] = filePath;
      return;
    }
    const unit =
      units.get(filePath) ??
      readUnit(
        cache?.structureUnits,
        (src, path) => {
          const parsed = parseStructureSource(src, path);
          return path === optionalDefault(packages, 'structure_surfaces', entryPath)
            ? { ...parsed, imports: [] }
            : parsed;
        },
        source,
        filePath,
      );
    visitUnit(filePath, unit);
  };
  visitPath(entryPath);
  return { units, customModels, profiles, customModelPaths, modelSources };
};

export const compileDirectoryStructure = (
  filesByPath: FilesByPath,
  entryPath: string,
  evaluateAudit: StructureAuditEvaluator,
  packages: DirectoryWorkspace['packages'],
  cache?: StructureCache,
  profileId = entryPath,
  blockSettings: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  signal?: AbortSignal,
  loadModel?: (path: string) => ModelCompileProduct | undefined,
) => {
  const { units, customModels, profiles, customModelPaths, modelSources } = collectStructureGraph(
    entryPath,
    (path) => filesByPath.get(path)?.source,
    packages,
    cache,
    loadModel,
  );
  const rootUnit = units.get(entryPath)!;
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
  const resolveHooks = (
    grid: StructureGrid,
    placedAnchors: readonly HookAnchorPlacement[],
  ): HooksDocument => {
    const floors: Record<string, HookFloorFrame> = {};
    for (const fl of grid.floors) floors[fl.name] = { id: fl.name, y: fl.y, height: fl.height };
    const rooms: Record<string, HookRoomBounds> = {};
    for (const r of grid.rooms) rooms[r.name] = { id: r.name, min: r.from, max: r.to };
    const res = compileHooksForWorkspaceFile(
      entryPath,
      filesByPath,
      { floors, rooms, placedAnchors },
      packages,
      (file) =>
        units.get(file.path)?.hooks ??
        parseHooksSource(file.source, file.path, { allowHostStatements: true }),
    );
    if (!res.ok) {
      throw new SourceFailureError(
        res.diagnostics.filter((d) => d.severity === 'error').map(hookSourceFailure),
      );
    }
    hookPaths = [...res.referencedPaths];
    return res.document;
  };
  const defaults = defaultPaths(packages, 'structure', entryPath);
  const catPaths = collectHookModuleClosure([entryPath, ...defaults], filesByPath, packages);
  const { records } = createRecordScope(
    catPaths,
    sourceReader(filesByPath, packages),
    undefined,
    cache?.recordModules,
    units,
  );
  if (!records.all('block').length) capabilityPath({ packages }, 'structure_surfaces', entryPath);
  const catalog = {
    ...resolveStructureCatalog(records),
    profiles,
  };
  const measureProp = cache?.measureProp ?? createPropMeasure();
  const resolveStructureImportPath = (owner: string, dep: SourceImport | string) =>
    resolveCachedImport(packages, owner, typeof dep === 'string' ? dep : dep.path) ??
    importPath(owner, dep);
  const structure: StructureProduct = compileStructureUnits(
    catalog,
    entryPath,
    units,
    customModels,
    resolveStructureImportPath,
    evaluateAudit,
    cache?.evaluatedGrids,
    resolveHooks,
    cache?.tileTextures,
    profileId,
    measureProp,
    blockSettings,
    signal,
  );
  const variants: Readonly<Record<string, StructureProduct>> = Object.fromEntries(
    compileStructureDesignVariants(
      catalog,
      entryPath,
      units,
      customModels,
      resolveStructureImportPath,
      evaluateAudit,
      resolveHooks,
      cache?.tileTextures,
      profileId,
      measureProp,
      blockSettings,
      signal,
    ),
  );
  const hookSet = hookPaths.filter((p) => !customModelPaths.has(p));
  return {
    structure,
    variants,
    rootUnit,
    structurePaths: [...new Set([...units.keys(), ...hookSet])],
    customPaths: [...customModelPaths],
    /** The file of each model the structure places, by its asset key. */
    modelSources,
  };
};
