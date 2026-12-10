import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildFailure, loadBundledStdLibrary } from '@ashfox/asset-build';
import { compareText } from '@ashfox/internal-contracts';
import {
  describeVirtualModule,
  filterVirtualLibraries,
  formatDidYouMean,
  listVirtualLibraries,
  searchVirtualLibraries,
  type VirtualModuleDescription,
} from '@ashfox/engine-core';
import { formatCliResult } from '../onboarding/cli';
import {
  formatModuleListText,
  formatNamespacesText,
  formatSearchResultsText,
  toModuleSummary,
  toSearchMatchSummary,
  type LibraryModuleSummary,
  type LibraryNamespaceSummary,
} from './format';
import { buildLibraryCatalog } from './catalog';

const DEFAULT_SEARCH_LIMIT = 20;

interface LibraryFlags {
  json: boolean;
  force: boolean;
  toDir: string;
  workspaces: string[];
  domain?: string;
  kind?: string;
  limit?: number;
}

interface ParsedLibraryArgs {
  readonly action: 'namespaces' | 'list' | 'catalog' | 'show' | 'eject' | 'search';
  readonly namespace?: string;
  readonly target?: string;
  readonly toDir: string;
  readonly force: boolean;
  readonly json: boolean;
  readonly workspaces: readonly string[];
  readonly domain?: string;
  readonly kind?: string;
  readonly limit?: number;
}

const USAGE =
  'Usage: ashfox library list [--json] | ashfox library [ns] search <query> [--domain <d>] [--kind <k>] [--limit <n>] [--json] | ashfox library <ns> list [prefix] [--json] | catalog [--workspace <path>] [--json] | show <module> [--json] | eject <module> [--to <dir>] [--force] [--json]';

const readOptionValue = (args: readonly string[], index: number, flag: string): string => {
  const val = args[index + 1];
  if (!val || val.startsWith('--')) {
    throw new BuildFailure('cli.arguments', `Missing value after ${flag}`, 2);
  }
  return val;
};

const readSearchFlag = (
  args: readonly string[],
  index: number,
  state: LibraryFlags,
): number | null => {
  const arg = args[index]!;
  if (arg === '--domain' || arg === '--kind') {
    const field = arg === '--domain' ? 'domain' : 'kind';
    if (state[field] !== undefined) throw new BuildFailure('cli.arguments', `Duplicate ${arg}`, 2);
    state[field] = readOptionValue(args, index, arg);
    return index + 1;
  }
  if (arg === '--limit') {
    if (state.limit !== undefined) throw new BuildFailure('cli.arguments', 'Duplicate --limit', 2);
    const parsed = Number(readOptionValue(args, index, arg));
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new BuildFailure(
        'cli.arguments',
        'Invalid --limit value; expected a positive integer',
        2,
      );
    }
    state.limit = parsed;
    return index + 1;
  }
  return null;
};

const readLibraryFlag = (args: readonly string[], index: number, state: LibraryFlags): number => {
  const arg = args[index]!;
  if (arg === '--json') {
    if (state.json) throw new BuildFailure('cli.arguments', 'Duplicate --json', 2);
    state.json = true;
    return index;
  }
  if (arg === '--force') {
    if (state.force) throw new BuildFailure('cli.arguments', 'Duplicate --force', 2);
    state.force = true;
    return index;
  }
  if (arg === '--to') {
    state.toDir = readOptionValue(args, index, '--to');
    return index + 1;
  }
  if (arg === '--workspace') {
    state.workspaces.push(readOptionValue(args, index, '--workspace'));
    return index + 1;
  }
  const searchIdx = readSearchFlag(args, index, state);
  if (searchIdx !== null) return searchIdx;
  throw new BuildFailure('cli.arguments', `Unknown option "${arg}" for ashfox library`, 2);
};

const hasSearchFlags = (flags: LibraryFlags): boolean =>
  flags.domain !== undefined || flags.kind !== undefined || flags.limit !== undefined;

const hasEjectFlags = (flags: LibraryFlags): boolean =>
  flags.force || flags.toDir !== 'assets/module';

const hasCatalogFlags = (flags: LibraryFlags): boolean => flags.workspaces.length > 0;

