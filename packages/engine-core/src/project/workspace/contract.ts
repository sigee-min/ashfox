import {
  compareText,
  isDenseContractArray,
  isClosedContractRecord,
  hasExactContractKeys,
} from '@ashfox/internal-contracts';
import { errorDiagnostic, errorMessage, syntheticSourceRef, type SourceRef } from './diagnostic';
import {
  workspaceBudgetRule,
  WorkspaceSourceBudget,
  type WorkspaceBudgetKind,
  type WorkspaceLimits,
} from './limits';
import {
  normalizePackageRoot,
  normalizeLogicalPath,
  isSourcePath,
  assertUniqueLogicalPaths,
  joinLogicalPath,
} from './path';
import { deepFreeze } from '../../immutable';
import { validateWorkspacePbrAssets, type WorkspacePbrAsset } from './pbrAssets';

export const ASHFOX_WORKSPACE_FORMAT = 'ashfox-workspace' as const;
export const ASHFOX_PACKAGE_FORMAT = 'ashfox-package' as const;
export const ASHFOX_WORKSPACE_VERSION = 1 as const;
export const ASHFOX_PACKAGE_VERSION = 1 as const;
export const ASHFOX_MODEL_GRAMMAR = 'ashfox 1' as const;
export const ASHFOX_WORKSPACE_COMPILER_FINGERPRINT = 'ashfox-asset-compiler:v2' as const;

export type Sha256Digest = `sha256:${string}`;

export interface WorkspaceFile {
  readonly path: string;
  readonly source: string;
}

export interface AssetEntry {
  readonly name: string;
  /** Path relative to the owning package root. */
  readonly path: string;
}

export interface ModuleDeclaration {
  /** Import specifier exposed by the package, for example `./anatomy`. */
  readonly subpath: string;
  /** Path relative to the owning package root. */
  readonly path: string;
}

export const CAPABILITIES = [
  'camera',
  'look',
  'sound',
  'vfx_textures',
  'structure_surfaces',
  'terrain_surfaces',
  'ambient',
  'ambience',
  'water',
  'fixtures',
] as const;
export type Capability = (typeof CAPABILITIES)[number];
export type Defaults = Partial<Record<Capability, string>>;

export interface PackageDependency {
  readonly as?: string;
  readonly name: string;
}

export interface PackageManifest {
  readonly defaults?: Defaults;
  readonly format: typeof ASHFOX_PACKAGE_FORMAT;
  readonly version: typeof ASHFOX_PACKAGE_VERSION;
  readonly entries: readonly AssetEntry[];
  readonly modules: readonly ModuleDeclaration[];
  readonly dependencies: readonly PackageDependency[];
}

export interface WorkspacePackage {
  readonly name: string;
  /** Normalized logical path. An empty root denotes the workspace root. */
  readonly root: string;
  readonly manifest: PackageManifest;
}

export interface WorkspaceManifest {
  readonly format: typeof ASHFOX_WORKSPACE_FORMAT;
  readonly version: typeof ASHFOX_WORKSPACE_VERSION;
  readonly packages: readonly WorkspacePackage[];
}

export interface AuthoredAssetWorkspace {
  readonly files: readonly WorkspaceFile[];
  readonly manifest: WorkspaceManifest;
  readonly assets?: readonly WorkspacePbrAsset[];
}

/** Compiler-derived ABI input. It is intentionally not part of the source authority. */
export interface WorkspaceAbiExport {
  readonly name: string;
  readonly signature: string;
}

/** Import records produced by the canonical Ashfox parser, not re-parsed here. */
export interface WorkspaceParsedImport {
  readonly packageName: string;
  readonly path: string;
  readonly specifier: string;
  readonly alias: string | null;
  readonly source: SourceRef;
}

class InputError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly source?: SourceRef,
  ) {
    super(message);
  }
}

export const inputDiagnostic = (error: unknown) => {
  if (!(error instanceof InputError) && !(error instanceof Error && 'code' in error)) throw error;
  return error instanceof InputError
    ? errorDiagnostic(error.code, error.message, error.source)
    : errorDiagnostic(
        'workspace.contract.invalid',
        errorMessage(error, 'Invalid workspace input.'),
      );
};

const record = (value: unknown, ...keys: string[]) => {
  if (!isClosedContractRecord(value) || !hasExactContractKeys(value, new Set(keys)))
    throw new InputError('workspace.contract.record', 'Expected exactly ' + keys.join(', ') + '.');
  return value;
};

const list = (
  value: unknown,
  kind: WorkspaceBudgetKind,
  remaining: number,
  limits: WorkspaceLimits,
): unknown[] => {
  const invalid = new InputError(
    'workspace.contract.array',
    'Expected a dense array for ' + kind + '.',
  );
  let length: number;
  try {
    if (!Array.isArray(value)) throw invalid;
    length = value.length;
  } catch {
    throw invalid;
  }
  if (length > remaining) {
    const rule = workspaceBudgetRule(kind, limits);
    throw new InputError(rule.code, rule.message);
  }
  if (!isDenseContractArray(value, length)) throw invalid;
  return value;
};

