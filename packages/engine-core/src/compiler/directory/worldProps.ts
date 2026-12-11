import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { joinPackagePath } from '../../project/directory/closure';
import { inspectNativeSource } from '../../project/directory/source';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { isWorldPropAsset, type WorldPropAsset } from '../../project/world/propIds';
import type { WorldProduct } from '../world';
import { compileModels, type ModelCompileProduct } from './models';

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

interface PropModelRef {
  readonly packageName: string;
  readonly entryName: string;
  readonly relPath: string;
  readonly fullPath: string;
}

const matchPropModelRef = (
  packageName: string,
  relPath: string,
  fullPath: string,
  file: DirectoryFile | undefined,
  needed: ReadonlySet<WorldPropAsset>,
): PropModelRef | undefined => {
  if (!file || lexProgramSource(file.source).tokens[2]?.value !== 'model') return undefined;
  const meta = inspectNativeSource(file.source, fullPath);
  if (meta.kind !== 'model') return undefined;
  const matches =
    needed.has(meta.id as WorldPropAsset) ||
    (meta.variantIds?.some((id) => needed.has(id as WorldPropAsset)) ?? false);
  return matches ? { packageName, entryName: meta.id, relPath, fullPath } : undefined;
};

const findPropModelRefs = (
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  needed: ReadonlySet<WorldPropAsset>,
): readonly PropModelRef[] => {
  const refs: PropModelRef[] = [];
  const seen = new Set<string>();
  for (const pkg of config.packages) {
    const candidates = [
      ...pkg.manifest.entries.map((e) => e.path),
      ...pkg.manifest.modules.map((m) => m.path),
    ];
    for (const relPath of candidates) {
      const fullPath = joinPackagePath(pkg.root, relPath);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      const ref = matchPropModelRef(pkg.name, relPath, fullPath, filesByPath.get(fullPath), needed);
      if (ref) refs.push(ref);
    }
  }
  return refs;
};

const buildPropCompileConfig = (
  config: DirectoryWorkspace,
  refs: readonly PropModelRef[],
): DirectoryWorkspace => {
  const promotedPaths = new Set(refs.map((r) => r.fullPath));
  const refsByPkg = new Map<string, PropModelRef[]>();
  for (const ref of refs) {
    const list = refsByPkg.get(ref.packageName);
    if (list) list.push(ref);
    else refsByPkg.set(ref.packageName, [ref]);
  }
  return {
    ...config,
    packages: config.packages.map((pkg) => {
      const added = refsByPkg.get(pkg.name);
      if (!added) return pkg;
      return {
        ...pkg,
        manifest: {
          ...pkg.manifest,
          entries: [
            ...pkg.manifest.entries.filter(
              (e) => !promotedPaths.has(joinPackagePath(pkg.root, e.path)),
            ),
            ...added.map((r) => ({ name: r.entryName, path: r.relPath })),
          ],
          modules: pkg.manifest.modules.filter(
            (m) => !promotedPaths.has(joinPackagePath(pkg.root, m.path)),
          ),
        },
      };
    }),
  };
};

/**
 * Compiles only the workspace `.ashfox` prop models actually placed by a single-world
 * `prepareWorldWorkspaceEntry` slice and attaches them to `world.models`.
 */
export const attachSingleWorldPropModels = (
  config: DirectoryWorkspace,
  effectiveFiles: readonly DirectoryFile[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  world: WorldProduct,
): WorldProduct => {
  const needed = collectUsedWorldPropAssets(world);
  if (needed.size === 0) return world;
  const refs = findPropModelRefs(config, filesByPath, needed);
  if (refs.length === 0) return world;
  const propConfig = buildPropCompileConfig(config, refs);
  const products: ModelCompileProduct[] = [];
  const failure = compileModels(propConfig, effectiveFiles, filesByPath, {
    products,
    nonModelPaths: new Set(effectiveFiles.map((f) => f.path)),
    structureCustomPaths: new Set(),
    modelEntries: refs.map((r) => ({
      entry: { packageName: r.packageName, entryName: r.entryName },
      path: r.fullPath,
    })),
  });
  if (failure) {
    throw new Error(
      `Failed to compile world prop models: ${failure.diagnostics[0]?.message ?? 'unknown error'}`,
    );
  }
  const pairs: [string, CompiledModel][] = products
    .filter((p) => needed.has(p.entry.entryName as WorldPropAsset))
    .map((p) => [p.entry.entryName, p.model]);
  if (pairs.length === 0) return world;
  pairs.sort(([a], [b]) => compareText(a, b));
  const merged = new Map<string, CompiledModel>(world.models);
  for (const [id, model] of pairs) merged.set(id, model);
  return { ...world, models: merged };
};
