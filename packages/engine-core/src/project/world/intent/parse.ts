/**
 * Owner: #3715 (table-driven world intent parser and shared diagnostic helpers).
 * Guarantees: consumes lexProgramSource read-only without filtering lexer diagnostics;
 * emits uniform diagnostics via createDiagSink with suggestClosest hints.
 */
import { SHORT_TO_DESIGN_UNIT, suggestClosest } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import { ASHFOX_GRAMMAR } from '../../program/syntax/blockAst';
import { lexProgramSource, type ProgramToken } from '../../program/syntax/lex';
import type { SourceSpan } from '../../source/contract';
import { formatAllowedUnits, formatUnitSuffix } from './packSchema';
import {
  DISTRICT_TABLE,
  TERRAIN_SOURCE_TABLE,
  WORLD_BLOCK_KINDS,
  WORLD_COVER_TABLE,
  WORLD_RIVER_TABLE,
  WORLD_LENS_TABLE,
  WORLD_VOLUME_TABLE,
  fieldsForBlock,
} from './schema';
import type { WorldNamedBlockKind } from './schema';
import type {
  DiagSink,
  ParsedStatement,
  ParsedWorldField,
  ParsedWorldNumber,
  ParsedWorldRef,
  ParsedWorldValue,
  WorldFieldSpec,
  WorldImportSpec,
  WorldIntentDiagnostic,
  WorldUnitKind,
} from './types';

type Operation = (typeof OPERATIONS)[number];
export type WorldStatement = WorldNamedBlockKind | Operation;
export interface ParsedWorldBlock<
  K extends WorldStatement = WorldNamedBlockKind,
> extends ParsedStatement<K> {
  readonly body?: readonly ParsedWorldBlock<Operation>[];
  /** The `camera { ... }` block of a preview. */
  readonly camera?: Pick<ParsedWorldBlock, 'fields' | 'span'>;
}

export interface ParsedWorldDraft {
  readonly sourcePath: string;
  readonly name: string;
  readonly imports: readonly WorldImportSpec[];
  readonly fields: Readonly<Record<string, ParsedWorldField>>;
  readonly blocks: readonly ParsedWorldBlock[];
  readonly span: SourceSpan;
}

interface WorldParseResult {
  readonly draft: ParsedWorldDraft | null;
  readonly diagnostics: readonly WorldIntentDiagnostic[];
}

const NUMBER_RE = /^(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)([A-Za-z%]*)$/;
const SHARED_OPERATIONS = ['volume', 'district'] as const;
const OPERATIONS = [...SHARED_OPERATIONS, 'cover', 'river'] as const;
const DISTRICT_KINDS = [
  ...SHARED_OPERATIONS,
  ...WORLD_BLOCK_KINDS.filter((k) => k !== 'preview' && k !== 'terrain'),
];
const ORIGIN_SPAN: SourceSpan = deepFreeze({
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
});

/** Single diagnostic builder for all world intent errors. */
export const createDiagSink =
  (path: string, out: WorldIntentDiagnostic[]): DiagSink =>
  (code, message, span, hint) => {
    out.push(deepFreeze({ severity: 'error', code, message, path, span, hint }));
  };

/** Suggests the closest allowed name via @ashfox/internal-contracts, or lists candidates. */
export const hintClosest = (input: string, candidates: readonly string[]): string => {
  const best = suggestClosest(input, candidates);
  if (best) return `Did you mean "${best}"?`;
  return candidates.length ? `Use one of: ${candidates.join(', ')}.` : 'Remove it.';
};

export interface Cursor {
  readonly tokens: readonly ProgramToken[];
  readonly diags: readonly WorldIntentDiagnostic[];
  readonly fail: DiagSink;
  index: number;
}

export const current = (cursor: Cursor) =>
  cursor.tokens[cursor.index] ?? cursor.tokens[cursor.tokens.length - 1]!;
export const consume = (cursor: Cursor) => {
  const token = current(cursor);
  if (token.kind !== 'eof') cursor.index += 1;
  return token;
};
export const joinSpans = (a: SourceSpan, b: SourceSpan): SourceSpan => ({
  start: a.start,
  end: b.end,
});
export const isSymbol = (cursor: Cursor, value: string) =>
  current(cursor).kind === 'symbol' && current(cursor).value === value;