const ordered = <T>(items: T[], key: (item: T) => string, field: string): T[] => {
  const keys = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (keys.has(id))
      throw new InputError(
        'workspace.contract.duplicate_' + field,
        'Duplicate ' + field + ': ' + id,
      );
    keys.add(id);
  }
  return items.sort((a, b) => compareText(key(a), key(b)));
};

const packageName = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(value)
  )
    throw new InputError(
      'workspace.contract.package_name',
      'Expected a normalized lowercase package name.',
    );
  return value;
};

const sourcePath = (path: unknown): string => {
  if (!isSourcePath(path) || !path.endsWith('.ashfox'))
    throw new InputError(
      'workspace.contract.path',
      'Expected a relative .ashfox path: ' + String(path),
    );
  return path;
};

export const isEntryIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value);

const entry = (value: unknown): AssetEntry => {
  const { name, path } = record(value, 'name', 'path');
  if (!isEntryIdentifier(name))
    throw new InputError('workspace.contract.identifier', 'Expected an ASCII entry identifier.');
  return { name, path: sourcePath(path) };
};

const moduleDeclaration = (value: unknown): ModuleDeclaration => {
  const { subpath, path } = record(value, 'subpath', 'path');
  if (typeof subpath !== 'string' || !subpath.startsWith('./') || !isSourcePath(subpath.slice(2)))
    throw new InputError('workspace.contract.subpath', 'Expected a package-local ./ subpath.');
  return { subpath, path: sourcePath(path) };
};

export const readDefaults = (value: unknown): Defaults => {
  if (!isClosedContractRecord(value))
    throw new InputError('workspace.defaults', 'Expected a defaults map');
  const defaults: Defaults = {};
  for (const key of Object.keys(value).sort(compareText)) {
    const capability = CAPABILITIES.find((c) => c === key);
    const spec = value[key];
    if (!capability || typeof spec !== 'string' || !spec)
      throw new InputError('workspace.defaults', 'Invalid default capability ' + key);
    defaults[capability] = spec;
  }
  return defaults;
};

export const readDependencies = (value: unknown, limits: WorkspaceLimits) => {
  const dependencies = list(value, 'dependencies', limits.maxDependencies, limits).map((d) => {
    const alias = isClosedContractRecord(d) && 'as' in d;
    const item = record(d, 'name', ...(alias ? ['as'] : []));
    return { name: packageName(item.name), ...(alias ? { as: packageName(item.as) } : {}) };
  });
  ordered(dependencies, (d) => d.as ?? d.name, 'alias');
  return ordered(dependencies, (d) => d.name, 'dependency');
};

/** Both directory configuration and compiler inputs use the same closed declarations. */
export const workspacePackages = (
  value: unknown,
  limits: WorkspaceLimits,
  libraries: readonly PackageDependency[] = [],
) => {
  let entriesLeft = limits.maxEntries;
  let modulesLeft = limits.maxModules;
  const packages = list(value, 'packages', limits.maxPackages, limits).map(
    (raw): WorkspacePackage => {
      const pkg = record(raw, 'name', 'root', 'manifest');
      const name = packageName(pkg.name);
      if (typeof pkg.root !== 'string')
        throw new InputError('workspace.contract.path', 'Expected a package root.');
      const root = normalizePackageRoot(pkg.root);
      const hasDefaults = isClosedContractRecord(pkg.manifest) && 'defaults' in pkg.manifest;
      const m = record(
        pkg.manifest,
        'format',
        'version',
        'entries',
        'modules',
        'dependencies',
        ...(hasDefaults ? ['defaults'] : []),
      );
      if (m.format !== ASHFOX_PACKAGE_FORMAT || m.version !== ASHFOX_PACKAGE_VERSION)
        throw new InputError(
          'workspace.contract.package_manifest',
          'Invalid package format or version for ' + name,
        );
      const entries = ordered(
        list(m.entries, 'entries', entriesLeft, limits).map(entry),
        (e) => e.name,
        'entry',
      );
      entriesLeft -= entries.length;
      const modules = ordered(
        list(m.modules, 'modules', modulesLeft, limits).map(moduleDeclaration),
        (m) => m.subpath,
        'module',
      );
      modulesLeft -= modules.length;
      const dependencies = readDependencies(m.dependencies, limits);
      return {
        name,
        root,
        manifest: {
          format: m.format,
          version: m.version,
          entries,
          modules,
          dependencies,
          ...(hasDefaults ? { defaults: readDefaults(m.defaults) } : {}),
        },
      };
    },
  );
  const sorted = ordered(packages, (p) => p.name, 'package');
  return { packages: sorted, paths: declaredPaths(sorted, libraries) };
};

const overlappingRoots = (pkg: WorkspacePackage, other: WorkspacePackage): boolean => {
  if (pkg === other) return false;
  if (
    (!pkg.root && other.root && !other.manifest.entries.length) ||
    (!other.root && pkg.root && !pkg.manifest.entries.length)
  )
    return false;
  const root = pkg.root.toLowerCase();
  const candidate = other.root.toLowerCase();
  return !root || root === candidate || candidate.startsWith(root + '/');
};

