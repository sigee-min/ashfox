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
import {
  LIBRARY_ACTIONS,
  LIBRARY_OPTIONS,
  type LibraryAction,
  type LibraryOptionFlag,
} from '../commands/usage';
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

const DEFAULT_EJECT_DIR = 'assets/module';
const DEFAULT_SEARCH_LIMIT = 20;

interface LibraryFlags {
  readonly supplied: Set<LibraryOptionFlag>;
  json: boolean;
  force: boolean;
  toDir?: string;
  workspaces: string[];
  domain?: string;
  kind?: string;
  limit?: number;
}

interface ResolvedLibraryPositionals {
  readonly action: LibraryAction;
  readonly namespace?: string;
  readonly target?: string;
}

interface ParsedLibraryArgs extends ResolvedLibraryPositionals {
  readonly toDir: string;
  readonly force: boolean;
  readonly json: boolean;
  readonly workspaces: readonly string[];
  readonly domain?: string;
  readonly kind?: string;
  readonly limit?: number;
}

const USAGE = `Usage: ${Object.values(LIBRARY_ACTIONS)
  .map((spec) => spec.usage)
  .join(' | ')}`;

const isLibraryOptionFlag = (value: string): value is LibraryOptionFlag =>
  Object.hasOwn(LIBRARY_OPTIONS, value);

const readOptionValue = (args: readonly string[], index: number, flag: string): string => {
  const val = args[index + 1];
  if (!val || val.startsWith('--')) {
    throw new BuildFailure('cli.arguments', `Missing value after ${flag}`, 2);
  }
  return val;
};

const readPositiveIntOption = (args: readonly string[], index: number, flag: string): number => {
  const parsed = Number(readOptionValue(args, index, flag));
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new BuildFailure(
      'cli.arguments',
      `Invalid ${flag} value; expected a positive integer`,
      2,
    );
  }
  return parsed;
};

const readLibraryFlag = (args: readonly string[], index: number, state: LibraryFlags): number => {
  const arg = args[index]!;
  if (!isLibraryOptionFlag(arg)) {
    throw new BuildFailure('cli.arguments', `Unknown option "${arg}" for ashfox library`, 2);
  }
  if (!LIBRARY_OPTIONS[arg].repeatable && state.supplied.has(arg)) {
    throw new BuildFailure('cli.arguments', `Duplicate ${arg}`, 2);
  }
  state.supplied.add(arg);
  if (arg === '--json') {
    state.json = true;
    return index;
  }
  if (arg === '--force') {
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
  if (arg === '--domain' || arg === '--kind') {
    state[arg === '--domain' ? 'domain' : 'kind'] = readOptionValue(args, index, arg);
    return index + 1;
  }
  state.limit = readPositiveIntOption(args, index, '--limit');
  return index + 1;
};

const NAMESPACED_ARITY: Readonly<
  Record<Exclude<LibraryAction, 'namespaces'>, readonly [number, number]>
> = Object.freeze({
  catalog: [2, 2],
  search: [3, 3],
  list: [2, 3],
  show: [3, 3],
  eject: [3, 3],
});

const resolveLibraryPositionals = (positionals: readonly string[]): ResolvedLibraryPositionals => {
  if (positionals.length === 0 || (positionals.length === 1 && positionals[0] === 'list')) {
    return { action: 'namespaces' };
  }
  if (positionals[0] === 'search') {
    if (positionals.length !== 2) throw new BuildFailure('cli.arguments', USAGE, 2);
    return { action: 'search', target: positionals[1] };
  }
  const [namespace, sub, target] = positionals;
  if (sub && Object.hasOwn(NAMESPACED_ARITY, sub)) {
    const action = sub as Exclude<LibraryAction, 'namespaces'>;
    const [minLen, maxLen] = NAMESPACED_ARITY[action];
    if (positionals.length >= minLen && positionals.length <= maxLen) {
      return { action, namespace, target };
    }
  }
  throw new BuildFailure('cli.arguments', USAGE, 2);
};

const assertAllowedOptions = (
  action: LibraryAction,
  supplied: ReadonlySet<LibraryOptionFlag>,
): void => {
  const allowed = LIBRARY_ACTIONS[action].options;
  for (const flag of supplied) {
    if (!allowed.includes(flag)) {
      throw new BuildFailure('cli.arguments', USAGE, 2);
    }
  }
};

const parseLibraryArgs = (args: readonly string[]): ParsedLibraryArgs => {
  const flags: LibraryFlags = {
    supplied: new Set(),
    json: false,
    force: false,
    workspaces: [],
  };
  const positionals: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith('--')) i = readLibraryFlag(args, i, flags);
    else positionals.push(arg);
  }
  const resolved = resolveLibraryPositionals(positionals);
  assertAllowedOptions(resolved.action, flags.supplied);
  return {
    ...resolved,
    toDir: flags.toDir ?? DEFAULT_EJECT_DIR,
    force: flags.force,
    json: flags.json,
    workspaces: flags.workspaces,
    domain: flags.domain,
    kind: flags.kind,
    limit: flags.limit,
  };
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
