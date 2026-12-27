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
import { formatCliResult } from '../onboarding/cli';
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

const parseLibraryArgs = (args: readonly string[]) => {
  const supplied = new Set<LibraryOptionFlag>();
  const workspaces: string[] = [];
  const positionals: string[] = [];
  let json = false;
  let force = false;
  let toDir = DEFAULT_EJECT_DIR;
  let domain: string | undefined;
  let kind: string | undefined;
  let limit = DEFAULT_SEARCH_LIMIT;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    if (!Object.hasOwn(LIBRARY_OPTIONS, arg))
      throw new BuildFailure('cli.arguments', `Unknown option "${arg}" for ashfox library`, 2);
    const flag = arg as LibraryOptionFlag;
    if (!LIBRARY_OPTIONS[flag].repeatable && supplied.has(flag))
      throw new BuildFailure('cli.arguments', `Duplicate ${flag}`, 2);
    supplied.add(flag);
    if (flag === '--json') json = true;
    else if (flag === '--force') force = true;
    else {
      const val = args[++i];
      if (!val || val.startsWith('--'))
        throw new BuildFailure('cli.arguments', `Missing value after ${flag}`, 2);
      if (flag === '--to') toDir = val;
      else if (flag === '--workspace') workspaces.push(val);
      else if (flag === '--domain') domain = val;
      else if (flag === '--kind') kind = val;
      else {
        limit = Number(val);
        if (!Number.isInteger(limit) || limit < 1)
          throw new BuildFailure(
            'cli.arguments',
            `Invalid ${flag} value; expected a positive integer`,
            2,
          );
      }
    }
  }
  const resolved = resolveLibraryPositionals(positionals);
  const allowed = LIBRARY_ACTIONS[resolved.action].options;
  for (const flag of supplied) {
    if (!allowed.includes(flag)) throw new BuildFailure('cli.arguments', USAGE, 2);
  }
  return { ...resolved, toDir, force, json, workspaces, domain, kind, limit };
};

const emit = (json: boolean, payload: unknown, text: string): void => {
  process.stdout.write(json ? formatCliResult('library', true, payload) : text);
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
    return emit(parsed.json, { namespaces }, formatNamespacesText(namespaces));
  }
  if (parsed.action === 'search') {
    const query = parsed.target ?? '';
    const allMatches = searchVirtualLibraries(entries, query, {
      namespace: parsed.namespace,
      domain: parsed.domain,
      kind: parsed.kind,
    });
    const matches = allMatches.slice(0, parsed.limit).map(toSearchMatchSummary);
    return emit(
      parsed.json,
      {
        namespace: parsed.namespace ?? null,
        query,
        domain: parsed.domain ?? null,
        kind: parsed.kind ?? null,
        limit: parsed.limit,
        totalMatches: allMatches.length,
        matches,
      },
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
    return emit(
      parsed.json,
      { namespace, prefix: cleanPrefix ?? null, modules },
      formatModuleListText(namespace, modules),
    );
  }
  if (parsed.action === 'catalog') {
    const modules = buildLibraryCatalog(entries, parsed.workspaces).filter((m) =>
      m.specifier.startsWith(namespace + '/'),
    );
    return emit(
      parsed.json,
      { namespace, workspaces: parsed.workspaces, modules },
      formatModuleListText(namespace, modules) +
        (parsed.workspaces.length ? formatWorkspaceImports(modules) : ''),
    );
  }
  const desc = resolveModuleDescription(namespace, parsed.target!, entries);
  if (parsed.action === 'show') {
    return emit(
      parsed.json,
      { namespace, ...toModuleDetail(desc) },
      desc.source.endsWith('\n') ? desc.source : `${desc.source}\n`,
    );
  }
  const destination = path.resolve(parsed.toDir, `${path.posix.basename(desc.id)}.ashfox`);
  const overwritten = publishEjectedSource(destination, desc.source, parsed.force);
  emit(
    parsed.json,
    { namespace, module: desc.id, specifier: desc.specifier, path: destination, overwritten },
    `Ejected ${desc.specifier} to ${destination}\n`,
  );
};
