import {
  readDefaults,
  readDependencies,
  workspacePackages,
  inputDiagnostic,
} from '../workspace/contract';
import { DEFAULT_WORKSPACE_LIMITS, DIRECTORY_DECLARATION_LIMITS } from '../workspace/limits';
import { readResourcePacks } from './packRead';
import { readExportAdapterInput } from '../exportInput';
import { parseDirectoryJson } from './json';
import {
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  type WorkspacePackage,
} from '../workspace';
import { libraryPackages } from '../workspace/graph/libraries';
import { deepFreeze } from '../../immutable';
import { DELIVERY_FORMAT_OPTIONS, isDeliveryFormat, supportsDeliveryOption } from './delivery';
import type { DirectoryWorkspace } from './contract';
import type { DirectoryPack } from './pack';
import { SDK_TARGETS, type SdkTarget } from '../../sdk/contract';
import {
  SettingsInputError,
  validateSettingsLayer,
  type AshfoxSettingsOverride,
} from '../../settings';
import { failWorkspaceConfig, readClosedRecord } from './validate';
import { isDeliveryPath, isSourceGlob } from '../workspace/path';

const EXCLUDED_SOURCES = ['.git', 'node_modules', '.ashfox'];
const RESERVED_OUTPUT_ROOTS = [...EXCLUDED_SOURCES, '.ashfoxworkspace'];

export const matchDirectoryPattern = (path: string, glob: string): boolean => {
  let expression = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        expression += '(?:.*/)?';
      } else expression += '.*';
    } else if (c === '*') expression += '[^/]*';
    else if (c === '?') expression += '[^/]';
    else expression += c.replace(/[.+^$()|]/g, '\\$&');
  }
  return new RegExp(expression + '$').test(path);
};

export const hasDirectoryPrefix = (path: string, prefixes: ReadonlySet<string>): boolean => {
  for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) {
    if (prefixes.has(path.slice(0, end))) return true;
  }
  return false;
};

const outputRoots = new WeakMap<DirectoryWorkspace, ReadonlySet<string>>();
export const isDirectorySource = (config: DirectoryWorkspace, path: string): boolean => {
  let excluded = outputRoots.get(config);
  if (!excluded) {
    excluded = new Set([
      ...EXCLUDED_SOURCES,
      config.build.directory,
      ...config.exports.map((e) => e.directory),
      ...(config.packs ?? []).map((p) => p.directory),
    ]);
    outputRoots.set(config, excluded);
  }
  if (hasDirectoryPrefix(path, excluded)) return false;
  return (
    path.endsWith('.ashfox') &&
    config.include.some((p) => matchDirectoryPattern(path, p)) &&
    !config.ignore.some((p) => matchDirectoryPattern(path, p))
  );
};

const validateExportAdapter = (entry: Record<string, unknown>, pointer: string): void => {
  const { name: _name, entry: _entry, directory: _directory, format, ...options } = entry;
  try {
    readExportAdapterInput({ target: format, ...options });
  } catch (error) {
    failWorkspaceConfig(
      pointer,
      'valid Minecraft export adapter',
      error instanceof Error ? error.message : error,
    );
  }
};

const exportKeysFor = (value: unknown): readonly string[] => {
  const base = ['name', 'entry', 'format', 'directory'];
  if (
    !value ||
    typeof value !== 'object' ||
    !('format' in value) ||
    !isDeliveryFormat(value.format)
  ) {
    return base;
  }
  const { required, optional } = DELIVERY_FORMAT_OPTIONS[value.format];
  return [...base, ...required, ...optional.filter((key) => key in value)];
};

const entryMatcher = (pkg: WorkspacePackage) => {
  const names = new Set(pkg.manifest.entries.map((e) => e.name));
  const lengths = [...new Set([...names].map((name) => name.length))];
  return (id: string) =>
    names.has(id) || lengths.some((n) => id[n] === '_' && names.has(id.slice(0, n)));
};

