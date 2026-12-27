import { providers } from '../../stdlib/providers';
import type { DirectoryWorkspace } from '../../directory/contract';
import { SourceFailureError } from '../../source/failure';
import {
  CAPABILITIES,
  type Capability,
  type WorkspacePackage,
  type Defaults,
  type PackageDependency,
} from '../contract';
import { virtualLibrarySpecifierFromPath } from '../../stdlib/resolve';
import { packageSpecifier, dependencyTarget } from './resolve';

type Packages = readonly WorkspacePackage[];
const reject = (message: string, file = '.ashfoxworkspace'): never => {
  throw new SourceFailureError([{ code: 'workspace.library', file, message }]);
};
const visible = (dep: PackageDependency) => dep.as ?? dep.name;
const sourcePath = (pkg: WorkspacePackage, path: string) =>
  pkg.root ? pkg.root + '/' + path : path;

const catalogPackages = (paths: Iterable<string>, local: Packages) => {
  const files = [...paths];
  return providers
    .filter((p) => !local.some((l) => l.name === p.name))
    .map(({ name, root, manifest }): WorkspacePackage => {
      const modules = files.flatMap((file) => {
        const spec = virtualLibrarySpecifierFromPath(file);
        if (!spec?.startsWith(name + '/')) return [];
        return [{ subpath: '.' + spec.slice(name.length), path: file.slice(root.length + 1) }];
      });
      return { name, root, manifest: { ...manifest, modules } };
    });
};

const dependencyClosure = (
  libraries: readonly PackageDependency[],
  all: ReadonlyMap<string, WorkspacePackage>,
) => {
  const active = new Set<string>();
  const selected = new Set<WorkspacePackage>();
  const visit = (name: string) => {
    const pkg = all.get(name) ?? reject('Missing library ' + name);
    if (active.has(name)) reject('Library dependency cycle: ' + [...active, name].join(' -> '));
    if (selected.has(pkg)) return;
    if (active.size >= 64) reject('Library dependency depth exceeded at ' + name);
    active.add(name);
    for (const dep of pkg.manifest.dependencies) visit(dep.name);
    active.delete(name);
    selected.add(pkg);
  };
  for (const dep of libraries) visit(dep.name);
  return selected;
};

const selections = (
  config: Pick<DirectoryWorkspace, 'packages' | 'libraries' | 'defaults'>,
  all: ReadonlyMap<string, WorkspacePackage>,
) => {
  const chosen = new Map<WorkspacePackage, Defaults>();
  const libraries = config.libraries ?? [];
  for (const key of CAPABILITIES) {
    const choice = config.defaults?.[key];
    const candidates = libraries.filter((d) => all.get(d.name)?.manifest.defaults?.[key]);
    if (!choice && candidates.length > 1)
      reject('Ambiguous default ' + key + ': ' + candidates.map(visible).join(', '));
    const dep = choice ? candidates.find((d) => visible(d) === choice) : candidates[0];
    if (!dep) {
      if (choice) reject('Unselected provider or missing capability ' + key + ' on ' + choice);
      continue;
    }
    const pkg = all.get(dep.name)!;
    const subpath = pkg.manifest.defaults![key]!;
    chosen.set(pkg, { ...chosen.get(pkg), [key]: subpath });
  }
  return chosen;
};

const projectDependencies = (pkg: WorkspacePackage, libraries: readonly PackageDependency[]) => {
  const dependencies = [...(pkg.manifest.dependencies ?? [])];
  for (const dep of libraries) {
    if (dep.name === pkg.name) continue;
    const other = dependencies.find((d) => visible(d) === visible(dep) || d.name === dep.name);
    if (
      visible(dep) === pkg.name ||
      (other && (other.name !== dep.name || visible(other) !== visible(dep)))
    )
      reject('Ambiguous library alias ' + visible(dep) + ' in ' + pkg.name);
    if (!other) dependencies.push(dep);
  }
  return dependencies;
};

/** One closed set of package views for compiler imports and default edges. */
export const bindLibraries = (
  config: Pick<DirectoryWorkspace, 'packages' | 'libraries' | 'defaults'>,
  paths: Iterable<string>,
) => {
  const libraries = config.libraries ?? [];
  const catalog = catalogPackages(paths, config.packages);
  const all = new Map([...config.packages, ...catalog].map((p) => [p.name, p]));
  const selected = dependencyClosure(libraries, all);
  const chosen = selections(config, all);
  const packages = [...config.packages, ...catalog.filter((p) => selected.has(p))].map((pkg) => {
    const { defaults: _, ...manifest } = pkg.manifest;
    const dependencies = selected.has(pkg)
      ? manifest.dependencies
      : projectDependencies(pkg, libraries);
    const selectedDefaults = chosen.get(pkg);
    const defaults =
      selectedDefaults &&
      Object.fromEntries(
        Object.entries(selectedDefaults).filter(([, subpath]) =>
          manifest.modules.some((m) => m.subpath === subpath),
        ),
      );
    return { ...pkg, manifest: { ...manifest, dependencies, ...(defaults ? { defaults } : {}) } };
  });
  return { packages, selected };
};

export const libraryPackages = (
  config: Parameters<typeof bindLibraries>[0],
  paths: Iterable<string>,
): Packages => bindLibraries(config, paths).packages;

const packageOwner = (packages: Packages, path: string) =>
  packages.find((p) => p.root && path.startsWith(p.root + '/')) ?? packages.find((p) => !p.root);

const exportedModule = (packages: Packages, name: string | undefined, subpath: string) => {
  const target = packages.find((p) => p.name === name);
  const mod = target?.manifest.modules.find((m) => m.subpath === subpath);
  return target && mod ? sourcePath(target, mod.path) : null;
};

export const packageTarget = (packages: Packages, owner: string, specifier: string) => {
  const parsed = packageSpecifier(specifier);
  const from = packageOwner(packages, owner);
  return parsed && from
    ? exportedModule(packages, dependencyTarget(from, parsed.packageName), parsed.subpath)
    : null;
};

export const workspaceTarget = (
  { packages, libraries = [] }: Pick<DirectoryWorkspace, 'packages' | 'libraries'>,
  specifier: string,
) => {
  const parsed = packageSpecifier(specifier);
  if (!parsed) return null;
  const alias = libraries.find((d) => visible(d) === parsed.packageName);
  if (!alias && libraries.some((d) => d.name === parsed.packageName)) return null;
  return exportedModule(packages, alias?.name ?? parsed.packageName, parsed.subpath);
};

export const defaultPath = (packages: Packages, capability: Capability, requester: string) => {
  const provider = packages.find((p) => p.manifest.defaults?.[capability]);
  const subpath = provider?.manifest.defaults?.[capability];
  return (
    (provider && subpath && exportedModule(packages, provider.name, subpath)) ||
    reject('Missing default capability ' + capability + ' requested by ' + requester, requester)
  );
};

/** Tooling with a read callback binds the selected provider's declared defaults. */
export const catalogReader = (
  read: (path: string) => string | undefined,
  libraries: readonly PackageDependency[],
) => {
  const paths = providers.flatMap((provider) =>
    Object.values(provider.manifest.defaults).map(
      (subpath) => provider.root + subpath.slice(1) + '.ashfox',
    ),
  );
  return Object.assign((path: string) => read(path), {
    packages: libraryPackages({ libraries, packages: [] }, paths),
  });
};
