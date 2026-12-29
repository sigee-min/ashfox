import { extractExportedDesignData } from '../program/syntax/designExtract';
import type { SourceSpan } from '../source/contract';
import { defaultPaths, type SourceReader } from './defaults';
import { resolveWorkspaceImport } from '../directory/closure';
import { defaultPath } from '../workspace/graph/libraries';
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
  readonly span?: SourceSpan;
}

export interface RecordRegistry {
  all<S extends SchemaId>(schema: S): readonly RecordEntry<S>[];
  find<S extends SchemaId>(schema: S, ref: RecordRef): RecordEntry<S> | undefined;
  binding(record: RecordEntry<SchemaId>): string;
  get<S extends SchemaId>(schema: S | readonly S[], ref: RecordRef): RecordEntry<S>;
}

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
/**
 * The tokens of a module without its exports written with `=`, forwarded names and pack files,
 * which the block grammar does not read. A pack file may carry a body instead of ending at `;`.
 */
const withoutForwards = (lexical: ReturnType<typeof lexProgramSource>) => {
  let forward = false;
  let depth = 0;
  const tokens = lexical.tokens.filter((token, at) => {
    forward ||= startsForwardExport(lexical.tokens, at);
    if (!forward) return true;
    const symbol = token.kind === 'symbol' ? token.value : '';
    if (symbol === '{') depth += 1;
    if (symbol === '}') depth -= 1;
    forward = depth > 0 || (symbol !== ';' && symbol !== '}');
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
  resolve = resolveImportPath,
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
    const path = resolve(file, stmt.path);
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

export type RecordModuleCache = Map<string, RecordModule | null>;

const readRecords = (
  file: string,
  read: SourceReader,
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
  const lexical =
    source !== undefined && source.includes('export') && source.includes('design')
      ? lexProgramSource(source)
      : undefined;
  const unit =
    source !== undefined && lexical && declaresRecords(lexical)
      ? readRecordModule(
          file,
          source,
          reject,
          { unitKey: file },
          lexical,
          read.packages
            ? (owner, spec) => resolveWorkspaceImport(read.packages!, owner, spec)
            : resolveImportPath,
        )
      : null;
  return writeProvenanceEntry(cache, file, unit, source);
};

/** One closed entry, with its effective index dependencies and deduplicated source paths. */
export const createRecordScope = (
  paths: Iterable<string>,
  read: SourceReader,
  reject: Reject = rejectRecord,
  cache?: RecordModuleCache,
  programs?: ReadonlyMap<
    string,
    { imports: readonly { alias: string; path: string; target?: string }[] }
  >,
): RecordScope => {
  const modules = new Map<string, RecordModule>();

  for (const file of [...new Set(paths)].sort(compareText)) {
    const unit = readRecords(file, read, reject, cache);
    if (!unit) continue;
    modules.set(file, unit);
  }
  const packages = read.packages ?? [];
  const defaults = new Set([
    ...defaultPaths(packages, 'world', 'records'),
    ...defaultPaths(packages, 'vfx', 'records'),
  ]);
  const structure = packages.some((p) => p.manifest.defaults?.structure_surfaces)
    ? defaultPath(packages, 'structure_surfaces', 'records')
    : undefined;
  if (structure)
    for (const [alias, file] of modules.get(structure)?.aliases ?? []) {
      if (alias === 'materials' || alias.startsWith('design_')) defaults.add(file);
    }
  const aliases = new Map<string, ReadonlyMap<string, string>>();
  for (const [file, unit] of modules) aliases.set(file, unit.aliases);
  for (const [file, unit] of programs ?? []) {
    const imports = new Map<string, string>();
    for (const {
      alias,
      path,
      target = read.packages
        ? resolveWorkspaceImport(read.packages, file, path)
        : resolveImportPath(file, path),
    } of unit.imports)
      if (target) imports.set(alias, target);
    aliases.set(file, imports);
  }
  return {
    records: recordRegistry(modules, defaults, aliases),
    module: (file) => modules.get(file),
  };
};

export const singleModuleRecords = (file: string, unit: RecordModule) =>
  recordRegistry(new Map([[file, unit]]), new Set(), new Map([[file, unit.aliases]]));

type Row = RecordEntry<SchemaId>;
const indexRecords = (
  modules: ReadonlyMap<string, RecordModule>,
  defaults: ReadonlySet<string>,
) => {
  const byFile = new Map<string, Map<string, Row>>();
  const standard = new Map<SchemaId, Map<string, Row>>();
  const sorted = new Map<SchemaId, Row[]>();
  for (const [file, unit] of modules) {
    const local = new Map<string, Row>();
    byFile.set(file, local);
    for (const [id, design] of unit.typedDesigns) {
      const row = Object.freeze({ ...design, id, file, span: unit.spans.get(id) });
      local.set(id, row);
      const rows = sorted.get(design.schema) ?? [];
      rows.push(row);
      sorted.set(design.schema, rows);
      if (!defaults.has(file)) continue;
      const names = standard.get(design.schema) ?? new Map<string, Row>();
      const other = names.get(id);
      if (other)
        throw new SourceFailureError([
          {
            code: 'record.duplicate',
            file,
            location: sourceLocation(file, row.span),
            message: `Ambiguous default ${design.schema} record ${id} in ${other.file} and ${file}`,
          },
        ]);
      names.set(id, row);
      standard.set(design.schema, names);
    }
  }
  return { byFile, standard, sorted };
};
const productBindings = (sorted: ReadonlyMap<SchemaId, Row[]>, defaults: ReadonlySet<string>) => {
  const bindings = new Map<Row, string>();
  for (const rows of sorted.values()) {
    rows.sort((a, b) => compareText(a.id, b.id) || compareText(a.file, b.file));
    Object.freeze(rows);
    // Only flat product slots need disambiguation. Never put module paths in their names.
    let ordinal = 0;
    for (const [i, row] of rows.entries()) {
      if (row.id !== rows[i - 1]?.id) ordinal = 0;
      if (!ordinal && row.id !== rows[i + 1]?.id) continue;
      ordinal++;
      if (!defaults.has(row.file)) bindings.set(row, row.id + '#' + ordinal);
    }
  }
  return bindings;
};

type AliasTable = ReadonlyMap<string, ReadonlyMap<string, string>>;
const referenceTarget = (aliases: AliasTable, ref: RecordRef) => {
  const dot = ref.id.indexOf('.');
  if (dot < 0) return ref.target ?? ref.file;
  const file = aliases.get(ref.file)?.get(ref.id.slice(0, dot));
  return ref.target === undefined || ref.target === file ? file : undefined;
};

const schemaList = <S extends SchemaId>(schema: S | readonly S[]): readonly S[] =>
  typeof schema === 'string' ? [schema] : schema;

const recordRegistry = (
  modules: Map<string, RecordModule>,
  defaults: ReadonlySet<string>,
  aliases: AliasTable,
): RecordRegistry => {
  const { byFile, standard, sorted } = indexRecords(modules, defaults);
  const bindings = productBindings(sorted, defaults);
  const find = <S extends SchemaId>(
    schema: S | readonly S[],
    ref: RecordRef,
  ): RecordEntry<S> | undefined => {
    const dot = ref.id.indexOf('.');
    const target = referenceTarget(aliases, ref);
    if (target === undefined) return;
    const row = byFile.get(target)?.get(ref.id.slice(dot + 1));
    const schemas = schemaList(schema);
    if (row && schemas.some((kind) => kind === row.schema)) return row as RecordEntry<S>;
    if (dot >= 0 || ref.target !== undefined) return;
    for (const kind of schemas) {
      const fallback = standard.get(kind)?.get(ref.id);
      if (fallback) return fallback as RecordEntry<S>;
    }
  };
  const records: RecordRegistry = Object.freeze({
    all<S extends SchemaId>(schema: S) {
      const rows: readonly Row[] = sorted.get(schema) ?? [];
      return rows as readonly RecordEntry<S>[];
    },
    find,
    binding: (record: Row) => bindings.get(record) ?? record.id,
    get<S extends SchemaId>(schema: S | readonly S[], ref: RecordRef) {
      const entry = find(schema, ref);
      if (entry) return entry;
      const prefix = ref.id.slice(0, ref.id.indexOf('.') + 1);
      const id = ref.id.slice(prefix.length);
      const kinds = schemaList(schema);
      const names = kinds.flatMap((kind) =>
        records
          .all(kind)
          .filter((row) => find(kind, { ...ref, id: prefix + row.id }) === row)
          .map((row) => row.id),
      );
      const expected = kinds.join(' or ');
      const details = choices(id, names, expected);
      throw new SourceFailureError([
        {
          ...details,
          code: 'record.unknown',
          file: ref.file,
          location: sourceLocation(ref.file, ref.span),
          message:
            `Unknown ${expected} record ${ref.id}` + suggestionText(id, details.suggestions ?? []),
        },
      ]);
    },
  });
  return records;
};