const parseNamespacedArgs = (
  positionals: readonly string[],
  flags: LibraryFlags,
): ParsedLibraryArgs => {
  const [ns, sub, target] = positionals;
  if (
    sub === 'catalog' &&
    positionals.length === 2 &&
    !hasEjectFlags(flags) &&
    !hasSearchFlags(flags)
  ) {
    return { action: 'catalog', namespace: ns, ...flags };
  }
  if (hasCatalogFlags(flags)) throw new BuildFailure('cli.arguments', USAGE, 2);
  if (sub === 'search' && positionals.length === 3 && !hasEjectFlags(flags)) {
    return { action: 'search', namespace: ns, target, ...flags };
  }
  if (
    sub === 'list' &&
    positionals.length <= 3 &&
    !hasEjectFlags(flags) &&
    !hasSearchFlags(flags)
  ) {
    return { action: 'list', namespace: ns, target, ...flags };
  }
  if (
    sub === 'show' &&
    positionals.length === 3 &&
    !hasEjectFlags(flags) &&
    !hasSearchFlags(flags)
  ) {
    return { action: 'show', namespace: ns, target, ...flags };
  }
  if (sub === 'eject' && positionals.length === 3 && !hasSearchFlags(flags)) {
    return { action: 'eject', namespace: ns, target, ...flags };
  }
  throw new BuildFailure('cli.arguments', USAGE, 2);
};

const parseLibraryArgs = (args: readonly string[]): ParsedLibraryArgs => {
  const flags: LibraryFlags = { json: false, force: false, toDir: 'assets/module', workspaces: [] };
  const positionals: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith('--')) i = readLibraryFlag(args, i, flags);
    else positionals.push(arg);
  }
  if (positionals.length === 0 || (positionals.length === 1 && positionals[0] === 'list')) {
    if (hasEjectFlags(flags) || hasSearchFlags(flags) || hasCatalogFlags(flags)) {
      throw new BuildFailure('cli.arguments', USAGE, 2);
    }
    return { action: 'namespaces', ...flags };
  }
  if (positionals[0] === 'search') {
    if (positionals.length !== 2 || hasEjectFlags(flags) || hasCatalogFlags(flags)) {
      throw new BuildFailure('cli.arguments', USAGE, 2);
    }
    return { action: 'search', target: positionals[1], ...flags };
  }
  return parseNamespacedArgs(positionals, flags);
};

const listNamespaces = (
  entries: ReadonlyMap<string, string>,
): readonly LibraryNamespaceSummary[] => {
  const descriptors = listVirtualLibraries(entries);
  const domains = [...new Set(descriptors.map((d) => d.domain))].sort(compareText);
  return [{ namespace: 'std', moduleCount: descriptors.length, domains }];
};

const assertKnownNamespace = (namespace: string, entries: ReadonlyMap<string, string>): void => {
  const namespaces = listNamespaces(entries).map((n) => n.namespace);
  if (namespaces.includes(namespace)) return;
  const suggestion = formatDidYouMean(namespace, namespaces);
  throw new BuildFailure(
    'library.unknown-namespace',
    `Unknown library namespace "${namespace}".${suggestion}`,
    2,
    undefined,
    "Hint: run 'ashfox library std list'",
  );
};

const resolveModuleDescription = (
  namespace: string,
  rawModule: string,
  entries: ReadonlyMap<string, string>,
): VirtualModuleDescription => {
  const normalized = rawModule.replace(/\.ashfox$/u, '').replace(/^\/+|\/+$/gu, '');
  const specifier = `${namespace}/${normalized}`;
  const source = entries.get(specifier);
  if (typeof source !== 'string') {
    const moduleIds = listVirtualLibraries(entries).map((d) => d.id);
    const suggestion = formatDidYouMean(normalized, moduleIds);
    throw new BuildFailure(
      'library.unknown-module',
      `Unknown module "${rawModule}" in namespace "${namespace}".${suggestion}`,
      2,
      undefined,
      "Hint: run 'ashfox library std list'",
    );
  }
  return describeVirtualModule(specifier, source);
};

const executeList = (
  namespace: string,
  prefix: string | undefined,
  entries: ReadonlyMap<string, string>,
  json: boolean,
): void => {
  const cleanPrefix = prefix ? prefix.replace(/^\/+|\/+$/gu, '') : undefined;
  const summaries: readonly LibraryModuleSummary[] = filterVirtualLibraries(
    entries,
    cleanPrefix,
  ).map((descriptor) => {
    const source = entries.get(descriptor.specifier) ?? '';
    return toModuleSummary(describeVirtualModule(descriptor.specifier, source));
  });
  if (json) {
    process.stdout.write(
      formatCliResult('library', true, {
        namespace,
        prefix: cleanPrefix ?? null,
        modules: summaries,
      }),
    );
    return;
  }
  process.stdout.write(formatModuleListText(namespace, summaries));
};