const readDirectoryExport = (
  value: unknown,
  index: number,
  packages: ReadonlyMap<string, (id: string) => boolean>,
  names: Set<string>,
): string => {
  const pointer = `/exports/${index}`;
  const entry = readClosedRecord(value, exportKeysFor(value), pointer);
  if ('modelPath' in entry && !isDeliveryPath(entry.modelPath)) {
    failWorkspaceConfig(`${pointer}/modelPath`, 'relative modelPath', entry.modelPath);
  }
  if (isDeliveryFormat(entry.format) && supportsDeliveryOption(entry.format, 'namespace')) {
    validateExportAdapter(entry, pointer);
  }
  const name = entry.name;
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/.test(name) || names.has(name)) {
    return failWorkspaceConfig(`${pointer}/name`, 'unique export id', name);
  }
  names.add(name);
  const directory = entry.directory;
  if (!isDeliveryPath(directory)) {
    return failWorkspaceConfig(`${pointer}/directory`, 'relative directory', directory);
  }
  if (!isDeliveryFormat(entry.format)) {
    failWorkspaceConfig(
      `${pointer}/format`,
      Object.keys(DELIVERY_FORMAT_OPTIONS).join(' | '),
      entry.format,
    );
  }
  const selector = readClosedRecord(entry.entry, ['packageName', 'entryName'], `${pointer}/entry`);
  const declared =
    typeof selector.packageName === 'string' ? packages.get(selector.packageName) : undefined;
  const entryMatched = typeof selector.entryName === 'string' && declared?.(selector.entryName);
  if (!entryMatched) {
    failWorkspaceConfig(`${pointer}/entry`, 'declared entry', JSON.stringify(selector));
  }
  return directory.toLowerCase();
};

const readWorkspacePackages = (record: Record<string, unknown>) => {
  try {
    const libraries =
      'libraries' in record
        ? readDependencies(record.libraries, DEFAULT_WORKSPACE_LIMITS)
        : undefined;
    const declarations = workspacePackages(
      record.packages,
      DIRECTORY_DECLARATION_LIMITS,
      libraries,
    );
    return {
      ...declarations,
      selections: {
        ...(libraries ? { libraries } : {}),
        ...('defaults' in record ? { defaults: readDefaults(record.defaults) } : {}),
      },
    };
  } catch (error) {
    return failWorkspaceConfig(
      '/packages',
      'valid package declarations',
      inputDiagnostic(error).message,
    );
  }
};

const readGlobs = (record: Record<string, unknown>, field: 'include' | 'ignore'): string[] => {
  const list = record[field];
  if (!Array.isArray(list) || list.length > 64 || list.some((glob) => !isSourceGlob(glob))) {
    failWorkspaceConfig(`/${field}`, 'up to 64 root-relative globs (*, **, ?)', list);
  }
  return list as string[];
};

const validatePackEntry = (pack: DirectoryPack, index: number, names: Set<string>): string => {
  if (
    typeof pack.name !== 'string' ||
    !/^[a-z][a-z0-9_]{0,47}$/.test(pack.name) ||
    names.has(pack.name)
  ) {
    failWorkspaceConfig(`/packs/${index}/name`, 'unique export/pack id', pack.name);
  }
  names.add(pack.name);
  if (!isDeliveryPath(pack.directory)) {
    failWorkspaceConfig(`/packs/${index}/directory`, 'relative directory', pack.directory);
  }
  return pack.directory.toLowerCase();
};

const validateOutputDirectories = (directories: readonly string[]): void => {
  const roots = new Set<string>(RESERVED_OUTPUT_ROOTS);
  const bad = [...directories].sort().some((dir) => {
    if (hasDirectoryPrefix(dir, roots)) return true;
    roots.add(dir);
    return false;
  });
  if (bad)
    failWorkspaceConfig(
      '/build',
      'disjoint output directories outside reserved paths',
      directories,
    );
};

const validateDeclaredSources = (
  result: DirectoryWorkspace,
  declared: ReadonlySet<string>,
): void => {
  if (!declared.size) failWorkspaceConfig('/packages', 'at least one entry', 'empty');
  for (const path of declared) {
    if (!isDirectorySource(result, path)) {
      failWorkspaceConfig(
        '/include',
        'declared source must be included, not ignored or under output',
        path,
      );
    }
  }
};

const readSdkTargets = (raw: unknown): readonly SdkTarget[] => {
  if (!Array.isArray(raw)) {
    return failWorkspaceConfig('/sdk', `array of ${SDK_TARGETS.join(' | ')}`, raw);
  }
  const list = raw as unknown[];
  const out: SdkTarget[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i += 1) {
    const val = list[i];
    if (typeof val !== 'string' || !SDK_TARGETS.includes(val as SdkTarget) || seen.has(val)) {
      return failWorkspaceConfig(`/sdk/${i}`, `unique ${SDK_TARGETS.join(' | ')}`, val);
    }
    seen.add(val);
    out.push(val as SdkTarget);
  }
  return out;
};

