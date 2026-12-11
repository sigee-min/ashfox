import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { isWorldPropModel, joinPackagePath } from '../../project/directory/closure';
import { inspectNativeSource, type NativeSourceMetadata } from '../../project/directory/source';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { isWorldPropAsset, type WorldPropAsset } from '../../project/world/propIds';
import type { WorldProduct } from '../world';
import type { DirectoryWorkspaceCache } from './cache';
import { compileModels, type ModelCompileProduct } from './models';
import type { EntryOutput, NonWorldDirectoryProduct } from './registry';
import { attachDirectoryWorldModels, type WorldDirectoryProduct } from './world';

const collectUsedWorldPropAssets = (world: WorldProduct): ReadonlySet<WorldPropAsset> => {
  const used = new Set<WorldPropAsset>();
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

type PropModule = {
  readonly name: string;
  readonly path: string;
};

const propModules = (
  pkg: DirectoryWorkspace['packages'][number],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  matches: (meta: NativeSourceMetadata) => boolean,
): PropModule[] =>
  pkg.manifest.modules.flatMap((mod) => {
    const path = joinPackagePath(pkg.root, mod.path);
    const file = filesByPath.get(path);
    if (!file || lexProgramSource(file.source).tokens[2]?.value !== 'model') return [];
    const meta = inspectNativeSource(file.source, path);
    return matches(meta) ? [{ name: meta.id, path: mod.path }] : [];
  });

/** World slices keep catalog models as modules. Compile those as private model products. */
const promotePropModules = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  matches: (meta: NativeSourceMetadata) => boolean,
) => {
  const modelEntries: EntryOutput['modelEntries'] = [];
  const packages = config.packages.map((pkg) => {
    const promoted = propModules(pkg, filesByPath, matches);
    if (promoted.length === 0) return pkg;
    const paths = new Set(promoted.map((entry) => entry.path));
    for (const entry of promoted) {
      modelEntries.push({
        entry: { packageName: pkg.name, entryName: entry.name },
        path: joinPackagePath(pkg.root, entry.path),
      });
    }
    return {
      ...pkg,
      manifest: {
        ...pkg.manifest,
        entries: [...pkg.manifest.entries, ...promoted],
        modules: pkg.manifest.modules.filter((mod) => !paths.has(mod.path)),
      },
    };
  });
  return { config: { ...config, packages }, modelEntries };
};

export const compileDirectoryModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  output: EntryOutput<NonWorldDirectoryProduct | WorldDirectoryProduct>,
  cache?: DirectoryWorkspaceCache,
): ReturnType<typeof compileModels> => {
  if (!output.products.some((product) => product.kind === 'world')) {
    return compileModels(config, files, filesByPath, output, cache);
  }
  const promoted = promotePropModules(config, filesByPath, isWorldPropModel);
  const propPaths = new Set(promoted.modelEntries.map((entry) => entry.path));
  const propProducts: ModelCompileProduct[] = [];
  const failure = compileModels(
    promoted.config,
    files,
    filesByPath,
    {
      ...output,
      modelEntries: [...output.modelEntries, ...promoted.modelEntries],
      products: {
        push: (product) =>
          (propPaths.has(product.sourcePath) ? propProducts : output.products).push(product),
      },
    },
    cache,
  );
  if (!failure) attachDirectoryWorldModels(output.products, propProducts);
  return failure;
};

/** Compiles the placed catalog props for a single-world preview slice. */
export const attachSingleWorldPropModels = (
  config: DirectoryWorkspace,
  effectiveFiles: readonly DirectoryFile[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  world: WorldProduct,
): WorldProduct => {
  const needed = collectUsedWorldPropAssets(world);
  if (needed.size === 0) return world;
  const promoted = promotePropModules(config, filesByPath, (meta) =>
    (meta.variantIds ?? [meta.id]).some((id) => isWorldPropAsset(id) && needed.has(id)),
  );
  if (promoted.modelEntries.length === 0) return world;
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
  const models = new Map<string, CompiledModel>(world.models);
  products.sort((a, b) => compareText(a.entry.entryName, b.entry.entryName));
  for (const { entry, model } of products) {
    if (isWorldPropAsset(entry.entryName) && needed.has(entry.entryName)) {
      models.set(entry.entryName, model);
    }
  }
  return { ...world, models };
};
