import { compareText } from '@ashfox/internal-contracts';
import { worldModelBindings } from '../../../../../packages/library/sdk/spec/lifeModels';
import type { CompiledModel } from '../../model/compiled';
import { entryBucketViolation } from '../../project/directory/canonicalLayout';
import { joinPackagePath, workspaceEntryDeclarations } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { AssetDeclarations } from '../../project/directory/declarations';
import type { NativeSourceMetadata } from '../../project/directory/source';
import { withStandardAssets } from '../../project/directory/slice';
import { SourceFailureError } from '../../project/source/failure';
import { mergeVirtualLibraryFiles } from '../../project/stdlib/imports';
import {
  isStdAssetPath,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  resolveImportPath,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../project/stdlib/resolve';
import type { WorldSourceUnit } from '../../project/world';
import { failWorldImport } from '../../project/world/parseSpec';
import { validateEntryImports } from '../../project/world/validate';
import type { WorldProduct } from '../world';
import type { WorldCompileInputs } from '../world/compileCatalogs';
import { resolveNaturalPropAsset } from '../world/naturalCatalog';
import { streetwallSettlementName } from '../world/streetwallStage';
import { importedTreeSpecies, resolveTreeUse } from '../world/treeImports';
import { compileModels, type ModelCompileFailure, type ModelCompileProduct } from './models';
import {
  collectHookModuleClosure,
  inspectCachedSource,
  readTopKind,
  type DirectoryEntry,
  type DirectoryResources,
  type DirectoryWorkspaceCache,
  type EntryProductBase,
  type FilesByPath,
} from './workspace';

type AssetImport = WorldSourceUnit['entryImports'][number];
type PropModule = DirectoryEntry & { readonly relativePath: string };

export type WorldModels = Pick<WorldCompileInputs, 'models' | 'implicitModels' | 'profiles'>;

export interface WorldModelImports {
  readonly byProp: ReadonlyMap<string, string>;
  readonly byArchetype: ReadonlyMap<string, string>;
  readonly queryOnly: readonly AssetImport[];
}

export interface DirectoryWorldPlan {
  readonly dressingAssets: ReadonlySet<string>;
  readonly fixtures: WorldCompileInputs['ambient']['fixtures'];
  readonly ambience: WorldCompileInputs['ambience'];
  readonly previews?: AssetDeclarations;
  readonly unit: WorldSourceUnit;
  readonly build: (models?: WorldModels) => WorldProduct;
  readonly cameraViews: WorldProduct['cameraViews'];
  readonly paths: ReadonlySet<string>;
  readonly propModelSources: ReadonlyMap<string, string>;
}

export type PendingWorld = EntryProductBase & {
  readonly bindings?: WorldModels;
  readonly kind: 'world';
  readonly plan: DirectoryWorldPlan;
};

const modelAssetIds = (meta: NativeSourceMetadata): readonly string[] =>
  meta.variantIds ? [meta.id, ...meta.variantIds] : [meta.id];

const buildEffectiveStdLibrary = (
  filesByPath: FilesByPath,
  virtualLibraries?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> | undefined => {
  if (!virtualLibraries?.size) return undefined;
  let merged: Map<string, string> | undefined;
  for (const [path, file] of filesByPath) {
    const spec = virtualLibrarySpecifierFromPath(path);
    if (!spec || virtualLibraries.get(spec) === file.source) continue;
    merged ??= new Map(virtualLibraries);
    merged.set(spec, file.source);
  }
  return merged ?? virtualLibraries;
};

const createModelClosureReader = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  virtualLibraries?: ReadonlyMap<string, string>,
) => {
  const packages = withStandardAssets(config.packages, filesByPath.keys());
  let stdLib: ReadonlyMap<string, string> | undefined;
  return (path: string): ReadonlyMap<string, DirectoryFile> => {
    if (filesByPath.has(path)) {
      const closure = collectHookModuleClosure([path], filesByPath, packages);
      return new Map([...closure].map((file) => [file, filesByPath.get(file)!]));
    }
    const source = readStdSource(path, filesByPath, virtualLibraries);
    if (source === undefined) return new Map();
    stdLib ??= buildEffectiveStdLibrary(filesByPath, virtualLibraries);
    const resolved = mergeVirtualLibraryFiles([{ path, source }], stdLib, (p, s) => ({
      path: p,
      source: s,
    }));
    return new Map(resolved.map((file) => [file.path, file]));
  };
};

const readStdSource = (
  path: string,
  filesByPath: FilesByPath,
  virtualLibraries?: ReadonlyMap<string, string>,
): string | undefined => {
  const local = filesByPath.get(path);
  if (local) return local.source;
  const spec = virtualLibrarySpecifierFromPath(path);
  return spec ? virtualLibraries?.get(spec) : undefined;
};

const promotePropModule = (
  path: string,
  mod: PropModule | undefined,
  filesByPath: FilesByPath,
  resources: DirectoryResources,
): PropModule | undefined => {
  if (mod || !isStdAssetPath(path)) return mod;
  const stdSource = readStdSource(path, filesByPath, resources.virtualLibraries);
  if (stdSource === undefined) return undefined;
  return {
    entry: {
      packageName: 'std',
      entryName: inspectCachedSource(stdSource, path, resources.cache).id,
    },
    path,
    relativePath: path.slice('library/std/'.length),
  };
};

const createPropLoader = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  modules: ReadonlyMap<string, PropModule>,
  resources: DirectoryResources,
  products: readonly ModelCompileProduct[] = [],
  onDeps?: (deps: ReadonlyMap<string, DirectoryFile>) => void,
) => {
  const compiled = new Map<string, ModelCompileProduct[]>();
  const recorded = new Set<string>();
  const readClosure = createModelClosureReader(config, filesByPath, resources.virtualLibraries);
  for (const product of products) {
    const list = compiled.get(product.sourcePath) ?? [];
    list.push(product);
    compiled.set(product.sourcePath, list);
  }
  const recordClosure = (path: string): ReadonlyMap<string, DirectoryFile> => {
    const sources = readClosure(path);
    if (onDeps && !recorded.has(path)) {
      recorded.add(path);
      onDeps(sources);
    }
    return sources;
  };
  return (path: string): readonly ModelCompileProduct[] => {
    const hit = compiled.get(path);
    if (hit) {
      if (onDeps && !recorded.has(path)) recordClosure(path);
      return hit;
    }
    const mod = promotePropModule(path, modules.get(path), filesByPath, resources);
    if (!mod) return [];
    const privateProducts: ModelCompileProduct[] = [];
    const sources = recordClosure(path);
    const selectedPackages = withStandardAssets(config.packages, sources.keys());
    const promoted: DirectoryWorkspace = {
      ...config,
      packages: selectedPackages.map((pkg) =>
        pkg.name === mod.entry.packageName
          ? {
              ...pkg,
              manifest: {
                ...pkg.manifest,
                entries: [{ name: mod.entry.entryName, path: mod.relativePath }],
                modules: pkg.manifest.modules.filter((m) => m.path !== mod.relativePath),
              },
            }
          : pkg,
      ),
    };
    const failure = compileModels(
      promoted,
      [...sources.values()],
      sources,
      {
        products: privateProducts,
        nonModelPaths: new Set(sources.keys()),
        structureCustomPaths: new Set(),
        modelEntries: [mod],
      },
      resources,
    );
    if (failure) throw new SourceFailureError(failure.diagnostics);
    compiled.set(path, privateProducts);
    return privateProducts;
  };
};

