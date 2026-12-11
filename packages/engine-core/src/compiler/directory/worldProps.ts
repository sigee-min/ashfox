import type { CompiledModel } from '../../model/compiled';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { isWorldPropModel, joinPackagePath } from '../../project/directory/closure';
import { inspectNativeSource } from '../../project/directory/source';
import { lexProgramSource } from '../../project/program/syntax/lex';
import {
  isWorldPropAsset,
  worldPropAssetOfModel,
  type WorldPropAsset,
} from '../../project/world/propIds';
import type { WorldProduct } from '../world';
import type { DirectoryWorkspaceCache } from './cache';
import { buildModuleAliasMap, collectHookModuleClosure } from './hooks';
import { compileModels, type ModelCompileProduct } from './models';
import type { EntryOutput, NonWorldDirectoryProduct } from './registry';
import type { WorldDirectoryProduct } from './world';
import { failWorldImport } from '../../project/world/parseSpec';

type WorldModelTarget = {
  readonly world: WorldProduct;
  readonly propModelSources: ReadonlyMap<WorldPropAsset, string>;
};

type ModelProviders = ReadonlyMap<
  WorldPropAsset,
  ReadonlyMap<string, readonly ModelCompileProduct[]>
>;

const indexPropProviders = (products: readonly ModelCompileProduct[]): ModelProviders => {
  const byAsset = new Map<WorldPropAsset, Map<string, ModelCompileProduct[]>>();
  for (const product of products) {
    const asset = worldPropAssetOfModel(product.entry.entryName);
    if (!asset) continue;
    const byPath = byAsset.get(asset) ?? new Map<string, ModelCompileProduct[]>();
    byAsset.set(asset, byPath);
    const variants = byPath.get(product.sourcePath) ?? [];
    byPath.set(product.sourcePath, variants);
    variants.push(product);
  }
  return byAsset;
};

const collectWorldPropAssets = ({ world, propModelSources }: WorldModelTarget) => {
  const used = new Set(propModelSources.keys());
  const record = (asset: string): void => {
    if (isWorldPropAsset(asset)) used.add(asset);
  };
  for (const poi of world.pois) record(poi.asset);
  for (const scatter of world.scatters) record(scatter.asset);
  for (const settlement of world.settlements) {
    for (const prop of settlement.village?.props ?? []) record(prop.asset);
  }
  return used;
};

const bindWorldPropModels = (
  target: WorldModelTarget,
  sourcePath: string,
  providers: ModelProviders,
): WorldProduct => {
  const { world, propModelSources } = target;
  const models = new Map<string, CompiledModel>(world.models);
  for (const asset of collectWorldPropAssets(target)) {
    const byPath = providers.get(asset);
    const explicit = propModelSources.get(asset);
    if (!explicit && byPath && byPath.size > 1) {
      failWorldImport(
        sourcePath,
        world.source.look.span,
        `one implicit model provider or an explicit model import for "${asset}"`,
        `ambiguous providers: ${[...byPath.keys()].sort().join(', ')}`,
      );
    }
    const selected = explicit ? byPath?.get(explicit) : byPath?.values().next().value;
    for (const { entry, model } of selected ?? []) models.set(entry.entryName, model);
  }
  return models.size > 0 ? { ...world, models } : world;
};

/** World slices keep catalog models as modules. Promote providers for placed or imported props. */
const promotePropModules = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  needed: ReadonlySet<WorldPropAsset>,
) => {
  const modelEntries: EntryOutput['modelEntries'] = [];
  const unused: string[] = [];
  const packages = config.packages.map((pkg) => {
    const entries = [...pkg.manifest.entries];
    const modules = pkg.manifest.modules.filter((mod) => {
      const path = joinPackagePath(pkg.root, mod.path);
      const file = filesByPath.get(path);
      if (!file || lexProgramSource(file.source).tokens[2]?.value !== 'model') return true;
      const meta = inspectNativeSource(file.source, path);
      if (!isWorldPropModel(meta)) return true;
      const providesNeeded = (meta.variantIds ?? [meta.id]).some((id) => {
        const asset = worldPropAssetOfModel(id);
        return asset !== undefined && needed.has(asset);
      });
      if (!providesNeeded) {
        unused.push(path);
        return true;
      }
      entries.push({ name: meta.id, path: mod.path });
      modelEntries.push({ entry: { packageName: pkg.name, entryName: meta.id }, path });
      return false;
    });
    return { ...pkg, manifest: { ...pkg.manifest, entries, modules } };
  });
  return { config: { ...config, packages }, modelEntries, unused };
};

export const compileDirectoryModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  output: EntryOutput<NonWorldDirectoryProduct | WorldDirectoryProduct>,
  cache?: DirectoryWorkspaceCache,
): ReturnType<typeof compileModels> => {
  const worlds = output.products.filter((product) => product.kind === 'world');
  if (worlds.length === 0) return compileModels(config, files, filesByPath, output, cache);
  const needed = new Set(worlds.flatMap((world) => [...collectWorldPropAssets(world)]));
  const promoted = promotePropModules(config, filesByPath, needed);
  // A world slice includes candidate providers and their dependencies in its source closure.
  // The model compiler restores any of these paths reached by an actual model entry.
  const unused = collectHookModuleClosure(
    promoted.unused,
    filesByPath,
    buildModuleAliasMap(config),
  );
  const propPaths = new Set(promoted.modelEntries.map((entry) => entry.path));
  const propProducts: ModelCompileProduct[] = [];
  const failure = compileModels(
    promoted.config,
    files,
    filesByPath,
    {
      ...output,
      modelEntries: [...output.modelEntries, ...promoted.modelEntries],
      nonModelPaths: new Set([...output.nonModelPaths, ...unused]),
      products: {
        push: (product) =>
          (propPaths.has(product.sourcePath) ? propProducts : output.products).push(product),
      },
    },
    cache,
  );
  if (!failure) {
    const providers = indexPropProviders([
      ...propProducts,
      ...output.products.filter((p) => p.kind === 'model'),
    ]);
    for (const [i, product] of output.products.entries()) {
      if (product.kind === 'world') {
        const world = bindWorldPropModels(product, product.sourcePath, providers);
        output.products[i] = { ...product, world };
      }
    }
  }
  return failure;
};

/** Compiles the placed catalog props for a single-world preview slice. */
export const attachSingleWorldPropModels = (
  config: DirectoryWorkspace,
  effectiveFiles: readonly DirectoryFile[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  sourcePath: string,
  target: WorldModelTarget,
): WorldProduct => {
  const needed = collectWorldPropAssets(target);
  if (needed.size === 0) return target.world;
  const promoted = promotePropModules(config, filesByPath, needed);
  if (promoted.modelEntries.length === 0) return target.world;
  const products: ModelCompileProduct[] = [];
  const failure = compileModels(promoted.config, effectiveFiles, filesByPath, {
    products,
    nonModelPaths: new Set(effectiveFiles.map((f) => f.path)),
    structureCustomPaths: new Set(),
    modelEntries: promoted.modelEntries,
  });
  if (failure) {
    throw new Error(
      `Failed to compile world prop models: ${failure.diagnostics[0]?.message ?? 'unknown error'}`,
    );
  }
  return bindWorldPropModels(target, sourcePath, indexPropProviders(products));
};
