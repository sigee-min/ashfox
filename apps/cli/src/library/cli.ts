import { providers } from '@ashfox/engine-core/exports/nonWorld';
import { compareText, suggestionText } from '@ashfox/internal-contracts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildFailure, loadLibraryCatalog } from '@ashfox/asset-build';
import {
  describeVirtualModule,
  filterVirtualLibraries,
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
import { parseCliArgs, type CliOptionSpec } from '../commands/args';
import { emitCliResult } from '../diagnostics';
import {
  formatModuleListText,
  formatNamespacesText,
  formatSearchResultsText,
  formatWorkspaceImports,
  toModuleDetail,
  toModuleSummary,
  toSearchMatchSummary,
} from './format';
import { buildLibraryCatalog } from './catalog';

const DEFAULT_EJECT_DIR = 'assets/module';
const DEFAULT_SEARCH_LIMIT = 20;

const USAGE = `Usage: ${Object.values(LIBRARY_ACTIONS)
  .map((spec) => spec.usage)
  .join(' | ')}`;
const NAMESPACED_ARITY: Readonly<
  Record<Exclude<LibraryAction, 'namespaces'>, readonly [number, number]>
> = Object.freeze({
  catalog: [2, 2],
  search: [3, 3],
  list: [2, 3],
  show: [3, 3],
  eject: [3, 3],
});

const resolveLibraryPositionals = (
  positionals: readonly string[],
): { action: LibraryAction; namespace?: string; target?: string } => {
  if (positionals.length === 0 || (positionals.length === 1 && positionals[0] === 'list'))
    return { action: 'namespaces' };
  if (positionals[0] === 'search') {
    if (positionals.length !== 2) throw new BuildFailure('cli.arguments', USAGE, 2);
    return { action: 'search', target: positionals[1] };
  }
  const [namespace, sub, target] = positionals;
  if (!sub || !Object.hasOwn(NAMESPACED_ARITY, sub))
    throw new BuildFailure('cli.arguments', USAGE, 2);
  const action = sub as Exclude<LibraryAction, 'namespaces'>;
  const [minLen, maxLen] = NAMESPACED_ARITY[action];
  if (positionals.length < minLen || positionals.length > maxLen)
    throw new BuildFailure('cli.arguments', USAGE, 2);
  return { action, namespace, target };
};

const LIBRARY_ARG_OPTIONS = Object.fromEntries(
  (Object.keys(LIBRARY_OPTIONS) as LibraryOptionFlag[]).map((flag) => [
    flag,
    LIBRARY_OPTIONS[flag].syntax === flag ? 'b' : LIBRARY_OPTIONS[flag].repeatable ? 's*' : 's',
  ]),
) as Readonly<Record<LibraryOptionFlag, CliOptionSpec>>;

const parseLibraryArgs = (args: readonly string[]) => {
  const { flags, values, lists, positionals } = parseCliArgs(args, {
    options: LIBRARY_ARG_OPTIONS,
    onUnknown: (flag) => `Unknown option "${flag}" for ashfox library`,
  });
  let limit = DEFAULT_SEARCH_LIMIT;
  if (values['--limit'] !== undefined) {
    limit = Number(values['--limit']);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new BuildFailure(
        'cli.arguments',
        'Invalid --limit value; expected a positive integer',
        2,
      );
    }
  }
  const resolved = resolveLibraryPositionals(positionals);
  const allowed = LIBRARY_ACTIONS[resolved.action].options;
  for (const flag of flags) {
    if (!allowed.includes(flag)) throw new BuildFailure('cli.arguments', USAGE, 2);
  }
  return {
    ...resolved,
    toDir: values['--to'] ?? DEFAULT_EJECT_DIR,
    force: flags.has('--force'),
    json: flags.has('--json'),
    workspaces: lists['--workspace'] ?? [],
    domain: values['--domain'],
    kind: values['--kind'],
    limit,
  };
};