const describe = (token: ProgramToken) =>
  token.kind === 'eof' ? 'end of file' : `"${token.value}"`;
const reportNull = (
  cursor: Cursor,
  code: string,
  msg: string,
  hint: string,
  span = current(cursor).span,
): null => {
  cursor.fail(code, msg, span, hint);
  return null;
};

export const skipStatement = (cursor: Cursor) => {
  let depth = 0;
  while (current(cursor).kind !== 'eof') {
    const token = consume(cursor);
    if (token.kind !== 'symbol') continue;
    if (token.value === '{') depth += 1;
    else if (token.value === '}' && (depth === 0 || --depth === 0)) return;
    else if (token.value === ';' && depth === 0) return;
  }
};

export const expectSymbol = (cursor: Cursor, expected: string, hint: string) => {
  if (isSymbol(cursor, expected)) return consume(cursor);
  const msg = `Expected "${expected}", but found ${describe(current(cursor))}.`;
  return reportNull(cursor, 'world.expected-token', msg, hint);
};

export const expectIdentifier = (cursor: Cursor, label: string) => {
  if (current(cursor).kind === 'identifier') return consume(cursor);
  const msg = `Expected ${label}, but found ${describe(current(cursor))}.`;
  return reportNull(
    cursor,
    'world.expected-identifier',
    msg,
    `Provide an identifier for ${label}.`,
  );
};

const toRational = (text: string) => {
  const [mantissa = '0', exponent = '0'] = text.split(/[eE]/);
  const dot = mantissa.indexOf('.');
  const scale = Number(exponent) - (dot === -1 ? 0 : mantissa.length - dot - 1);
  const base = BigInt(
    (dot === -1 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1)) || '0',
  );
  return scale >= 0
    ? { numerator: base * 10n ** BigInt(scale), denominator: 1n }
    : { numerator: base, denominator: 10n ** BigInt(-scale) };
};

const decodeWorldUnit = (raw: string): WorldUnitKind | null => {
  const mapped = (SHORT_TO_DESIGN_UNIT as Readonly<Record<string, string>>)[raw];
  return mapped === 'plain' || mapped === 'metre' || mapped === 'block' ? mapped : null;
};

const unitExample = (units: readonly WorldUnitKind[]) =>
  units[0] === 'metre' ? '12m' : units[0] === 'block' ? '12b' : '8';
const tupleExample = (len: number, units: readonly WorldUnitKind[]) => {
  const suffix = units[0] === 'block' ? 'b' : units[0] === 'metre' ? 'm' : '';
  return `(${Array.from({ length: len }, () => `0${suffix}`).join(', ')})`;
};

const parseNumber = (
  cursor: Cursor,
  allowed: readonly WorldUnitKind[],
): ParsedWorldNumber | null => {
  const minus = isSymbol(cursor, '-') ? consume(cursor) : null;
  const token = current(cursor);
  const allowedText = formatAllowedUnits(allowed);
  const example = unitExample(allowed);
  if (token.kind !== 'number') {
    const msg = `Expected a number (${allowedText}), but found ${describe(token)}.`;
    return reportNull(cursor, 'world.expected-number', msg, `Write a number such as ${example}.`);
  }
  consume(cursor);
  const match = NUMBER_RE.exec(token.value);
  if (!match) {
    return reportNull(
      cursor,
      'world.invalid-number',
      `"${token.value}" is not a valid decimal number.`,
      'Use decimals like 17, 0.35, or 12b.',
      token.span,
    );
  }
  const [digits, rawUnit] = [match[1] ?? '', match[2] ?? ''];
  const unit = decodeWorldUnit(rawUnit);
  if (!unit) {
    const hasLexDiag = cursor.diags.some(
      (d) =>
        d.code === 'program.invalid-number-unit' && d.span.end.offset === token.span.end.offset,
    );
    if (!hasLexDiag) {
      const msg = `Unit "${rawUnit}" in "${token.value}" is not supported for world values.`;
      cursor.fail(
        'world.invalid-unit',
        msg,
        token.span,
        `Use ${allowedText}, for example ${example}.`,
      );
    }
    return null;
  }
  if (!allowed.includes(unit)) {
    const isPlain = unit === 'plain';
    const code = isPlain ? 'world.missing-unit' : 'world.unexpected-unit';
    const msg = isPlain
      ? `Number "${token.value}" is missing a unit; expected ${allowedText}.`
      : `Unit "${rawUnit}" in "${token.value}" is not allowed here; expected ${allowedText}.`;
    return reportNull(cursor, code, msg, `Use ${allowedText}, for example ${example}.`, token.span);
  }
  const value = toRational(digits);
  return {
    kind: 'number',
    ...value,
    numerator: minus ? -value.numerator : value.numerator,
    unit,
    rawUnit,
    span: minus ? joinSpans(minus.span, token.span) : token.span,
  };
};

