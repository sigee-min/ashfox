import { worldModelBindings } from '../../../../../packages/library/sdk/spec/lifeModels';
import type { CompiledModel } from '../../model/compiled';
import { entryBucketViolation } from '../../project/directory/canonicalLayout';
import { joinPackagePath } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { AssetDeclarations } from '../../project/directory/declarations';
import type { NativeSourceMetadata } from '../../project/directory/source';
import { withStandardAssets } from '../../project/directory/slice';
import { SourceFailureError } from '../../project/source/failure';
import { isStdAssetPath, resolveImportPath } from '../../project/stdlib/resolve';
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

const createPropLoader = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  modules: ReadonlyMap<string, PropModule>,
  resources: DirectoryResources,
  products: readonly ModelCompileProduct[] = [],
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
  return (path: string): readonly ModelCompileProduct[] => {
    const hit = compiled.get(path);
    if (hit) return hit;
    let mod = modules.get(path);
    if (!mod && isStdAssetPath(path)) {
      const pkg = selectedConfig.packages.find((p) => p.name === 'std')!;
      mod = {
        entry: {
          packageName: pkg.name,
          entryName: inspectCachedSource(filesByPath.get(path)!.source, path, resources.cache).id,
        },
        path,
        relativePath: path.slice(pkg.root.length + 1),
      };
    }
    if (!mod) return [];
    const privateProducts: ModelCompileProduct[] = [];
    const closure = collectHookModuleClosure([path], filesByPath, selectedConfig.packages);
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

const createWorldPropBinder = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  resources: DirectoryResources,
  entries: readonly DirectoryEntry[] = [],
) => {
  const providers = new Map<string, Set<string>>();
  const modules = new Map<string, PropModule>();
  const indexOne = (path: string): string | undefined => {
    const file = filesByPath.get(path);
    if (!file || readTopKind(path, file.source, resources.cache?.topKinds) !== 'model') {
      return undefined;
    }
    const meta = inspectCachedSource(file.source, path, resources.cache);
    for (const asset of modelAssetIds(meta)) {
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
  return {
    providers,
    modulePaths: [...modules.keys()],
    openLoader: (products: readonly ModelCompileProduct[] = []) =>
      createPropLoader(config, filesByPath, modules, resources, products),
  };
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
  const models = new Map<string, CompiledModel>();
  const profiles = new Map<string, ModelCompileProduct['assetProfile']>();
  const implicitModels = new Map<string, () => CompiledModel | undefined>();
  const resolve = (asset: string): CompiledModel | undefined => {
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
  for (const asset of target.dressingAssets) {
    if (!required.has(asset) && providers.has(asset)) {
      implicitModels.set(asset, () => resolve(asset));
    }
  }
  return { models, implicitModels, profiles };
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
  );
  for (const { product, index } of worlds) {
    output.products[index] = {
      ...product,
      bindings: bindWorldPropModels(product.plan, product.sourcePath, binder.providers, load),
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
  const binder = createWorldPropBinder(config, filesByPath, resources);
  return target.build(
    bindWorldPropModels(target, sourcePath, binder.providers, binder.openLoader()),
  );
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