const indexModelSource = (
  path: string,
  source: string,
  target: Map<string, Set<string>>,
  cache?: DirectoryWorkspaceCache,
): string | undefined => {
  if (readTopKind(path, source, cache?.topKinds) !== 'model') return undefined;
  const meta = inspectCachedSource(source, path, cache);
  for (const asset of modelAssetIds(meta)) {
    const paths = target.get(asset) ?? new Set<string>();
    paths.add(path);
    target.set(asset, paths);
  }
  return meta.id;
};

const collectStdProviders = (
  filesByPath: FilesByPath,
  virtualLibraries: ReadonlyMap<string, string> | undefined,
  cache?: DirectoryWorkspaceCache,
): Map<string, Set<string>> => {
  const stdProviders = new Map<string, Set<string>>();
  for (const [path, file] of filesByPath) {
    if (isStdAssetPath(path)) indexModelSource(path, file.source, stdProviders, cache);
  }
  if (!virtualLibraries) return stdProviders;
  for (const [spec, source] of virtualLibraries) {
    if (!isVirtualLibrarySpecifier(spec)) continue;
    const path = virtualLibraryLogicalPath(spec);
    if (!isStdAssetPath(path) || filesByPath.has(path)) continue;
    indexModelSource(path, source, stdProviders, cache);
  }
  return stdProviders;
};

