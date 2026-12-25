/**
 * The compiled models of the prop files a world names: a declared module or a std asset, compiled
 * as its own entry with its variants.
 */
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { withStandardAssets } from '../../project/directory/slice';
import { parseAssetSource } from '../../project/program/asset/parse';
import { SourceFailureError } from '../../project/source/failure';
import { mergeVirtualLibraryFiles } from '../../project/stdlib/imports';
import { isStdAssetPath, virtualLibrarySpecifierFromPath } from '../../project/stdlib/resolve';
import type { ModelResources } from './cameraLookup';
import { compileModels, type ModelCompileProduct } from './models';
import { collectHookModuleClosure, readUnit, type DirectoryEntry, type FilesByPath } from './units';

export type PropModule = DirectoryEntry & { readonly relativePath: string };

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

const resolveModelClosure = (
  path: string,
  source: string | undefined,
  filesByPath: FilesByPath,
  packages: DirectoryWorkspace['packages'],
  getStdLibrary: () => ReadonlyMap<string, string> | undefined,
): ReadonlyMap<string, DirectoryFile> => {
  if (filesByPath.has(path)) {
    const closure = collectHookModuleClosure([path], filesByPath, packages);
    return new Map([...closure].map((file) => [file, filesByPath.get(file)!]));
  }
  if (source === undefined) return new Map();
  const resolved = mergeVirtualLibraryFiles([{ path, source }], getStdLibrary(), (p, s) => ({
    path: p,
    source: s,
  }));
  return new Map(resolved.map((file) => [file.path, file]));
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
  resources: ModelResources,
): PropModule | undefined => {
  if (mod || !isStdAssetPath(path)) return mod;
  const stdSource = readStdSource(path, filesByPath, resources.virtualLibraries);
  if (stdSource === undefined) return undefined;
  return {
    entry: {
      packageName: 'std',
      entryName: readUnit(resources.cache?.assetUnits, parseAssetSource, stdSource, path).unit!.id,
    },
    path,
    relativePath: path.slice('library/std/'.length),
  };
};

export const createPropLoader = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  modules: ReadonlyMap<string, PropModule>,
  resources: ModelResources,
  products: readonly ModelCompileProduct[] = [],
  onDeps?: (deps: ReadonlyMap<string, DirectoryFile>) => void,
) => {
  const compiled = new Map<string, ModelCompileProduct[]>();
  const recorded = new Set<string>();
  let stdLibrary: ReadonlyMap<string, string> | undefined;
  let stdLibraryBuilt = false;
  const getStdLibrary = () => {
    if (!stdLibraryBuilt) {
      stdLibraryBuilt = true;
      stdLibrary = buildEffectiveStdLibrary(filesByPath, resources.virtualLibraries);
    }
    return stdLibrary;
  };
  for (const product of products) {
    const list = compiled.get(product.sourcePath) ?? [];
    list.push(product);
    compiled.set(product.sourcePath, list);
  }
  const basePackages = withStandardAssets(config.packages, filesByPath.keys());
  const recordClosure = (path: string): ReadonlyMap<string, DirectoryFile> => {
    const sources = resolveModelClosure(
      path,
      readStdSource(path, filesByPath, resources.virtualLibraries),
      filesByPath,
      basePackages,
      getStdLibrary,
    );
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