const executeShow = (namespace: string, desc: VirtualModuleDescription, json: boolean): void => {
  if (json) {
    process.stdout.write(
      formatCliResult('library', true, {
        namespace,
        ...toModuleSummary(desc),
        logicalPath: desc.logicalPath,
        imports: desc.imports,
        detailedExports: desc.exports,
        detailedParams: desc.params,
        source: desc.source,
      }),
    );
    return;
  }
  process.stdout.write(desc.source.endsWith('\n') ? desc.source : `${desc.source}\n`);
};

const cleanupStagingDir = (staging: string): void => {
  try {
    fs.rmSync(staging, { recursive: true, force: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Warning: failed to remove staging directory ${staging}: ${detail}\n`);
  }
};

const publishEjectedSource = (destination: string, source: string, force: boolean): boolean => {
  const parent = path.dirname(destination);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, '.ashfox-eject-'));
  const staged = path.join(staging, 'source');
  try {
    fs.writeFileSync(staged, source, { encoding: 'utf8', flag: 'wx', flush: true });
    if (force) {
      const existed = fs.lstatSync(destination, { throwIfNoEntry: false }) !== undefined;
      fs.renameSync(staged, destination);
      return existed;
    }
    try {
      // The hard link publishes complete bytes without a check-then-create race.
      fs.linkSync(staged, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new BuildFailure(
        'library.eject-exists',
        `Destination file already exists: ${destination}`,
        2,
        undefined,
        'Hint: pass --force to overwrite or choose a different --to directory',
      );
    }
    return false;
  } finally {
    cleanupStagingDir(staging);
  }
};

const executeEject = (
  namespace: string,
  desc: VirtualModuleDescription,
  toDir: string,
  force: boolean,
  json: boolean,
): void => {
  const name = path.posix.basename(desc.id);
  const destination = path.resolve(toDir, `${name}.ashfox`);
  const existed = publishEjectedSource(destination, desc.source, force);
  if (json) {
    process.stdout.write(
      formatCliResult('library', true, {
        namespace,
        module: desc.id,
        specifier: desc.specifier,
        path: destination,
        overwritten: existed,
      }),
    );
    return;
  }
  process.stdout.write(`Ejected ${desc.specifier} to ${destination}\n`);
};

const executeSearch = (parsed: ParsedLibraryArgs, entries: ReadonlyMap<string, string>): void => {
  const query = parsed.target ?? '';
  const limit = parsed.limit ?? DEFAULT_SEARCH_LIMIT;
  const allMatches = searchVirtualLibraries(entries, query, {
    namespace: parsed.namespace,
    domain: parsed.domain,
    kind: parsed.kind,
  });
  const summaries = allMatches.slice(0, limit).map(toSearchMatchSummary);
  if (parsed.json) {
    process.stdout.write(
      formatCliResult('library', true, {
        namespace: parsed.namespace ?? null,
        query,
        domain: parsed.domain ?? null,
        kind: parsed.kind ?? null,
        limit,
        totalMatches: allMatches.length,
        matches: summaries,
      }),
    );
    return;
  }
  process.stdout.write(
    formatSearchResultsText(query, summaries, allMatches.length, parsed.namespace),
  );
};

const executeCatalog = (
  namespace: string,
  workspaces: readonly string[],
  entries: ReadonlyMap<string, string>,
  json: boolean,
): void => {
  const modules = buildLibraryCatalog(entries, workspaces);
  if (json) {
    process.stdout.write(
      formatCliResult('library', true, {
        namespace,
        workspaces,
        modules,
      }),
    );
    return;
  }
  process.stdout.write(formatModuleListText(namespace, modules));
};

export const runLibraryCommand = (args: readonly string[]): void => {
  const parsed = parseLibraryArgs(args);
  const entries = loadBundledStdLibrary();
  if (parsed.action === 'namespaces') {
    const namespaces = listNamespaces(entries);
    if (parsed.json) {
      process.stdout.write(formatCliResult('library', true, { namespaces }));
    } else {
      process.stdout.write(formatNamespacesText(namespaces));
    }
    return;
  }
  if (parsed.action === 'search') {
    if (parsed.namespace !== undefined) assertKnownNamespace(parsed.namespace, entries);
    executeSearch(parsed, entries);
    return;
  }
  const ns = parsed.namespace!;
  assertKnownNamespace(ns, entries);
  if (parsed.action === 'list') {
    executeList(ns, parsed.target, entries, parsed.json);
    return;
  }
  if (parsed.action === 'catalog') {
    executeCatalog(ns, parsed.workspaces, entries, parsed.json);
    return;
  }
  const desc = resolveModuleDescription(ns, parsed.target!, entries);
  if (parsed.action === 'show') {
    executeShow(ns, desc, parsed.json);
    return;
  }
  executeEject(ns, desc, parsed.toDir, parsed.force, parsed.json);
};