export const readRef = (cursor: Cursor): ParsedWorldRef | null => {
  const first = expectIdentifier(cursor, 'a reference name');
  if (!first) return null;
  const parts = [first.value];
  let end = first.span;
  while (isSymbol(cursor, '.')) {
    consume(cursor);
    const next = expectIdentifier(cursor, 'a member name after "."');
    if (!next) return null;
    parts.push(next.value);
    end = next.span;
  }
  return { parts, span: joinSpans(first.span, end) };
};

const parseSequence = <T>(
  cursor: Cursor,
  openSym: string,
  closeSym: string,
  readItem: () => T | null,
) => {
  const open = expectSymbol(cursor, openSym, `Start with "${openSym}".`);
  if (!open) return null;
  const items: T[] = [];
  while (!isSymbol(cursor, closeSym) && current(cursor).kind !== 'eof') {
    const item = readItem();
    if (!item) return null;
    items.push(item);
    if (isSymbol(cursor, ',')) consume(cursor);
    else break;
  }
  const close = expectSymbol(cursor, closeSym, `Close with "${closeSym}".`);
  return close ? { items, span: joinSpans(open.span, close.span) } : null;
};

const parseTuple = (
  cursor: Cursor,
  length: number,
  name: string,
  spec: WorldFieldSpec,
): ParsedWorldValue | null => {
  const units = spec.units ?? [];
  const sequence = parseSequence(cursor, '(', ')', () => parseNumber(cursor, units));
  if (!sequence) return null;
  if (sequence.items.length !== length) {
    const msg = `Field "${name}" expects ${length} values, but found ${sequence.items.length}.`;
    return reportNull(
      cursor,
      'world.tuple-arity',
      msg,
      `Write ${tupleExample(length, units)}.`,
      sequence.span,
    );
  }
  const first = sequence.items[0]!;
  for (const item of sequence.items.slice(1)) {
    if (item.unit !== first.unit) {
      const label = formatUnitSuffix(first.unit);
      const msg = `Field "${name}" mixes unit "${formatUnitSuffix(item.unit)}" with "${label}".`;
      return reportNull(
        cursor,
        'world.inconsistent-units',
        msg,
        `Use "${label}" for every value in "${name}".`,
        item.span,
      );
    }
  }
  return { kind: 'tuple', ...sequence };
};

const parseValue = (
  cursor: Cursor,
  name: string,
  spec: WorldFieldSpec,
): ParsedWorldValue | null => {
  const { valueKind } = spec;
  const singleton = valueKind === 'refOrList' && !isSymbol(cursor, '[');
  switch (singleton ? 'ref' : valueKind) {
    case 'int':
    case 'number':
    case 'length':
    case 'height':
    case 'dist':
      return parseNumber(cursor, spec.units ?? []);
    case 'size2':
    case 'coord2':
    case 'range':
      return parseTuple(cursor, 2, name, spec);
    case 'coord3':
      return parseTuple(cursor, 3, name, spec);
    case 'numberList': {
      const list = parseSequence(cursor, '[', ']', () => parseNumber(cursor, spec.units ?? []));
      return list ? { kind: 'numbers', ...list } : null;
    }
    case 'enum':
    case 'ref': {
      const ref = readRef(cursor);
      return ref ? { kind: 'ref', ...ref } : null;
    }
    case 'refOrList':
    case 'refList':
    case 'enumList': {
      const list = parseSequence(cursor, '[', ']', () => readRef(cursor));
      if (!list) return null;
      if (valueKind !== 'refOrList' || list.items.length >= 2) return { kind: 'list', ...list };
      const msg = `Field "${name}" lists ${list.items.length} entries; a list needs at least two.`;
      const hint = `Write ${name} = kit.unit; for one, or ${name} = [kit.unit, kit.other];.`;
      return reportNull(cursor, 'world.invalid-list', msg, hint, list.span);
    }
  }
};