const hasStdAssetSources = (
  filesByPath: FilesByPath,
  virtualLibraries: ReadonlyMap<string, string> | undefined,
): boolean => {
  for (const path of filesByPath.keys()) {
    if (isStdAssetPath(path)) return true;
  }
  if (!virtualLibraries) return false;
  for (const spec of virtualLibraries.keys()) {
    if (isVirtualLibrarySpecifier(spec) && isStdAssetPath(virtualLibraryLogicalPath(spec))) {
      return true;
    }
  }
  return false;
};

const createWorldPropBinder = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  resources: DirectoryResources,
  entries: readonly DirectoryEntry[] = [],
) => {
  const providers = new Map<string, Set<string>>();
  const modules = new Map<string, PropModule>();
  const indexLocal = (path: string): string | undefined => {
    const file = filesByPath.get(path);
    return file ? indexModelSource(path, file.source, providers, resources.cache) : undefined;
  };
  for (const { path } of entries) indexLocal(path);
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const path = joinPackagePath(pkg.root, mod.path);
      const entryName = indexLocal(path);
      if (entryName) {
        modules.set(path, {
          entry: { packageName: pkg.name, entryName },
          path,
          relativePath: mod.path,
        });
      }
    }
  }
  let stdProviders: Map<string, Set<string>> | undefined;
  const getStdProviders = (): ReadonlyMap<string, ReadonlySet<string>> =>
    (stdProviders ??= collectStdProviders(
      filesByPath,
      resources.virtualLibraries,
      resources.cache,
    ));
  return {
    providers,
    hasStdAssets: hasStdAssetSources(filesByPath, resources.virtualLibraries),
    getStdProviders,
    modulePaths: [...modules.keys()],
    openLoader: (
      products: readonly ModelCompileProduct[] = [],
      onDeps?: (deps: ReadonlyMap<string, DirectoryFile>) => void,
    ) => createPropLoader(config, filesByPath, modules, resources, products, onDeps),
  };
};

const pickModelProvider = (
  asset: string,
  explicit: string | undefined,
  providers: ReadonlyMap<string, ReadonlySet<string>>,
  getStdProviders: () => ReadonlyMap<string, ReadonlySet<string>>,
  sourcePath: string,
  span: DirectoryWorldPlan['unit']['look']['span'],
): string | undefined => {
  if (explicit) return explicit;
  const localPaths = providers.get(asset);
  if (localPaths && localPaths.size > 1) {
    failWorldImport(
      sourcePath,
      span,
      `one implicit model provider or an explicit model import for "${asset}"`,
      `ambiguous providers: ${[...localPaths].sort().join(', ')}`,
    );
  }
  if (localPaths?.size) return localPaths.values().next().value;
  const stdPaths = getStdProviders().get(asset);
  if (stdPaths && stdPaths.size > 1) {
    failWorldImport(
      sourcePath,
      span,
      `one standard model provider for "${asset}"`,
      `ambiguous providers: ${[...stdPaths].sort().join(', ')}`,
    );
  }
  return stdPaths?.values().next().value;
};