const readWorkspaceRecord = (source: string) => {
  const parsed = parseDirectoryJson(source, '.ashfoxworkspace');
  const isObj = parsed !== null && typeof parsed === 'object';
  const optKeys = ['packs', 'sdk', 'strictCues', 'settings', 'libraries', 'defaults'].filter(
    (k) => isObj && k in parsed,
  );
  const rootKeys = [
    'format',
    'version',
    'name',
    'packages',
    'include',
    'ignore',
    'build',
    'exports',
    ...optKeys,
  ];
  return { record: readClosedRecord(parsed, rootKeys, ''), optKeys: new Set(optKeys) };
};

const readValidatedBuildAndExports = (
  record: Record<string, unknown>,
  packages: readonly WorkspacePackage[],
) => {
  const build = readClosedRecord(record.build, ['directory'], '/build');
  if (!isDeliveryPath(build.directory)) {
    failWorkspaceConfig('/build/directory', 'non-root relative directory', build.directory);
  }
  if (!Array.isArray(record.exports)) {
    failWorkspaceConfig('/exports', 'array of exports', record.exports);
  }
  const names = new Set<string>();
  const directories = [(build.directory as string).toLowerCase()];
  const declared = new Map(packages.map((pkg) => [pkg.name, entryMatcher(pkg)]));
  (record.exports as unknown[]).forEach((value, index) =>
    directories.push(readDirectoryExport(value, index, declared, names)),
  );
  const packs = readResourcePacks(record.packs, record.exports as DirectoryWorkspace['exports']);
  packs.forEach((pack, index) => directories.push(validatePackEntry(pack, index, names)));
  validateOutputDirectories(directories);
  return { buildDir: build.directory as string, packs };
};

const readWorkspaceSettings = (raw: unknown): AshfoxSettingsOverride => {
  try {
    return validateSettingsLayer(raw, '.ashfoxworkspace');
  } catch (error) {
    if (error instanceof SettingsInputError) {
      failWorkspaceConfig(`/settings${error.pointer}`, error.expected, error.actual);
    }
    throw error;
  }
};

/** Validates and freezes a `.ashfoxworkspace` configuration document. */
export const readDirectoryWorkspace = (source: string): DirectoryWorkspace => {
  const { record, optKeys } = readWorkspaceRecord(source);
  if (record.format !== ASHFOX_WORKSPACE_FORMAT || record.version !== ASHFOX_WORKSPACE_VERSION) {
    failWorkspaceConfig(
      '/version',
      `root configuration version ${ASHFOX_WORKSPACE_VERSION}`,
      record.version,
    );
  }
  if (typeof record.name !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(record.name)) {
    failWorkspaceConfig('/name', 'project name', record.name);
  }
  const { packages, paths, selections } = readWorkspacePackages(record);
  const include = readGlobs(record, 'include');
  const ignore = readGlobs(record, 'ignore');
  if (include.length === 0) failWorkspaceConfig('/include', 'at least one pattern', 'empty');
  const { buildDir, packs } = readValidatedBuildAndExports(record, packages);
  const sdk = optKeys.has('sdk') ? readSdkTargets(record.sdk) : [];
  if (optKeys.has('strictCues') && typeof record.strictCues !== 'boolean') {
    failWorkspaceConfig('/strictCues', 'boolean', record.strictCues);
  }
  const settings = optKeys.has('settings') ? readWorkspaceSettings(record.settings) : undefined;
  const result: DirectoryWorkspace = deepFreeze({
    format: ASHFOX_WORKSPACE_FORMAT,
    version: ASHFOX_WORKSPACE_VERSION,
    name: record.name as string,
    ...selections,
    packages,
    include,
    ignore,
    build: { directory: buildDir },
    exports: record.exports as DirectoryWorkspace['exports'],
    ...(optKeys.has('packs') ? { packs } : {}),
    ...(optKeys.has('sdk') ? { sdk } : {}),
    ...(optKeys.has('strictCues') ? { strictCues: record.strictCues as boolean } : {}),
    ...(settings ? { settings } : {}),
  });
  validateDeclaredSources(result, paths);
  libraryPackages(result, []);
  return result;
};