/** Parses a default value string through the same lexer and field parser as source values. */
export const parseValueText = (
  text: string,
  name: string,
  spec: WorldFieldSpec,
  span: SourceSpan,
  diags: WorldIntentDiagnostic[],
  fail: DiagSink,
): ParsedWorldValue | null => {
  const lex = lexProgramSource(text);
  for (const d of lex.diagnostics)
    fail(d.code, d.message, span, d.hint ?? `Fix default "${text}".`);
  const cursor: Cursor = { tokens: lex.tokens, diags, fail, index: 0 };
  const value = parseValue(cursor, name, spec);
  if (value && current(cursor).kind !== 'eof') {
    const msg = `Default value "${text}" for "${name}" has trailing tokens.`;
    return reportNull(
      cursor,
      'world.invalid-default',
      msg,
      `Keep one valid value in default "${name}".`,
      span,
    );
  }
  return value;
};

const parseAssignment = (
  cursor: Cursor,
  schema: Readonly<Record<string, WorldFieldSpec>>,
  kind: string,
  key: ProgramToken,
  fields: Record<string, ParsedWorldField>,
) => {
  const spec = Object.hasOwn(schema, key.value) ? schema[key.value] : undefined;
  const abort = (code: string, msg: string, hint: string) => {
    cursor.fail(code, msg, key.span, hint);
    skipStatement(cursor);
  };
  if (!spec)
    return abort(
      'world.unknown-field',
      `Block "${kind}" has no field named "${key.value}".`,
      hintClosest(key.value, Object.keys(schema)),
    );
  if (Object.hasOwn(fields, key.value))
    return abort(
      'world.duplicate-field',
      `Field "${key.value}" is set more than once in "${kind}".`,
      `Keep one assignment for "${key.value}".`,
    );
  if (!expectSymbol(cursor, '=', `Write "${key.value} = <value>;".`)) return skipStatement(cursor);
  const value = parseValue(cursor, key.value, spec);
  if (!value) return skipStatement(cursor);
  const semicolon = expectSymbol(cursor, ';', `End "${key.value}" with ";".`);
  fields[key.value] = { value, span: joinSpans(key.span, semicolon?.span ?? value.span) };
};

/** Parses `field = value;` lines up to and including "}"; `child` takes nested blocks. */
export const parseFields = (
  cursor: Cursor,
  schema: Readonly<Record<string, WorldFieldSpec>>,
  kind: string,
  name: string,
  child?: (key: ProgramToken) => void,
) => {
  const fields: Record<string, ParsedWorldField> = {};
  while (current(cursor).kind !== 'eof' && !isSymbol(cursor, '}')) {
    const key = expectIdentifier(cursor, `a field name in ${kind} "${name}"`);
    if (!key) skipStatement(cursor);
    else if (child && !isSymbol(cursor, '=')) child(key);
    else parseAssignment(cursor, schema, kind, key, fields);
  }
  const close = expectSymbol(cursor, '}', `Close ${kind} "${name}" with "}".`);
  return { fields, close };
};

