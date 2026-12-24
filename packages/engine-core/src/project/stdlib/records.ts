import { extractExportedDesignData } from '../program/syntax/designExtract';
import type { SourceSpan } from '../source/contract';
import { resolveImportPath } from './resolve';
import { choices, compareText, suggestionText } from '@ashfox/internal-contracts';
import type { TypedDesign } from '../program/syntax/schemas';
import { parseLexedProgram } from '../program/syntax/blockParser';
import { lexProgramSource, startsForwardExport } from '../program/syntax/lex';
import { readProvenanceEntry, writeProvenanceEntry } from '../source/cache';
import { parseFailureError, SourceFailureError, sourceLocation } from '../source/failure';

type SchemaId = TypedDesign['schema'];
export type RecordEntry<S extends SchemaId> = Extract<TypedDesign, { schema: S }> & {
  readonly id: string;
  readonly file: string;
  readonly span?: SourceSpan;
};
interface RecordRef {
  readonly id: string;
  readonly file: string;
  readonly target?: string;
}

export interface RecordRegistry {
  all<S extends SchemaId>(schema: S): readonly RecordEntry<S>[];
  get<S extends SchemaId>(schema: S, ref: RecordRef): RecordEntry<S>;
}

type Entries = Map<SchemaId, Map<string, RecordEntry<SchemaId>>>;

// Avoid lowering untyped modules in the block grammar. The enclosing domain owns those.
const declaresRecords = ({ tokens }: ReturnType<typeof lexProgramSource>) => {
  return tokens.some(
    (token, i) =>
      token.value === 'export' && tokens[i + 1]?.value === 'design' && tokens[i + 3]?.value === ':',
  );
};

type Reject = (file: string, span: SourceSpan, expected: string, actual: string) => never;
const rejectRecord: Reject = (file, span, expected, actual) => {
  throw new SourceFailureError([
    {
      code: 'record.invalid',
      file,
      location: sourceLocation(file, span),
      message: 'Expected ' + expected + ', got ' + actual,
    },
  ]);
};
/** The tokens of a module without its forwarded exports, which the block grammar does not read. */
const withoutForwards = (lexical: ReturnType<typeof lexProgramSource>) => {
  let forward = false;
  const tokens = lexical.tokens.filter((token, at) => {
    forward ||= startsForwardExport(lexical.tokens, at);
    if (!forward) return true;
    forward = token.value !== ';';
    return false;
  });
  return { ...lexical, tokens };
};

export const readRecordModule = (
  file: string,
  source: string,
  reject: Reject = rejectRecord,
  context?: { unitKey: string },
  lexical = lexProgramSource(source),
) => {
  const parsed = parseLexedProgram(withoutForwards(lexical), source, file);
  if (parsed.diagnostics.length) throw parseFailureError(file, parsed.diagnostics);
  const statements = parsed.file!.top.block.statements;
  const { designs, typedDesigns, checks } = extractExportedDesignData(
    statements,
    (design, check, span) =>
      reject(file, span, 'design check ' + design + '.' + check + ' to resolve to true', 'failed'),
    (span, expected, actual) => reject(file, span, expected, actual),
    context,
  );
  const spans = new Map<string, SourceSpan>();
  const aliases = new Map<string, string>();
  for (const stmt of statements) {
    if (stmt.kind === 'export' && stmt.declaration.typedDesign)
      spans.set(stmt.declaration.name!, stmt.span);
    if (stmt.kind !== 'import') continue;
    const path = resolveImportPath(file, stmt.path);
    if (aliases.has(stmt.alias)) reject(file, stmt.span, 'unique import alias', stmt.alias);
    if (path) aliases.set(stmt.alias, path);
  }
  return { kind: parsed.file!.top.kind, statements, designs, typedDesigns, checks, aliases, spans };
};

export type RecordModule = ReturnType<typeof readRecordModule>;
export interface RecordScope {
  readonly records: RecordRegistry;
  readonly module: (file: string) => RecordModule | undefined;
}

export const floraKey = (file: string, id: string) => file + '#' + id;
const collect = (bySchema: Entries, file: string, unit: RecordModule) => {
  for (const [id, design] of unit.typedDesigns) {
    const entries = bySchema.get(design.schema) ?? new Map<string, RecordEntry<SchemaId>>();
    const key = design.schema === 'flora' ? floraKey(file, id) : id;
    const existing = entries.get(key);
    if (existing)
      throw new SourceFailureError([
        {
          code: 'record.duplicate',
          file,
          location: sourceLocation(file, unit.spans.get(id)),
          message:
            'Duplicate ' +
            design.schema +
            ' record ' +
            id +
            ' in ' +
            existing.file +
            ' and ' +
            file,
        },
      ]);
    entries.set(key, Object.freeze({ ...design, id, file, span: unit.spans.get(id) }));
    bySchema.set(design.schema, entries);
  }
};

