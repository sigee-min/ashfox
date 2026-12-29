/**
 * The compiled models of the prop files a world names: a declared module or a library asset, compiled
 * as its own entry with its variants.
 */
import type { DirectoryWorkspace } from '../../project/directory/contract';
import { SourceFailureError } from '../../project/source/failure';
import type { ModelResources } from './cameraLookup';
import { compileModels, type ModelCompileProduct } from './models';
import { collectHookModuleClosure, type DirectoryEntry, type FilesByPath } from './units';

export type PropModule = DirectoryEntry & { readonly relativePath: string };

export const createPropLoader = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  moduleOf: (path: string) => PropModule | undefined,
  resources: ModelResources,
) => {
  const compiled = new Map<string, ModelCompileProduct[]>();

  return (path: string): readonly ModelCompileProduct[] => {
    const hit = compiled.get(path);
    if (hit) return hit;
    const mod = moduleOf(path);
    if (!mod) return [];
    const privateProducts: ModelCompileProduct[] = [];
    const closure = collectHookModuleClosure([path], filesByPath, config.packages);
    const sources = Object.assign(
      new Map([...closure].map((file) => [file, filesByPath.get(file)!])),
      { packages: config.packages },
    );

    const promoted: DirectoryWorkspace = {
      ...config,
      packages: config.packages.map((pkg) =>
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