const requiredWorldPropAssets = (target: DirectoryWorldPlan): Set<string> => {
  const required = new Set(target.propModelSources.keys());
  for (const { asset } of [...target.unit.pois, ...target.unit.scatters]) {
    if (Object.hasOwn(target.fixtures, asset)) required.add(asset);
  }
  return required;
};

const bindWorldPropModels = (
  target: DirectoryWorldPlan,
  sourcePath: string,
  providers: ReadonlyMap<string, ReadonlySet<string>>,
  hasStdAssets: boolean,
  getStdProviders: () => ReadonlyMap<string, ReadonlySet<string>>,
  load: (path: string) => readonly ModelCompileProduct[],
): { readonly bindings: WorldModels; readonly hasStdDressing: boolean } => {
  const required = requiredWorldPropAssets(target);
  const models = new Map<string, CompiledModel>();
  const profiles = new Map<string, ModelCompileProduct['assetProfile']>();
  const implicitModels = new Map<string, () => CompiledModel | undefined>();
  const resolve = (asset: string): CompiledModel | undefined => {
    const path = pickModelProvider(
      asset,
      target.propModelSources.get(asset),
      providers,
      getStdProviders,
      sourcePath,
      target.unit.look.span,
    );
    if (!path) return undefined;
    const variants = new Set(target.fixtures[asset]?.paints);
    let first: CompiledModel | undefined;
    for (const { entry, model, assetProfile } of load(path)) {
      if (asset.endsWith('.' + entry.entryName)) {
        profiles.set(asset, assetProfile);
        models.set(asset, model);
        return model;
      }
      if (entry.entryName !== asset && !variants.has(entry.entryName)) continue;
      models.set(entry.entryName, model);
      first ??= model;
    }
    return first;
  };
  for (const asset of required) resolve(asset);
  let hasStdDressing = false;
  for (const asset of target.dressingAssets) {
    if (required.has(asset)) continue;
    if (providers.has(asset)) {
      implicitModels.set(asset, () => resolve(asset));
    } else if (hasStdAssets) {
      hasStdDressing = true;
      implicitModels.set(asset, () => resolve(asset));
    }
  }
  return { bindings: { models, implicitModels, profiles }, hasStdDressing };
};

const pickFixturePaths = (
  asset: string,
  isReq: boolean,
  target: DirectoryWorldPlan,
  sourcePath: string,
  binder: ReturnType<typeof createWorldPropBinder>,
): readonly string[] => {
  if (target.propModelSources.has(asset) || (!isReq && binder.providers.has(asset))) return [];
  try {
    const hit = pickModelProvider(
      asset,
      undefined,
      binder.providers,
      binder.getStdProviders,
      sourcePath,
      target.unit.look.span,
    );
    return hit ? [hit] : [];
  } catch (error) {
    if (isReq || !(error instanceof SourceFailureError)) throw error;
    return (binder.providers.get(asset)?.size ?? 0) > 1
      ? []
      : [...(binder.getStdProviders().get(asset) ?? [])];
  }
};

export const collectPlanFixtureFiles = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  target: DirectoryWorldPlan,
  sourcePath: string,
  resources: DirectoryResources,
): readonly DirectoryFile[] => {
  const required = requiredWorldPropAssets(target);
  if (!required.size && !target.dressingAssets.size) return [];
  const entries = workspaceEntryDeclarations(config).filter((i) => filesByPath.has(i.path));
  const binder = createWorldPropBinder(config, filesByPath, resources, entries);
  const readClosure = createModelClosureReader(config, filesByPath, resources.virtualLibraries);
  const selected = new Map<string, DirectoryFile>();
  for (const asset of new Set([...required, ...target.dressingAssets]))
    for (const p of pickFixturePaths(asset, required.has(asset), target, sourcePath, binder))
      if (!selected.has(p))
        for (const [k, f] of readClosure(p)) if (isStdLibraryLogicalPath(k)) selected.set(k, f);
  return [...selected.values()].sort((a, b) => compareText(a.path, b.path));
};