const parseImport = (cursor: Cursor, imports: WorldImportSpec[], aliases: Set<string>) => {
  const start = consume(cursor);
  const pathToken = current(cursor);
  if (pathToken.kind !== 'string' || !pathToken.value) {
    cursor.fail(
      'world.invalid-import',
      'Import statement is missing a quoted pack path.',
      pathToken.span,
      'Write: import "./kit.ashfox" as kit;',
    );
    return skipStatement(cursor);
  }
  consume(cursor);
  const asToken = expectIdentifier(cursor, 'keyword "as"');
  if (!asToken || asToken.value !== 'as') {
    if (asToken)
      cursor.fail(
        'world.expected-token',
        `Expected "as" after import path, but found "${asToken.value}".`,
        asToken.span,
        'Write: import "./kit.ashfox" as kit;',
      );
    return skipStatement(cursor);
  }
  const alias = expectIdentifier(cursor, 'an import alias');
  if (!alias) return skipStatement(cursor);
  if (aliases.has(alias.value)) {
    cursor.fail(
      'world.duplicate-import',
      `Import alias "${alias.value}" is already declared.`,
      alias.span,
      `Use a unique alias, for example: import "${pathToken.value}" as other;`,
    );
    return skipStatement(cursor);
  }
  const semicolon = expectSymbol(cursor, ';', `End the import of "${alias.value}" with ";".`);
  aliases.add(alias.value);
  imports.push({
    path: pathToken.value,
    alias: alias.value,
    span: joinSpans(start.span, semicolon?.span ?? alias.span),
  });
};

const children = <K extends WorldStatement>(cursor: Cursor, allowed: readonly K[]) => {
  const body: ParsedWorldBlock<K>[] = [];
  const names = new Set<string>();
  const read = (key: ProgramToken) => {
    const block = parseBlock(cursor, key, allowed);
    if (!block) return;
    if (names.has(block.name))
      cursor.fail(
        'world.duplicate-block',
        `Duplicate ${block.kind} "${block.name}".`,
        block.span,
        'Use a unique name.',
      );
    names.add(block.name);
    body.push(block);
  };
  return { body, read };
};

export const parseDistrict = (cursor: Cursor, name: string, start: SourceSpan) => {
  const { body, read } = children(cursor, DISTRICT_KINDS);
  const { close } = parseFields(cursor, {}, 'district', name, read);
  return { body, span: joinSpans(start, close?.span ?? start) };
};

export const parseTerrainSource = (cursor: Cursor, name: string, start: SourceSpan) => {
  const { body, read } = children(cursor, OPERATIONS);
  const table = TERRAIN_SOURCE_TABLE;
  const { fields, close } = parseFields(cursor, table, 'terrain_source', name, read);
  const span = joinSpans(start, close?.span ?? start);
  return { kind: 'terrain' as const, name, fields, ...(body.length && { body }), span };
};

export function statementFields(kind: WorldStatement) {
  if (kind === 'river') return WORLD_RIVER_TABLE;
  if (kind === 'cover') return WORLD_COVER_TABLE;
  if (kind === 'volume') return WORLD_VOLUME_TABLE;
  if (kind === 'district') return DISTRICT_TABLE;
  return fieldsForBlock(kind);
}

const parseBlock = <K extends WorldStatement>(
  cursor: Cursor,
  kindToken: ProgramToken,
  allowed: readonly K[],
): ParsedWorldBlock<K> | null => {
  const kind = kindToken.value as K;
  if (!allowed.includes(kind)) {
    reportNull(
      cursor,
      'world.unknown-block',
      `Unknown block kind "${kindToken.value}".`,
      hintClosest(kindToken.value, allowed),
      kindToken.span,
    );
    skipStatement(cursor);
    return null;
  }
  const name = expectIdentifier(cursor, `a name for ${kind}`);
  if (!name || !expectSymbol(cursor, '{', `Open "${kind}" with "{".`)) {
    skipStatement(cursor);
    return null;
  }
  let camera: ParsedWorldBlock['camera'];
  const lens = (key: ProgramToken) => {
    if (key.value !== 'camera' || camera || !isSymbol(cursor, '{')) {
      const msg = `Preview "${name.value}" holds fields and one camera block, not "${key.value}".`;
      cursor.fail('world.unknown-block', msg, key.span, 'Write one camera { ... } block.');
      return skipStatement(cursor);
    }
    consume(cursor);
    const body = parseFields(cursor, WORLD_LENS_TABLE, 'camera', name.value);
    camera = { fields: body.fields, span: joinSpans(key.span, body.close?.span ?? key.span) };
  };
  const terrain = kind === 'terrain' ? children(cursor, OPERATIONS) : undefined;
  const child = kind === 'preview' ? lens : terrain?.read;
  const { fields, close } = parseFields(cursor, statementFields(kind), kind, name.value, child);
  return {
    kind,
    name: name.value,
    fields,
    ...(camera && { camera }),
    ...(terrain?.body.length && { body: terrain.body }),
    span: joinSpans(kindToken.span, close?.span ?? name.span),
  };
};

