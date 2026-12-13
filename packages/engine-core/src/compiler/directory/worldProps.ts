import { withStandardAssets } from '../../project/directory/slice';
import { isStdAssetPath } from '../../project/stdlib/resolve';
import type { CompiledModel } from '../../model/compiled';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { joinPackagePath } from '../../project/directory/closure';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { SourceFailureError } from '../../project/source/failure';
import { failWorldImport } from '../../project/world/parseSpec';
import {
  isWorldPropAsset,
  worldPropAssetOfModel,
  type WorldPropAsset,
} from '../../project/world/propIds';
import type { WorldProduct } from '../world';
import type { DirectoryWorkspaceCache } from './cache';
import type { DirectoryEntry } from './checks';
import { buildModuleAliasMap, collectHookModuleClosure } from './hooks';
import { inspectCachedSource } from './layout';
import { compileModels, type ModelCompileProduct } from './models';
import type { DirectoryResources } from './resources';
import type { EntryOutput, NonWorldDirectoryProduct } from './registry';
import type { PendingWorld, DirectoryWorldPlan } from './world';

type WorldModelTarget = DirectoryWorldPlan;
type ProviderPaths = ReadonlyMap<WorldPropAsset, ReadonlySet<string>>;

type PropModule = DirectoryEntry & { readonly relativePath: string };

const indexPropSource = (
  path: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  providers: Map<WorldPropAsset, Set<string>>,
  cache?: DirectoryWorkspaceCache,
): string | undefined => {
  const file = filesByPath.get(path);
  if (!file || lexProgramSource(file.source).tokens[2]?.value !== 'model') return undefined;
  const meta = inspectCachedSource(file.source, path, cache);
  const assets = (meta.variantIds ?? [meta.id]).map(worldPropAssetOfModel);
  for (const asset of assets) {
    if (!asset) continue;
    const paths = providers.get(asset) ?? new Set<string>();
    paths.add(path);
    providers.set(asset, paths);
  }
  return assets.some(Boolean) ? meta.id : undefined;
};

const indexPropSources = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entries: readonly DirectoryEntry[] = [],
  cache?: DirectoryWorkspaceCache,
) => {
  const providers = new Map<WorldPropAsset, Set<string>>();
  const modules = new Map<string, PropModule>();
  for (const { path } of entries) indexPropSource(path, filesByPath, providers, cache);
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const path = joinPackagePath(pkg.root, mod.path);
      const entryName = indexPropSource(path, filesByPath, providers, cache);
      if (entryName) {
        modules.set(path, {
          entry: { packageName: pkg.name, entryName },
          path,
          relativePath: mod.path,
        });
      }
    }
  }
  return { providers, modules };
};

const collectWorldPropAssets = ({ unit: world, propModelSources }: WorldModelTarget) => {
  const used = new Set(propModelSources.keys());
  const record = (asset: string): void => {
    if (isWorldPropAsset(asset)) used.add(asset);
  };
  for (const poi of world.pois) record(poi.asset);
  for (const scatter of world.scatters) record(scatter.asset);
  return used;
};

const resolveWorldPropPaths = (
  target: WorldModelTarget,
  sourcePath: string,
  providers: ProviderPaths,
) => {
  const required = collectWorldPropAssets(target);
  const selected = new Map<WorldPropAsset, string>();
  const candidates = new Set(required);
  if (target.unit.settlements.length || target.unit.boulevards.length) {
    for (const asset of providers.keys()) candidates.add(asset);
  }
  for (const asset of candidates) {
    const explicit = target.propModelSources.get(asset);
    const paths = providers.get(asset);
    if (!explicit && paths && paths.size > 1) {
      failWorldImport(
        sourcePath,
        target.unit.look.span,
        `one implicit model provider or an explicit model import for "${asset}"`,
        `ambiguous providers: ${[...paths].sort().join(', ')}`,
      );
    }
    const path = explicit ?? paths?.values().next().value;
    if (path) selected.set(asset, path);
  }
  return { required, selected };
};

const indexCompiledModels = (products: readonly ModelCompileProduct[]) => {
  const byPath = new Map<string, ModelCompileProduct[]>();
  for (const product of products) {
    const variants = byPath.get(product.sourcePath) ?? [];
    variants.push(product);
    byPath.set(product.sourcePath, variants);
  }
  return byPath;
};

