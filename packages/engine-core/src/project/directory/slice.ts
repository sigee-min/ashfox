import { compareText } from '@ashfox/internal-contracts';
import { buildStdPackageEntry, isStdLibraryLogicalPath } from '../stdlib/resolve';
import {
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  type WorkspaceManifest,
  type WorkspacePackage,
} from '../workspace';
import type { AssetEntry } from '../workspace/contract';
import { joinPackagePath } from './closure';
import type { DirectoryExport, DirectoryWorkspace } from './contract';

export interface WorkspaceSliceResult {
  readonly packages: readonly WorkspacePackage[];
  readonly manifest: WorkspaceManifest;
  readonly directoryWorkspace: DirectoryWorkspace;
  readonly configJson: string;
}

export interface StandaloneWorkspaceOptions {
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

export interface SliceWorkspaceOptions {
  readonly config: DirectoryWorkspace;
  readonly keepEntryPaths: ReadonlySet<string>;
  readonly keepModulePaths: ReadonlySet<string>;
  readonly dropEmptyPackages?: boolean;
  readonly includeUndeclaredDeps?: boolean;
  readonly appendStd?: boolean;
  readonly stdPaths?: Iterable<string>;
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
): WorkspaceSliceResult => {
  const manifest = workspaceManifest(packages);
  const directoryWorkspace: DirectoryWorkspace = {
    format: ASHFOX_WORKSPACE_FORMAT,
    version: ASHFOX_WORKSPACE_VERSION,
    name: workspaceName,
    packages,
    include,
    ignore,
    build: { directory: buildDirectory },
    exports,
  };
  return {
    packages,
    manifest,
    directoryWorkspace,
    configJson: JSON.stringify(directoryWorkspace),
  };
};

/** Builds a standalone single-package workspace slice (v2) with optional std package. */
export const buildStandaloneWorkspace = (
  options: StandaloneWorkspaceOptions,
): WorkspaceSliceResult => {
  const entries = [...options.entries];
  const entryPaths = new Set(entries.map((e) => e.path));
  const uniquePaths = [...new Set(options.filePaths)].sort(compareText);
  const prefix = options.moduleSubpathPrefix ?? './module';
  const modules = uniquePaths
    .filter((p) => !entryPaths.has(p) && !isStdLibraryLogicalPath(p))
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
  const stdPkg = buildStdPackageEntry(uniquePaths);
  const packages = stdPkg ? [basePkg, stdPkg] : [basePkg];
  return assembleWorkspaceSlice(
    options.workspaceName ?? 'standalone',
    packages,
    options.include ?? ['**/*.ashfox'],
    options.ignore ?? [],
    options.buildDirectory ?? '.ashfox-tmp',
    options.exports ?? [],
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
        !isStdLibraryLogicalPath(p) &&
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

const slicePackage = (
  pkg: WorkspacePackage,
  options: PackageSelection,
): WorkspacePackage | null => {
  const entries = pkg.manifest.entries.filter((e) =>
    options.keepEntryPaths.has(joinPackagePath(pkg.root, e.path)),
  );
  const modules = pkg.manifest.modules.filter((m) =>
    options.keepModulePaths.has(joinPackagePath(pkg.root, m.path)),
  );
  const declared = new Set(modules.map((m) => joinPackagePath(pkg.root, m.path)));
  const usedSubpaths = new Set(modules.map((m) => m.subpath));
  const extra = options.includeUndeclaredDeps
    ? collectExtraModules(
        pkg.root,
        declared,
        usedSubpaths,
        options.keepEntryPaths,
        options.keepModulePaths,
      )
    : [];
  const allModules = [...modules, ...extra];
  if (options.dropEmptyPackages && entries.length === 0 && allModules.length === 0) return null;
  return {
    ...pkg,
    manifest: {
      ...pkg.manifest,
      entries,
      modules: allModules,
    },
  };
};

/** Slices a directory workspace onto selected entry and module paths using v2 manifests. */
export const sliceWorkspace = (options: SliceWorkspaceOptions): WorkspaceSliceResult => {
  const sourcePackages = options.packagesOverride ?? options.config.packages;
  const packages = sliceWorkspacePackages(sourcePackages, options);
  return assembleWorkspaceSlice(
    options.config.name,
    packages,
    options.config.include,
    options.config.ignore,
    options.config.build.directory,
    options.exports ?? [],
  );
};

export const sliceWorkspacePackages = (
  sourcePackages: readonly WorkspacePackage[],
  options: PackageSelection,
): readonly WorkspacePackage[] => {
  const sliced = sourcePackages
    .map((pkg) => slicePackage(pkg, options))
    .filter((pkg): pkg is WorkspacePackage => pkg !== null);
  const stdPkg =
    options.appendStd !== false && !sliced.some((p) => p.name === 'std')
      ? buildStdPackageEntry(options.stdPaths ?? options.keepModulePaths)
      : null;
  const withStd = stdPkg ? [...sliced, stdPkg] : sliced;
  return options.dropEmptyPackages
    ? (() => {
        const valid = new Set(withStd.map((p) => p.name));
        return withStd.map((pkg) => ({
          ...pkg,
          manifest: {
            ...pkg.manifest,
            dependencies: pkg.manifest.dependencies.filter((d) => valid.has(d.name)),
          },
        }));
      })()
    : withStd;
};