const parseHeader = (cursor: Cursor) => {
  const start = current(cursor).span;
  const expectWord = (kind: string, expected: string, code: string) => {
    const token = current(cursor);
    if (token.kind === kind && token.value === expected) {
      consume(cursor);
      return true;
    }
    // The language and its version are refused with the message every source header has.
    const msg =
      expected === 'world'
        ? `Expected "world" in the world header, but found ${describe(token)}.`
        : `Expected "${ASHFOX_GRAMMAR}".`;
    cursor.fail(code, msg, token.span, 'Start with: ashfox 1 world delta {');
    return false;
  };
  if (!expectWord('identifier', 'ashfox', 'world.expected-header')) return null;
  if (!expectWord('number', '1', 'world.expected-header')) return null;
  if (!expectWord('identifier', 'world', 'world.expected-world')) return null;
  const name = expectIdentifier(cursor, 'a world name');
  return name && expectSymbol(cursor, '{', 'Open the world block with "{".')
    ? { name: name.value, start }
    : null;
};

/** Parses world source via the shared ashfox 1 token stream into an immutable draft. */
export const parseWorldIntent = (source: string, path = 'world.ashfox'): WorldParseResult => {
  const lex = lexProgramSource(source);
  const diags: WorldIntentDiagnostic[] = [];
  const fail = createDiagSink(path, diags);
  for (const d of lex.diagnostics)
    fail(d.code, d.message, d.span, d.hint ?? 'Fix the lexer error.');
  if (lex.tokens.length === 0) {
    fail(
      'world.empty',
      'World source is empty.',
      ORIGIN_SPAN,
      'Start with: ashfox 1 world delta { ... }',
    );
    return deepFreeze({ draft: null, diagnostics: diags });
  }
  const cursor: Cursor = { tokens: lex.tokens, diags, fail, index: 0 };
  const header = parseHeader(cursor);
  if (!header) return deepFreeze({ draft: null, diagnostics: diags });
  const [imports, aliases, blocks] = [
    [] as WorldImportSpec[],
    new Set<string>(),
    [] as ParsedWorldBlock[],
  ];
  const [fields, byName] = [
    {} as Record<string, ParsedWorldField>,
    new Map<string, ParsedWorldBlock>(),
  ];
  while (current(cursor).kind !== 'eof' && !isSymbol(cursor, '}')) {
    if (current(cursor).kind === 'identifier' && current(cursor).value === 'import') {
      parseImport(cursor, imports, aliases);
      continue;
    }
    const key = expectIdentifier(cursor, 'a field, import, or block declaration');
    if (!key) {
      skipStatement(cursor);
      continue;
    }
    if (isSymbol(cursor, '=')) {
      parseAssignment(cursor, fieldsForBlock('world'), 'world', key, fields);
      continue;
    }
    const block = parseBlock(cursor, key, WORLD_BLOCK_KINDS);
    if (!block) continue;
    const prev = byName.get(block.name);
    if (prev) {
      const a = `${prev.kind} at line ${prev.span.start.line}:${prev.span.start.column}`;
      const b = `${block.kind} at line ${block.span.start.line}:${block.span.start.column}`;
      fail(
        'world.duplicate-block',
        `Block name "${block.name}" is already used (${a} and ${b}).`,
        block.span,
        `Rename "${block.name}" so block names are unique.`,
      );
    } else {
      byName.set(block.name, block);
      blocks.push(block);
    }
  }
  const close = expectSymbol(cursor, '}', 'Close the world block with "}".');
  if (current(cursor).kind !== 'eof') {
    const msg = `Unexpected token ${describe(current(cursor))} after closing "}".`;
    cursor.fail(
      'world.trailing-tokens',
      msg,
      current(cursor).span,
      'Remove the extra tokens after "}".',
    );
  }
  if (diags.length > 0) return deepFreeze({ draft: null, diagnostics: diags });
  const span = joinSpans(header.start, close ? close.span : current(cursor).span);
  return deepFreeze({
    draft: { sourcePath: path, name: header.name, imports, fields, blocks, span },
    diagnostics: [],
  });
};