export const compileDirectoryModelsWithWorlds = <TProduct extends EntryProductBase>(
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
  output: {
    readonly products: (TProduct | ModelCompileProduct | PendingWorld)[];
    readonly nonModelPaths: Set<string>;
    readonly structureCustomPaths: Set<string>;
    readonly modelEntries: DirectoryEntry[];
    readonly extraFiles: Map<string, DirectoryFile>;
  },
  resources: DirectoryResources,
): ModelCompileFailure | null => {
  const worlds = output.products.flatMap((product, index) =>
    'kind' in product && product.kind === 'world'
      ? [{ product: product as PendingWorld, index }]
      : [],
  );
  if (worlds.length === 0) return compileModels(config, files, filesByPath, output, resources);
  const binder = createWorldPropBinder(config, filesByPath, resources, output.modelEntries);
  const privatePaths = collectHookModuleClosure(binder.modulePaths, filesByPath, config.packages);
  const failure = compileModels(
    config,
    files,
    filesByPath,
    { ...output, nonModelPaths: new Set([...output.nonModelPaths, ...privatePaths]) },
    resources,
  );
  if (failure) return failure;
  const load = binder.openLoader(
    output.products.filter((p): p is ModelCompileProduct => 'kind' in p && p.kind === 'model'),
    (deps) => {
      for (const [depPath, depFile] of deps) {
        output.nonModelPaths.add(depPath);
        if (!filesByPath.has(depPath) && isStdLibraryLogicalPath(depPath)) {
          output.extraFiles.set(depPath, depFile);
        }
      }
    },
  );
  for (const { product, index } of worlds) {
    const { bindings, hasStdDressing } = bindWorldPropModels(
      product.plan,
      product.sourcePath,
      binder.providers,
      binder.hasStdAssets,
      binder.getStdProviders,
      load,
    );
    let plan = product.plan;
    if (hasStdDressing) {
      const built = plan.build(bindings);
      plan = {
        ...plan,
        build: (models) => (models === bindings ? built : product.plan.build(models)),
      };
    }
    output.products[index] = { ...product, bindings, plan };
  }
  return null;
};

export const attachSingleWorldPropModels = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  sourcePath: string,
  target: DirectoryWorldPlan,
  resources: DirectoryResources,
): WorldProduct => {
  const binder = createWorldPropBinder(config, filesByPath, resources);
  const { bindings } = bindWorldPropModels(
    target,
    sourcePath,
    binder.providers,
    binder.hasStdAssets,
    binder.getStdProviders,
    binder.openLoader(),
  );
  return target.build(bindings);
};

const readModelImportIds = (
  imp: AssetImport,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  cache?: DirectoryWorkspaceCache,
) => {
  const path = resolveImportPath(entryPath, imp.path);
  if (!path || entryBucketViolation(path, 'model')) {
    return failWorldImport(entryPath, imp.span, 'model source under assets/models/', imp.path);
  }
  const source = readSource(path);
  if (source === undefined) {
    return failWorldImport(entryPath, imp.span, 'workspace model source', imp.path);
  }
  const meta = inspectCachedSource(source, path, cache);
  return { path, ids: meta.kind === 'model' ? modelAssetIds(meta) : [] };
};