const resolveModuleDescription = (
  namespace: string,
  rawModule: string,
  entries: ReadonlyMap<string, string>,
): VirtualModuleDescription => {
  const normalized = rawModule.replace(/\.ashfox$/u, '').replace(/^\/+|\/+$/gu, '');
  const prefix = `${namespace}/`;
  const specifier = normalized.startsWith(prefix) ? normalized : prefix + normalized;
  const source = entries.get(specifier);
  if (typeof source !== 'string') {
    const suggestion = suggestionText(
      normalized,
      listVirtualLibraries(entries).map((d) => d.id),
    );
    throw new BuildFailure(
      'library.unknown-module',
      `Unknown module "${rawModule}" in namespace "${namespace}".${suggestion}`,
      2,
      undefined,
      "Hint: run 'ashfox library list'",
    );
  }
  return describeVirtualModule(specifier, source);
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
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Warning: failed to remove staging directory ${staging}: ${detail}\n`);
    }
  }
};

export const runLibraryCommand = (args: readonly string[]): void => {
  const parsed = parseLibraryArgs(args);
  const entries = loadLibraryCatalog();
  const names: string[] = providers.map((p) => p.name).sort(compareText);
  if (parsed.namespace !== undefined && !names.includes(parsed.namespace)) {
    throw new BuildFailure(
      'library.unknown-namespace',
      `Unknown library namespace "${parsed.namespace}".${suggestionText(parsed.namespace, names)}`,
      2,
      undefined,
      "Hint: run 'ashfox library list'",
    );
  }

  if (parsed.action === 'namespaces') {
    const descriptors = listVirtualLibraries(entries);
    const namespaces = names.map((namespace) => {
      const selected = descriptors.filter((d) => d.specifier.startsWith(namespace + '/'));
      return {
        namespace,
        moduleCount: selected.length,
        domains: [...new Set(selected.map((d) => d.domain))].sort(compareText),
      };
    });
    return emitCliResult('library', { namespaces }, parsed.json, formatNamespacesText(namespaces));
  }
  if (parsed.action === 'search') {
    const query = parsed.target ?? '';
    const allMatches = searchVirtualLibraries(entries, query, {
      namespace: parsed.namespace,
      domain: parsed.domain,
      kind: parsed.kind,
    });
    const matches = allMatches.slice(0, parsed.limit).map(toSearchMatchSummary);
    return emitCliResult(
      'library',
      {
        namespace: parsed.namespace ?? null,
        query,
        domain: parsed.domain ?? null,
        kind: parsed.kind ?? null,
        limit: parsed.limit,
        totalMatches: allMatches.length,
        matches,
      },
      parsed.json,
      formatSearchResultsText(query, matches, allMatches.length, parsed.namespace),
    );
  }
  const namespace = parsed.namespace!;
  if (parsed.action === 'list') {
    const cleanPrefix = parsed.target ? parsed.target.replace(/^\/+|\/+$/gu, '') : undefined;
    const modules = filterVirtualLibraries(
      entries,
      cleanPrefix?.startsWith(namespace + '/')
        ? cleanPrefix
        : [namespace, cleanPrefix].filter(Boolean).join('/'),
    ).map((d) => toModuleSummary(describeVirtualModule(d.specifier, entries.get(d.specifier)!)));
    return emitCliResult(
      'library',
      { namespace, prefix: cleanPrefix ?? null, modules },
      parsed.json,
      formatModuleListText(namespace, modules),
    );
  }
  if (parsed.action === 'catalog') {
    const modules = buildLibraryCatalog(entries, parsed.workspaces).filter((m) =>
      m.specifier.startsWith(namespace + '/'),
    );
    return emitCliResult(
      'library',
      { namespace, workspaces: parsed.workspaces, modules },
      parsed.json,
      formatModuleListText(namespace, modules) +
        (parsed.workspaces.length ? formatWorkspaceImports(modules) : ''),
    );
  }
  const desc = resolveModuleDescription(namespace, parsed.target!, entries);
  if (parsed.action === 'show') {
    return emitCliResult(
      'library',
      { namespace, ...toModuleDetail(desc) },
      parsed.json,
      desc.source.endsWith('\n') ? desc.source : `${desc.source}\n`,
    );
  }
  const destination = path.resolve(parsed.toDir, `${path.posix.basename(desc.id)}.ashfox`);
  const overwritten = publishEjectedSource(destination, desc.source, parsed.force);
  emitCliResult(
    'library',
    { namespace, module: desc.id, specifier: desc.specifier, path: destination, overwritten },
    parsed.json,
    `Ejected ${desc.specifier} to ${destination}\n`,
  );
};