const declaredPaths = (
  packages: readonly WorkspacePackage[],
  libraries: readonly PackageDependency[],
) => {
  const names = new Set([...packages, ...libraries].map((p) => p.name));
  const paths = new Set<string>();
  const folded = new Set<string>();
  for (const pkg of packages) {
    for (const [key, target] of Object.entries(pkg.manifest.defaults ?? {})) {
      if (!pkg.manifest.modules.some((m) => m.subpath === target))
        throw new InputError(
          'workspace.defaults',
          'Unexported ' + key + ' default ' + target + ' of ' + pkg.name,
        );
    }
    for (const dep of pkg.manifest.dependencies) {
      if ((dep.as ?? dep.name) === pkg.name && dep.name !== pkg.name)
        throw new InputError('workspace.package.alias', 'Ambiguous alias ' + pkg.name);
      if (!names.has(dep.name))
        throw new InputError(
          'workspace.package.dependency_missing',
          'Missing dependency ' + dep.name + ' of ' + pkg.name,
          syntheticSourceRef('.ashfoxworkspace', pkg.name),
        );
    }
    if (packages.some((other) => overlappingRoots(pkg, other)))
      throw new InputError('workspace.package.overlap', 'Overlapping package root: ' + pkg.name);
    for (const item of [...pkg.manifest.entries, ...pkg.manifest.modules]) {
      const path = joinLogicalPath(pkg.root, item.path);
      const key = path.toLowerCase();
      if (folded.has(key))
        throw new InputError('workspace.file.duplicate', 'Multiple owners of ' + path);
      folded.add(key);
      paths.add(path);
    }
  }
  return paths;
};

const workspaceFiles = (value: unknown, limits: WorkspaceLimits) => {
  const budget = new WorkspaceSourceBudget(limits);
  return list(value, 'files', limits.maxFiles, limits).map((item) => {
    const file = record(item, 'path', 'source');
    let path: string;
    try {
      if (typeof file.path !== 'string') throw new TypeError('Expected a file path.');
      path = normalizeLogicalPath(file.path, limits.maxPathCodeUnits);
    } catch (error) {
      throw new InputError('workspace.contract.path', errorMessage(error, 'Invalid file path.'));
    }
    const source = file.source;
    if (typeof source !== 'string' || !source.trim())
      throw new InputError(
        'workspace.contract.source_empty',
        'Expected source text at ' + path,
        syntheticSourceRef(path),
      );
    try {
      budget.charge(source);
    } catch (error) {
      throw new InputError(
        'workspace.contract.utf8',
        errorMessage(error, 'Invalid source text.'),
        syntheticSourceRef(path),
      );
    }
    const violation = budget.violations[0];
    if (violation)
      throw new InputError(violation.code, violation.message, syntheticSourceRef(path));
    return { path, source };
  });
};

export const localWorkspace = (input: unknown, limits: WorkspaceLimits): AuthoredAssetWorkspace => {
  if (!isClosedContractRecord(input)) {
    throw new InputError('workspace.contract.record', 'Expected a closed workspace record.');
  }
  const inputKeys = Object.keys(input);
  const validKeys =
    inputKeys.every((k) => k === 'manifest' || k === 'files' || k === 'assets') &&
    'manifest' in input &&
    'files' in input;
  if (!validKeys) {
    throw new InputError(
      'workspace.contract.record',
      'Expected manifest, files (and optional assets).',
    );
  }
  const raw = input as Record<string, unknown>;
  const { format, version, packages } = record(raw.manifest, 'format', 'version', 'packages');
  if (format !== ASHFOX_WORKSPACE_FORMAT || version !== ASHFOX_WORKSPACE_VERSION)
    throw new InputError('workspace.contract.manifest', 'Invalid workspace format or version.');
  const declarations = workspacePackages(packages, limits);
  const manifest: WorkspaceManifest = { format, version, packages: declarations.packages };
  const expected = declarations.paths;
  const files = workspaceFiles(raw.files, limits);
  try {
    assertUniqueLogicalPaths(files.map((f) => f.path));
  } catch (error) {
    throw new InputError(
      'workspace.file.duplicate',
      errorMessage(error, 'Duplicate workspace file.'),
    );
  }
  for (const { path } of files) {
    if (!expected.delete(path))
      throw new InputError(
        'workspace.file.undeclared',
        'Undeclared source: ' + path,
        syntheticSourceRef(path),
      );
  }
  for (const path of expected)
    throw new InputError(
      'workspace.file.missing',
      'Missing declared source: ' + path,
      syntheticSourceRef(path),
    );
  let assets: readonly WorkspacePbrAsset[] | undefined;
  if (raw.assets !== undefined) {
    try {
      assets = validateWorkspacePbrAssets(raw.assets, limits.maxPathCodeUnits);
    } catch (error) {
      throw new InputError(
        'workspace.asset.invalid',
        errorMessage(error, 'Invalid workspace PBR assets.'),
      );
    }
  }
  const sortedFiles = files.sort((a, b) => compareText(a.path, b.path));
  return deepFreeze(
    assets && assets.length > 0
      ? { files: sortedFiles, manifest, assets }
      : { files: sortedFiles, manifest },
  );
};