export const resolveWorldModelImports = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  cache?: DirectoryWorkspaceCache,
  dressing: ReadonlySet<string> = new Set(),
  lifeModels: ReadonlySet<string> = new Set(),
): WorldModelImports => {
  const byProp = new Map<string, string>();
  const byArchetype = new Map<string, string>();
  const queryOnly: AssetImport[] = [];
  const queries = unit.scatters.some((rule) => rule.query);
  const used = new Set([
    ...dressing,
    ...unit.pois.map((p) => p.asset),
    ...unit.scatters.map((s) => s.asset),
  ]);
  for (const imp of unit.entryImports.filter((i) => i.kind === 'model')) {
    const { path, ids } = readModelImportIds(imp, entryPath, readSource, cache);
    let bound = false;
    for (const id of ids) {
      const ref = imp.alias + '.' + id;
      if (lifeModels.has(id) || lifeModels.has(ref)) {
        if (byArchetype.has(id)) {
          failWorldImport(entryPath, imp.span, 'one model import per archetype', id);
        }
        byArchetype.set(id, path);
        bound = true;
      }
      if (used.has(ref)) {
        byProp.set(ref, path);
        bound = true;
      } else if (used.has(id)) {
        const existing = byProp.get(id);
        if (existing && existing !== path) {
          failWorldImport(
            entryPath,
            imp.span,
            'one model source per catalog prop',
            `${id}: ${existing}, ${path}`,
          );
        }
        byProp.set(id, path);
        bound = true;
      }
    }
    if (queries) ids.forEach((id) => byProp.set(imp.alias + '.' + id, path));
    if (bound) continue;
    if (queries) queryOnly.push(imp);
    else {
      failWorldImport(
        entryPath,
        imp.span,
        'model providing a life archetype or a referenced prop',
        imp.path,
        [...lifeModels],
      );
    }
  }
  for (const { asset, span } of [...unit.pois, ...unit.scatters]) {
    if (asset.includes('.') && !byProp.has(asset)) {
      failWorldImport(entryPath, span, 'imported model variant', asset);
    }
  }
  return { byProp, byArchetype, queryOnly };
};

export const assertWorldResidentModels = (
  unit: WorldSourceUnit,
  world: WorldProduct,
  entryPath: string,
  models: WorldModelImports,
  kitStamps: ReadonlySet<string>,
): void => {
  const stamps = new Set([
    ...kitStamps,
    ...world.bridges.flatMap((b) => (b.kit ?? []).map((p) => p.structure.split('.')[0]!)),
    ...world.settlements.flatMap((s) =>
      (s.village?.fortification?.kit ?? []).map((p) => p.structure.split('.')[0]!),
    ),
  ]);
  const { pois, scatters } = world.source;
  const available = importedTreeSpecies(world.growth, world.trees ?? {});
  for (const scatter of scatters) {
    const tree = resolveTreeUse(world.growth, { kind: 'scatter', ...scatter }, available);
    if (tree && 'species' in tree) for (const id of tree.species) stamps.add(id);
  }
  for (const { asset } of [...pois, ...scatters]) {
    const natural = resolveNaturalPropAsset(world.growth, asset);
    if (natural) stamps.add(natural.family);
  }
  validateEntryImports(unit.entryImports, unit, entryPath, stamps);
  const life = world.worldState.life;
  if (!life) return;
  const owner = (id: string) => {
    const settlement =
      life.flocks.find((f) => f.model === id)?.settlement ??
      life.residents.find((r) => r.model === id)?.settlement ??
      life.animals.find((a) => a.species === id)?.settlement ??
      life.vehicles?.find((v) => v.model === id)?.settlement;
    return (
      unit.settlements.find((s) => s.name === settlement)?.span ??
      unit.boulevards.find((b) => streetwallSettlementName(b.name) === settlement)?.streetwall
        ?.span ??
      unit.look.span
    );
  };
  const bindings = worldModelBindings(life, (id) =>
    failWorldImport(
      entryPath,
      owner(id),
      'one compatible role per model',
      'Conflicting life model ' + id,
    ),
  );
  const missing = bindings.filter(({ id }) => !models.byArchetype.has(id)).map(({ id }) => id);
  if (missing.length > 0) {
    failWorldImport(
      entryPath,
      owner(missing[0]!),
      `model imports providing life models for world "${unit.id}"`,
      `missing ${missing.join(', ')}`,
    );
  }
};