const bindWorldPropModels = (
  { required, selected }: ReturnType<typeof resolveWorldPropPaths>,
  load: (path: string) => readonly ModelCompileProduct[],
) => {
  const models = new Map<string, CompiledModel>();
  const implicitModels = new Map<WorldPropAsset, () => CompiledModel | undefined>();
  for (const [asset, path] of selected) {
    const bind = () => {
      let first: CompiledModel | undefined;
      for (const { entry, model } of load(path)) {
        if (worldPropAssetOfModel(entry.entryName) !== asset) continue;
        models.set(entry.entryName, model);
        first ??= model;
      }
      return first;
    };
    if (required.has(asset)) bind();
    else implicitModels.set(asset, bind);
  }
  return { models, implicitModels };
};

const promotePropModule = (config: DirectoryWorkspace, { entry, relativePath }: PropModule) => ({
  ...config,
  packages: config.packages.map((pkg) =>
    pkg.name === entry.packageName
      ? {
          ...pkg,
          manifest: {
            ...pkg.manifest,
            entries: [{ name: entry.entryName, path: relativePath }],
            modules: pkg.manifest.modules.filter((mod) => mod.path !== relativePath),
          },
        }
      : pkg,
  ),
});

const standardProp = (
  path: string,
  config: DirectoryWorkspace,
  files: ReadonlyMap<string, DirectoryFile>,
): PropModule | undefined => {
  if (!isStdAssetPath(path)) return;
  const pkg = config.packages.find((p) => p.name === 'std')!;
  const relativePath = path.slice(pkg.root.length + 1);
  const entryName = inspectCachedSource(files.get(path)!.source, path).id;
  return { entry: { packageName: pkg.name, entryName }, path, relativePath };
};

const createPropLoader = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  modules: ReadonlyMap<string, PropModule>,
  products: readonly ModelCompileProduct[],
  resources: DirectoryResources,
) => {
  const compiled = indexCompiledModels(products);
  const selectedConfig = {
    ...config,
    packages: withStandardAssets(config.packages, filesByPath.keys()),
  };
  const moduleAliases = buildModuleAliasMap(selectedConfig);
  return (path: string): readonly ModelCompileProduct[] => {
    const hit = compiled.get(path);
    if (hit) return hit;
    const mod = modules.get(path) ?? standardProp(path, selectedConfig, filesByPath);
    if (!mod) return [];
    const privateProducts: ModelCompileProduct[] = [];
    // Each source path owns a private workspace, so its authored model and variant IDs
    // can also be used by a different provider in the same package.
    const closure = collectHookModuleClosure([path], filesByPath, moduleAliases);
    const sources = new Map([...closure].map((file) => [file, filesByPath.get(file)!]));
    const failure = compileModels(
      promotePropModule(selectedConfig, mod),
      [...sources.values()],
      sources,
      {
        products: privateProducts,
        nonModelPaths: new Set(closure),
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

export const compileDirectoryModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  output: EntryOutput<NonWorldDirectoryProduct | PendingWorld>,
  resources: DirectoryResources,
): ReturnType<typeof compileModels> => {
  const worlds = output.products.flatMap((product, index) =>
    product.kind === 'world' ? [{ product, index }] : [],
  );
  if (worlds.length === 0) return compileModels(config, files, filesByPath, output, resources);

  const { providers, modules } = indexPropSources(
    config,
    filesByPath,
    output.modelEntries,
    resources.cache,
  );
  const selections = worlds.map(({ product }) =>
    resolveWorldPropPaths(product.plan, product.sourcePath, providers),
  );
  // The public model compiler restores any dependency reached by a declared model entry.
  const privatePaths = collectHookModuleClosure(
    [...modules.keys()],
    filesByPath,
    buildModuleAliasMap(config),
  );
  const failure = compileModels(
    config,
    files,
    filesByPath,
    { ...output, nonModelPaths: new Set([...output.nonModelPaths, ...privatePaths]) },
    resources,
  );
  if (failure) return failure;
  const products = output.products.filter((product) => product.kind === 'model');
  const load = createPropLoader(config, filesByPath, modules, products, resources);
  for (const [i, { product, index }] of worlds.entries()) {
    output.products[index] = { ...product, bindings: bindWorldPropModels(selections[i]!, load) };
  }
  return null;
};

/** Compiles the placed catalog props for a single-world preview slice. */
export const attachSingleWorldPropModels = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  sourcePath: string,
  target: WorldModelTarget,
  resources: DirectoryResources,
): WorldProduct => {
  const { providers, modules } = indexPropSources(config, filesByPath);
  const selection = resolveWorldPropPaths(target, sourcePath, providers);
  const load = createPropLoader(config, filesByPath, modules, [], resources);
  return target.build(bindWorldPropModels(selection, load));
};
