import { compareText } from '@ashfox/internal-contracts';
import { isLibraryLogicalPath } from '../stdlib/resolve';
import {
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  type WorkspaceManifest,
  type WorkspacePackage,
} from '../workspace';
import type { AssetEntry, ModuleDeclaration } from '../workspace/contract';
import { joinPackagePath } from './closure';
import type { DirectoryExport, DirectoryWorkspace } from './contract';

interface WorkspaceSliceResult {
  readonly packages: readonly WorkspacePackage[];
  readonly manifest: WorkspaceManifest;
  readonly directoryWorkspace: DirectoryWorkspace;
  readonly configJson: string;
}

interface StandaloneWorkspaceOptions {
  readonly libraries?: DirectoryWorkspace['libraries'];
  readonly workspaceName?: string;
  readonly packageName?: string;
  readonly entries: readonly AssetEntry[];
  readonly filePaths: Iterable<string>;
  readonly moduleSubpathPrefix?: string;
  readonly include?: readonly string[];
  readonly ignore?: readonly string[];
  readonly buildDirectory?: string;
  readonly exports?: readonly DirectoryExport[];
}

interface SliceWorkspaceOptions {
  readonly config: DirectoryWorkspace;
  readonly keepEntryPaths: ReadonlySet<string>;
  readonly keepModulePaths: ReadonlySet<string>;
  readonly dropEmptyPackages?: boolean;
  readonly includeUndeclaredDeps?: boolean;

  readonly exports?: readonly DirectoryExport[];
  readonly packagesOverride?: readonly WorkspacePackage[];
}

export const workspaceManifest = (packages: readonly WorkspacePackage[]): WorkspaceManifest => ({
  format: ASHFOX_WORKSPACE_FORMAT,
  version: ASHFOX_WORKSPACE_VERSION,
  packages,
});

const assembleWorkspaceSlice = (
  workspaceName: string,
  packages: readonly WorkspacePackage[],
  include: readonly string[],
  ignore: readonly string[],
  buildDirectory: string,
  exports: readonly DirectoryExport[],
  settings?: DirectoryWorkspace['settings'],
  selection?: Pick<DirectoryWorkspace, 'libraries' | 'defaults'>,
): WorkspaceSliceResult => {
  const manifest = workspaceManifest(packages);
  const directoryWorkspace: DirectoryWorkspace = {
    format: ASHFOX_WORKSPACE_FORMAT,
    version: ASHFOX_WORKSPACE_VERSION,
    name: workspaceName,
    ...(selection?.libraries ? { libraries: selection.libraries } : {}),
    ...(selection?.defaults ? { defaults: selection.defaults } : {}),
    packages,
    include,
    ignore,
    build: { directory: buildDirectory },
    exports,
    ...(settings !== undefined ? { settings } : {}),
  };
  return {
    packages,
    manifest,
    directoryWorkspace,
    configJson: JSON.stringify(directoryWorkspace),
  };
};

/** Builds a standalone single-package workspace slice from declared source files. */
export const buildStandaloneWorkspace = (
  options: StandaloneWorkspaceOptions,
): WorkspaceSliceResult => {
  const entries = [...options.entries];
  const entryPaths = new Set(entries.map((e) => e.path));
  const uniquePaths = [...new Set(options.filePaths)].sort(compareText);
  const prefix = options.moduleSubpathPrefix ?? './module';
  const modules = uniquePaths
    .filter((p) => !entryPaths.has(p) && !isLibraryLogicalPath(p))
    .map((p, idx) => ({ subpath: `${prefix}${idx}`, path: p }));
  const basePkg: WorkspacePackage = {
    name: options.packageName ?? 'standalone',
    root: '',
    manifest: {
      format: ASHFOX_PACKAGE_FORMAT,
      version: ASHFOX_PACKAGE_VERSION,
      entries,
      modules,
      dependencies: [],
    },
  };
  const packages = [basePkg];
  return assembleWorkspaceSlice(
    options.workspaceName ?? 'standalone',
    packages,
    options.include ?? ['**/*.ashfox'],
    options.ignore ?? [],
    options.buildDirectory ?? '.ashfox-tmp',
    options.exports ?? [],
    undefined,
    options,
  );
};

const packageRelativePath = (pkgRoot: string, fullPath: string): string =>
  pkgRoot ? fullPath.slice(pkgRoot.length + 1) : fullPath;

const collectExtraModules = (
  pkgRoot: string,
  declaredModPaths: ReadonlySet<string>,
  usedSubpaths: ReadonlySet<string>,
  keepEntryPaths: ReadonlySet<string>,
  keepModulePaths: ReadonlySet<string>,
) => {
  const prefix = pkgRoot ? `${pkgRoot}/` : '';
  const extraPaths = [...keepModulePaths]
    .filter(
      (p) =>
        !keepEntryPaths.has(p) &&
        !isLibraryLogicalPath(p) &&
        !declaredModPaths.has(p) &&
        (prefix === '' || p.startsWith(prefix)),
    )
    .sort(compareText);
  let nextIdx = 0;
  return extraPaths.map((p) => {
    while (usedSubpaths.has(`./__dep_${nextIdx}`)) nextIdx++;
    return {
      subpath: `./__dep_${nextIdx++}`,
      path: packageRelativePath(pkgRoot, p),
    };
  });
};

type PackageSelection = Omit<SliceWorkspaceOptions, 'config' | 'exports' | 'packagesOverride'>;

