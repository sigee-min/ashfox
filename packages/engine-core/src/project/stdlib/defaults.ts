import { parseAshfoxProgram } from '../program/syntax/blockParser';
import { parseFailureError, SourceFailureError } from '../source/failure';
import {
  DEFAULT_NAMESPACES,
  STD_INDEX,
  virtualLibraryLogicalPath,
  isVirtualLibrarySpecifier,
} from './resolve';

export const INDEX_PATH = virtualLibraryLogicalPath(STD_INDEX);
type ReadSource = (path: string) => string | undefined;

const invalid = (message: string): never => {
  throw new SourceFailureError([{ code: 'source.index', file: INDEX_PATH, message }]);
};

const parseIndex = (source: string) => {
  const parsed = parseAshfoxProgram(source, INDEX_PATH);
  if (parsed.diagnostics.length) throw parseFailureError(INDEX_PATH, parsed.diagnostics);
  const top = parsed.file?.top;
  if (top?.kind !== 'module') return invalid('Expected a standard index module');
  const imports = new Map<string, string>();
  for (const stmt of top.block.statements) {
    if (stmt.kind !== 'import') continue;
    if (!isVirtualLibrarySpecifier(stmt.path)) invalid('Invalid standard import ' + stmt.path);
    if (imports.has(stmt.alias)) invalid('Duplicate standard namespace ' + stmt.alias);
    imports.set(stmt.alias, stmt.path);
  }
  return imports;
};

// Cache only the last immutable source version. Workspace overrides replace it by value.
const cache = new Map<string, ReadonlyMap<string, string>>();
export const standardSpecifier = (read: ReadSource, namespace: string): string => {
  const source = read(INDEX_PATH) ?? invalid('Missing standard index');
  let imports = cache.get(source);
  if (!imports) {
    imports = parseIndex(source);
    cache.clear();
    cache.set(source, imports);
  }
  return imports.get(namespace) ?? invalid('Missing standard namespace ' + namespace);
};

export const standardPath = (read: ReadSource, namespace: string): string =>
  virtualLibraryLogicalPath(standardSpecifier(read, namespace));

const namespaces = (kind: string) => DEFAULT_NAMESPACES.get(kind) ?? [];

/** The specifiers one index source declares for a kind. */
export const defaultImports = (index: string, kind: string): readonly string[] =>
  namespaces(kind).map((namespace) => standardSpecifier(() => index, namespace));

export const defaultPaths = (read: ReadSource, kind: string): readonly string[] =>
  namespaces(kind).map((namespace) => standardPath(read, namespace));

export const defaultImportsByKind = (index: string) =>
  Object.fromEntries([...DEFAULT_NAMESPACES.keys()].map((k) => [k, defaultImports(index, k)]));