export type RecordModuleCache = Map<string, RecordModule | null>;

const readRecords = (
  file: string,
  read: (path: string) => string | undefined,
  reject: Reject,
  cache?: RecordModuleCache,
) => {
  const source = read(file);
  const cached = readProvenanceEntry<RecordModule | null, string | undefined>(
    cache,
    file,
    (prev) => prev === source,
  );
  if (cached.hit) return cached.value;
  const lexical = source === undefined ? undefined : lexProgramSource(source);
  const unit =
    source !== undefined && lexical && declaresRecords(lexical)
      ? readRecordModule(file, source, reject, { unitKey: file }, lexical)
      : null;
  return writeProvenanceEntry(cache, file, unit, source);
};

/** One closed entry, with its effective index dependencies and deduplicated source paths. */
export const createRecordScope = (
  paths: Iterable<string>,
  read: (path: string) => string | undefined,
  reject: Reject = rejectRecord,
  cache?: RecordModuleCache,
  entry?: { file: string; imports?: readonly { alias: string; path: string; target?: string }[] },
): RecordScope => {
  const modules = new Map<string, RecordModule>();
  const bySchema: Entries = new Map();
  for (const file of [...new Set(paths)].sort(compareText)) {
    const unit = readRecords(file, read, reject, cache);
    if (!unit) continue;
    modules.set(file, unit);
    collect(bySchema, file, unit);
  }
  const aliases = new Map<string, string>();
  for (const { alias, path, target = resolveImportPath(entry!.file, path) } of entry?.imports ??
    []) {
    if (target) aliases.set(alias, target);
  }
  return {
    records: recordRegistry(modules, bySchema, entry?.file, aliases),
    module: (file) => modules.get(file),
  };
};

export const singleModuleRecords = (file: string, unit: RecordModule) => {
  const entries: Entries = new Map();
  collect(entries, file, unit);
  return recordRegistry(new Map([[file, unit]]), entries);
};

const lookupRecord = (
  entries: Map<string, RecordEntry<SchemaId>> | undefined,
  schema: SchemaId,
  id: string,
  ref: RecordRef,
  target: string | undefined,
) => {
  if (!entries || (ref.id !== id && !target)) return;
  if (schema !== 'flora') {
    const row = entries.get(id);
    return !target || row?.file === target ? row : undefined;
  }
  const local = entries.get(floraKey(target ?? ref.file, id));
  if (local || target) return local;
  const matches = [...entries.values()].filter((row) => row.id === id);
  return matches.length === 1 ? matches[0] : undefined;
};

const recordRegistry = (
  modules: Map<string, RecordModule>,
  bySchema: Entries,
  owner?: string,
  aliases?: ReadonlyMap<string, string>,
): RecordRegistry => {
  const sorted = new Map<SchemaId, readonly RecordEntry<SchemaId>[]>();
  for (const [schema, entries] of bySchema) {
    sorted.set(
      schema,
      Object.freeze([...entries.values()].sort((a, b) => compareText(a.id, b.id))),
    );
  }
  const records: RecordRegistry = Object.freeze({
    all<S extends SchemaId>(schema: S) {
      return (sorted.get(schema) ?? []) as readonly RecordEntry<S>[];
    },
    get<S extends SchemaId>(schema: S, ref: RecordRef) {
      const entries = bySchema.get(schema);
      const dot = ref.id.indexOf('.');
      const id = ref.id.slice(dot + 1);
      const target =
        dot < 0
          ? ref.target
          : (owner === ref.file ? aliases : modules.get(ref.file)?.aliases)?.get(
              ref.id.slice(0, dot),
            );
      const entry = lookupRecord(entries, schema, id, ref, target);
      if (entry) return entry as RecordEntry<S>;
      const details = choices(id, sorted.get(schema)?.map((row) => row.id) ?? [], schema);
      throw new SourceFailureError([
        {
          ...details,
          code: 'record.unknown',
          file: ref.file,
          message:
            'Unknown ' +
            schema +
            ' record ' +
            ref.id +
            suggestionText(id, details.suggestions ?? []),
        },
      ]);
    },
  });
  return records;
};