// Package objects are immutable across slices. Keep every declaration of a
// path, including multiple subpaths that expose the same source.
const indexPaths = <T extends { readonly path: string }>(root: string, items: readonly T[]) => {
  const positions = new Map<string, number[]>();
  items.forEach((item, i) => {
    const path = joinPackagePath(root, item.path);
    const group = positions.get(path);
    if (group) group.push(i);
    else positions.set(path, [i]);
  });
  return (paths: ReadonlySet<string>): T[] => {
    const selected: number[] = [];
    for (const path of paths) {
      const group = positions.get(path);
      if (group) for (const index of group) selected.push(index);
    }
    return selected.sort((a, b) => a - b).map((i) => items[i]!);
  };
};

const selections = new WeakMap<
  WorkspacePackage,
  {
    readonly entries: (paths: ReadonlySet<string>) => AssetEntry[];
    readonly modules: (paths: ReadonlySet<string>) => ModuleDeclaration[];
  }
>();

const slicePackage = (
  pkg: WorkspacePackage,
  options: PackageSelection,
): WorkspacePackage | null => {
  let select = selections.get(pkg);
  if (!select) {
    select = {
      entries: indexPaths(pkg.root, pkg.manifest.entries),
      modules: indexPaths(pkg.root, pkg.manifest.modules),
    };
    selections.set(pkg, select);
  }
  const entries = select.entries(options.keepEntryPaths);
  const modules = select.modules(options.keepModulePaths);
  if (options.includeUndeclaredDeps) {
    const extra = collectExtraModules(
      pkg.root,
      new Set(modules.map((m) => joinPackagePath(pkg.root, m.path))),
      new Set(modules.map((m) => m.subpath)),
      options.keepEntryPaths,
      options.keepModulePaths,
    );
    for (const module of extra) modules.push(module);
  }
  if (options.dropEmptyPackages && entries.length === 0 && modules.length === 0) return null;
  const { defaults, ...rest } = pkg.manifest;
  const kept = Object.fromEntries(
    Object.entries(defaults ?? {}).filter(([, subpath]) =>
      modules.some((m) => m.subpath === subpath),
    ),
  );
  return {
    ...pkg,
    manifest: { ...rest, entries, modules, ...(defaults ? { defaults: kept } : {}) },
  };
};

/** Slices a directory workspace onto selected entry and module paths. */
export const sliceWorkspace = (options: SliceWorkspaceOptions): WorkspaceSliceResult => {
  const sourcePackages = options.packagesOverride ?? options.config.packages;
  const packages = sliceWorkspacePackages(sourcePackages, options);
  const libraries = options.config.libraries?.filter(
    (dep) =>
      !sourcePackages.some((p) => p.name === dep.name) || packages.some((p) => p.name === dep.name),
  );
  const defaults = Object.fromEntries(
    Object.entries(options.config.defaults ?? {}).filter(([key, alias]) => {
      const dep = libraries?.find((d) => (d.as ?? d.name) === alias);
      if (!dep) return false;
      const pkg = packages.find((p) => p.name === dep.name);
      return !pkg || Object.hasOwn(pkg.manifest.defaults ?? {}, key);
    }),
  );
  return assembleWorkspaceSlice(
    options.config.name,
    packages,
    options.config.include,
    options.config.ignore,
    options.config.build.directory,
    options.exports ?? [],
    options.config.settings,
    { libraries, ...(Object.keys(defaults).length ? { defaults } : {}) },
  );
};

export const sliceWorkspacePackages = (
  sourcePackages: readonly WorkspacePackage[],
  options: PackageSelection,
): readonly WorkspacePackage[] => {
  const sliced = sourcePackages
    .map((pkg) => slicePackage(pkg, options))
    .filter((pkg): pkg is WorkspacePackage => pkg !== null);
  return options.dropEmptyPackages
    ? (() => {
        const valid = new Set(sliced.map((p) => p.name));
        return sliced.map((pkg) => ({
          ...pkg,
          manifest: {
            ...pkg.manifest,
            dependencies: pkg.manifest.dependencies.filter(
              (d) => valid.has(d.name) || !sourcePackages.some((p) => p.name === d.name),
            ),
          },
        }));
      })()
    : sliced;
};

// A structure-only model may be declared as a module. Select it as the root
// of its own package without exposing it twice in the sealed manifest.
export const selectCustomEntry = (
  packages: DirectoryWorkspace['packages'],
  modelPath: string,
  id: string,
  closurePaths: readonly string[],
) => {
  const sliced = sliceWorkspacePackages(packages, {
    keepEntryPaths: new Set([modelPath]),
    keepModulePaths: new Set(closurePaths),
    dropEmptyPackages: true,
  });
  const owner = sliced
    .filter((pkg) => !pkg.root || modelPath.startsWith(pkg.root + '/'))
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (!owner) throw new Error(`Missing package for custom model: ${modelPath}`);
  const { entries, modules } = owner.manifest;
  const existing = entries.find((e) => joinPackagePath(owner.root, e.path) === modelPath);
  if (existing) return { packages: sliced, packageName: owner.name, entryName: existing.name };
  const module = modules.find((m) => joinPackagePath(owner.root, m.path) === modelPath);
  if (!module) throw new Error(`Undeclared custom model: ${modelPath}`);
  const manifest = {
    ...owner.manifest,
    entries: [{ name: id, path: module.path }],
    modules: modules.filter((m) => m !== module),
  };
  return {
    packages: sliced.map((pkg) => (pkg === owner ? { ...owner, manifest } : pkg)),
    packageName: owner.name,
    entryName: id,
  };
};
