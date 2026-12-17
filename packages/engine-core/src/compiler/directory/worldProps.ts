import type { CompiledModel } from '../../model/compiled';
import { joinPackagePath } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { withStandardAssets } from '../../project/directory/slice';
import { programTopKind } from '../../project/program/syntax/lex';
import { SourceFailureError } from '../../project/source/failure';
import { isStdAssetPath } from '../../project/stdlib/resolve';
import { failWorldImport } from '../../project/world/parseSpec';
import type { WorldProduct } from '../world';
import type { WorldCompileInputs } from '../world/compileCatalogs';
import { compileModels, type ModelCompileFailure, type ModelCompileProduct } from './models';
import {
  buildModuleAliasMap,
  collectHookModuleClosure,
  inspectCachedSource,
  type DirectoryEntry,
  type DirectoryResources,
  type DirectoryWorkspaceCache,
  type EntryProductBase,
  type FilesByPath,
} from './workspace';

type WorldModels = Pick<WorldCompileInputs, 'models' | 'implicitModels' | 'profiles'>;
import type { DirectoryWorldPlan, PendingWorld, PropModule } from './world';

const indexPropSources = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  entries: readonly DirectoryEntry[] = [],
  cache?: DirectoryWorkspaceCache,
) => {
  const providers = new Map<string, Set<string>>();
  const modules = new Map<string, PropModule>();
  const indexOne = (path: string): string | undefined => {
    const file = filesByPath.get(path);
    if (!file || programTopKind(file.source) !== 'model') return undefined;
    const meta = inspectCachedSource(file.source, path, cache);
    for (const asset of [meta.id, ...(meta.variantIds ?? [])]) {
      const paths = providers.get(asset) ?? new Set<string>();
      paths.add(path);
      providers.set(asset, paths);
    }
    return meta.id;
  };
  for (const { path } of entries) indexOne(path);
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const path = joinPackagePath(pkg.root, mod.path);
      const entryName = indexOne(path);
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

const resolvePropProvider = (
  target: DirectoryWorldPlan,
  sourcePath: string,
  providers: ReadonlyMap<string, ReadonlySet<string>>,
  asset: string,
): string | undefined => {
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
  return explicit ?? paths?.values().next().value;
};

const bindSinglePropModel = (
  asset: string,
  target: DirectoryWorldPlan,
  sourcePath: string,
  providers: ReadonlyMap<string, ReadonlySet<string>>,
  load: (path: string) => readonly ModelCompileProduct[],
  models: Map<string, CompiledModel>,
  profiles: Map<string, ModelCompileProduct['assetProfile']>,
): CompiledModel | undefined => {
  const path = resolvePropProvider(target, sourcePath, providers, asset);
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

const bindWorldPropModels = (
  target: DirectoryWorldPlan,
  sourcePath: string,
  providers: ReadonlyMap<string, ReadonlySet<string>>,
  load: (path: string) => readonly ModelCompileProduct[],
): WorldModels => {
  const required = new Set(target.propModelSources.keys());
  for (const { asset } of [...target.unit.pois, ...target.unit.scatters]) {
    if (Object.hasOwn(target.fixtures, asset)) required.add(asset);
  }
  const candidates = new Set(required);
  for (const asset of target.dressingAssets) if (providers.has(asset)) candidates.add(asset);
  const models = new Map<string, CompiledModel>();
  const profiles = new Map<string, ModelCompileProduct['assetProfile']>();
  const implicitModels = new Map<string, () => CompiledModel | undefined>();
  for (const asset of candidates) {
    const bind = () =>
      bindSinglePropModel(asset, target, sourcePath, providers, load, models, profiles);
    if (required.has(asset)) bind();
    else implicitModels.set(asset, bind);
  }
  return { models, implicitModels, profiles };
};

const createPropLoader = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  modules: ReadonlyMap<string, PropModule>,
  products: readonly ModelCompileProduct[],
  resources: DirectoryResources,
) => {
  const compiled = new Map<string, ModelCompileProduct[]>();
  for (const product of products) {
    const list = compiled.get(product.sourcePath) ?? [];
    list.push(product);
    compiled.set(product.sourcePath, list);
  }
  const selectedConfig: DirectoryWorkspace = {
    ...config,
    packages: withStandardAssets(config.packages, filesByPath.keys()),
  };
  const moduleAliases = buildModuleAliasMap(selectedConfig);
  return (path: string): readonly ModelCompileProduct[] => {
    const hit = compiled.get(path);
    if (hit) return hit;
    let mod = modules.get(path);
    if (!mod && isStdAssetPath(path)) {
      const pkg = selectedConfig.packages.find((p) => p.name === 'std')!;
      mod = {
        entry: {
          packageName: pkg.name,
          entryName: inspectCachedSource(filesByPath.get(path)!.source, path).id,
        },
        path,
        relativePath: path.slice(pkg.root.length + 1),
      };
    }
    if (!mod) return [];
    const privateProducts: ModelCompileProduct[] = [];
    const closure = collectHookModuleClosure([path], filesByPath, moduleAliases);
    const sources = new Map([...closure].map((file) => [file, filesByPath.get(file)!]));
    const promoted: DirectoryWorkspace = {
      ...selectedConfig,
      packages: selectedConfig.packages.map((pkg) =>
        pkg.name === mod!.entry.packageName
          ? {
              ...pkg,
              manifest: {
                ...pkg.manifest,
                entries: [{ name: mod!.entry.entryName, path: mod!.relativePath }],
                modules: pkg.manifest.modules.filter((m) => m.path !== mod!.relativePath),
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

export const compileDirectoryModelsWithWorlds = <TProduct extends EntryProductBase>(
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
  output: {
    readonly products: (TProduct | ModelCompileProduct | PendingWorld)[];
    readonly nonModelPaths: Set<string>;
    readonly structureCustomPaths: Set<string>;
    readonly modelEntries: DirectoryEntry[];
  },
  resources: DirectoryResources,
): ModelCompileFailure | null => {
  const worlds = output.products.flatMap((product, index) =>
    'kind' in product && product.kind === 'world'
      ? [{ product: product as PendingWorld, index }]
      : [],
  );
  if (worlds.length === 0) return compileModels(config, files, filesByPath, output, resources);
  const { providers, modules } = indexPropSources(
    config,
    filesByPath,
    output.modelEntries,
    resources.cache,
  );
  const privatePaths = collectHookModuleClosure(
    [...modules.keys()],
    filesByPath,
    buildModuleAliasMap(config),
  );
  const failure = compileModels(
    config,
    files,
    filesByPath,
    {
      ...output,
      nonModelPaths: new Set([...output.nonModelPaths, ...privatePaths]),
    },
    resources,
  );
  if (failure) return failure;
  const modelProducts = output.products.filter(
    (p): p is ModelCompileProduct => 'kind' in p && p.kind === 'model',
  );
  const load = createPropLoader(config, filesByPath, modules, modelProducts, resources);
  for (const { product, index } of worlds) {
    output.products[index] = {
      ...product,
      bindings: bindWorldPropModels(product.plan, product.sourcePath, providers, load),
    };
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
  const { providers, modules } = indexPropSources(config, filesByPath);
  const load = createPropLoader(config, filesByPath, modules, [], resources);
  return target.build(bindWorldPropModels(target, sourcePath, providers, load));
};
