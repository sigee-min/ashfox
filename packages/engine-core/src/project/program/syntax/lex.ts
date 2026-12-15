import {
  declFailure,
  rootDiagnostics,
  ASHFOX_UNIT_SUFFIXES,
  createLineTable,
  spanInLineTable,
} from '@ashfox/internal-contracts';
import { sourceLengthDiagnostic, sourceSpan } from '../../source/lexer';
import { docsHint, suggestUnit } from '../../source/suggest';
import type { SourceDiagnostic, SourceSpan } from '../../source/contract';

type ProgramTokenKind = 'identifier' | 'number' | 'string' | 'color' | 'symbol' | 'eof';

export interface ProgramToken {
  readonly kind: ProgramTokenKind;
  readonly value: string;
  readonly span: SourceSpan;
}

// Expand only model/module imports, keeping each binding's source token for diagnostics.
const importGroup = (tokens: readonly ProgramToken[], start: number) => {
  if (tokens[start + 1]?.kind !== 'string' || tokens[start + 2]?.value !== '{') return null;
  const names: ProgramToken[] = [];
  let i = start + 3;
  while (tokens[i]?.kind === 'identifier') {
    names.push(tokens[i++]!);
    if (tokens[i]?.value !== ',') break;
    i++;
    if (tokens[i]?.kind !== 'identifier') return null;
  }
  if (!names.length || tokens[i]?.value !== '}' || tokens[i + 1]?.value !== ';') return null;
  return { names, end: i + 1 };
};

const expandImports = (tokens: ProgramToken[]) => {
  if (tokens[2]?.value !== 'model' && tokens[2]?.value !== 'module') return tokens;
  let from = 0;
  const out: ProgramToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i]!;
    if (keyword.kind !== 'identifier' || keyword.value !== 'import') continue;
    const group = importGroup(tokens, i);
    if (!group) continue;
    for (let j = from; j < i; j++) out.push(tokens[j]!);
    for (const name of group.names) {
      const binding = Object.freeze({
        kind: 'identifier' as const,
        value: 'as',
        span: name.span,
        binding: 'direct' as const,
      });
      out.push(keyword, tokens[i + 1]!, binding, name, tokens[group.end]!);
    }
    i = group.end;
    from = i + 1;
  }
  if (!from) return tokens;
  for (let i = from; i < tokens.length; i++) out.push(tokens[i]!);
  return out;
};
const isIdentStartCode = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

const isIdentPartCode = (code: number): boolean =>
  isIdentStartCode(code) || (code >= 48 && code <= 57);

const isDigitCode = (code: number): boolean => code >= 48 && code <= 57;

const isHexCode = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);

const isSpaceAt = (source: string, index: number): boolean => {
  const code = source.charCodeAt(index);
  if (code < 128) return code === 32 || (code >= 9 && code <= 13);
  return /\s/.test(source[index]!);
};

const isAlphaOrPercentCode = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 37;

const hex = (value: string): boolean => {
  if (value.length !== 6 && value.length !== 8) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isHexCode(value.charCodeAt(i))) return false;
  }
  return true;
};

const TWO_CHARACTER_SYMBOLS: ReadonlySet<string> = new Set(['==', '!=', '<=', '>=', '..', '->']);
const ONE_CHARACTER_SYMBOLS = '{}[](),;=:+-*/%<>.?|';

export const ALLOWED_NUMBER_UNITS: ReadonlySet<string> = new Set(['', ...ASHFOX_UNIT_SUFFIXES]);

type SpanFactory = (start: number, end: number) => SourceSpan;

const spanFactoryFor = (source: string): SpanFactory => {
  const table = createLineTable(source);
  return (start, end): SourceSpan => spanInLineTable(table, start, end);
};

const issue = (code: string, message: string, span: SourceSpan, hint?: string): SourceDiagnostic =>
  Object.freeze({ ...declFailure(code, message, span), ...(hint !== undefined ? { hint } : {}) });

const token = (
  kind: ProgramTokenKind,
  value: string,
  span: SpanFactory,
  start: number,
  end: number,
): ProgramToken => Object.freeze({ kind, value, span: span(start, end) });

/** Mutable cursor shared by the scanners of one lexer run. */
interface LexState {
  readonly source: string;
  readonly span: SpanFactory;
  readonly tokens: ProgramToken[];
  readonly diagnostics: SourceDiagnostic[];
  index: number;
}

/** Consumes one lexeme starting at `current` and reports whether it applied. */
type Scanner = (state: LexState, current: string) => boolean;

const at = (state: LexState, offset = 0): string => state.source[state.index + offset] ?? '';

const report = (
  state: LexState,
  code: string,
  message: string,
  start: number,
  end: number,
  hint?: string,
): void => {
  state.diagnostics.push(issue(code, message, state.span(start, end), hint));
};

const add = (state: LexState, kind: ProgramTokenKind, value: string, start: number): void => {
  state.tokens.push(token(kind, value, state.span, start, state.index));
};

const skipCodes = (state: LexState, accept: (code: number) => boolean): void => {
  const { source } = state;
  let idx = state.index;
  while (idx < source.length && accept(source.charCodeAt(idx))) idx += 1;
  state.index = idx;
};

const skipWhitespaceRun = (state: LexState): void => {
  const { source } = state;
  let idx = state.index;
  while (idx < source.length && isSpaceAt(source, idx)) idx += 1;
  state.index = idx;
};

const skipLineComment: Scanner = (state, current) => {
  if (current !== '/' || at(state, 1) !== '/') return false;
  const nl = state.source.indexOf('\n', state.index + 2);
  state.index = nl === -1 ? state.source.length : nl;
  return true;
};

const skipBlockComment: Scanner = (state, current) => {
  if (current !== '/' || at(state, 1) !== '*') return false;
  const start = state.index;
  const close = state.source.indexOf('*/', start + 2);
  state.index = close === -1 ? state.source.length : close + 2;
  if (close === -1) {
    report(
      state,
      'program.unclosed-comment',
      'Block comments must close with */.',
      start,
      state.index,
    );
  }
  return true;
};

/** Reads one backslash escape and returns the decoded character, if valid. */
const readEscape = (state: LexState): string => {
  const escaped = state.source[state.index + 1];
  if (escaped === '"' || escaped === '\\') {
    state.index += 2;
    return escaped;
  }
  report(
    state,
    'program.invalid-escape',
    'Only \\" and \\\\ escapes are allowed in strings.',
    state.index,
    Math.min(state.source.length, state.index + 2),
  );
  state.index += escaped === undefined ? 1 : 2;
  return '';
};

/** Reads string contents up to the closing quote; reports whether it closed. */
const readStringBody = (state: LexState): { readonly value: string; readonly closed: boolean } => {
  let value = '';
  while (state.index < state.source.length) {
    const character = state.source[state.index]!;
    if (character === '"') {
      state.index += 1;
      return { value, closed: true };
    }
    if (character === '\n' || character === '\r') break;
    if (character === '\\') {
      value += readEscape(state);
      continue;
    }
    value += character;
    state.index += 1;
  }
  return { value, closed: false };
};

const scanString: Scanner = (state, current) => {
  if (current !== '"') return false;
  const start = state.index;
  state.index += 1;
  const { value, closed } = readStringBody(state);
  if (!closed) {
    report(
      state,
      'program.unclosed-string',
      'Quoted strings must close on the same line.',
      start,
      state.index,
    );
  }
  add(state, 'string', value, start);
  return true;
};

const scanColor: Scanner = (state, current) => {
  if (current !== '#') return false;
  const start = state.index;
  state.index += 1;
  skipCodes(state, isHexCode);
  const value = state.source.slice(start + 1, state.index);
  if (!hex(value)) {
    report(
      state,
      'program.invalid-color',
      'Colors must contain six or eight hexadecimal digits after #.',
      start,
      state.index,
    );
  }
  add(state, 'color', '#' + value.toLowerCase(), start);
  return true;
};

const scanNumber: Scanner = (state, current) => {
  const code = current.charCodeAt(0);
  if (
    !isDigitCode(code) &&
    !(code === 46 && isDigitCode(state.source.charCodeAt(state.index + 1)))
  ) {
    return false;
  }
  const start = state.index;
  if (code === 46) state.index += 1;
  skipCodes(state, isDigitCode);
  if (
    code !== 46 &&
    state.source.charCodeAt(state.index) === 46 &&
    isDigitCode(state.source.charCodeAt(state.index + 1))
  ) {
    state.index += 1;
    skipCodes(state, isDigitCode);
  }
  const unitStart = state.index;
  skipCodes(state, isAlphaOrPercentCode);
  const rawUnit = state.source.slice(unitStart, state.index);
  if (!ALLOWED_NUMBER_UNITS.has(rawUnit)) {
    const suggested = suggestUnit(rawUnit, ALLOWED_NUMBER_UNITS);
    state.diagnostics.push(
      Object.freeze({
        ...declFailure(
          'program.invalid-number-unit',
          `Unsupported numeric unit "${rawUnit}".`,
          state.span(unitStart, state.index),
          {
            expected: { type: 'unit', allowed: ASHFOX_UNIT_SUFFIXES },
            actual: rawUnit,
            ...(suggested ? { suggestions: [suggested] } : {}),
          },
        ),
        hint: docsHint('model'),
      }),
    );
  }
  add(state, 'number', state.source.slice(start, state.index), start);
  return true;
};

/** Reads `{name}` after `$`; the cursor sits on the opening brace. */
const readBracedInterpolation = (state: LexState, marker: number): void => {
  state.index += 1;
  if (!isIdentStartCode(state.source.charCodeAt(state.index))) {
    report(
      state,
      'program.invalid-interpolation',
      'Interpolation must name an identifier inside ${...}.',
      marker,
      Math.min(state.source.length, state.index + 1),
    );
  } else {
    state.index += 1;
    skipCodes(state, isIdentPartCode);
  }
  if (at(state) === '}') state.index += 1;
  else {
    report(
      state,
      'program.invalid-interpolation',
      'Braced interpolation must close with }.',
      marker,
      state.index,
    );
  }
};

/** Reads one `$name` or `${name}` interpolation; returns false when the identifier ends. */
const readInterpolation = (state: LexState): boolean => {
  const marker = state.index;
  state.index += 1;
  if (at(state) === '{') {
    readBracedInterpolation(state, marker);
    return true;
  }
  if (!isIdentStartCode(state.source.charCodeAt(state.index))) {
    report(
      state,
      'program.invalid-interpolation',
      'Interpolation must name an identifier after $.',
      marker,
      Math.min(state.source.length, state.index + 1),
    );
    return false;
  }
  state.index += 1;
  skipCodes(state, isIdentPartCode);
  return true;
};

const scanIdentifier: Scanner = (state, current) => {
  const code = current.charCodeAt(0);
  const nextCode = state.source.charCodeAt(state.index + 1);
  const interpolated = code === 36 && (isIdentStartCode(nextCode) || nextCode === 123);
  if (!isIdentStartCode(code) && !interpolated) return false;
  const start = state.index;
  if (isIdentStartCode(code)) state.index += 1;
  while (state.index < state.source.length) {
    skipCodes(state, isIdentPartCode);
    if (state.source.charCodeAt(state.index) !== 36 || !readInterpolation(state)) break;
  }
  add(state, 'identifier', state.source.slice(start, state.index), start);
  return true;
};

const scanSymbol: Scanner = (state, current) => {
  const two = state.source.slice(state.index, state.index + 2);
  const value = TWO_CHARACTER_SYMBOLS.has(two)
    ? two
    : ONE_CHARACTER_SYMBOLS.includes(current)
      ? current
      : null;
  if (value === null) return false;
  const start = state.index;
  state.index += value.length;
  add(state, 'symbol', value, start);
  return true;
};

const scanSlashToken = (state: LexState, current: string): boolean =>
  skipLineComment(state, current) || skipBlockComment(state, current) || scanSymbol(state, current);

const scanNext = (state: LexState, current: string): boolean => {
  const code = current.charCodeAt(0);
  if (isSpaceAt(state.source, state.index)) {
    skipWhitespaceRun(state);
    return true;
  }
  if (code === 47) return scanSlashToken(state, current);
  if (code === 34) return scanString(state, current);
  if (code === 35) return scanColor(state, current);
  if (isDigitCode(code) || code === 46) {
    if (scanNumber(state, current)) return true;
  }
  if (isIdentStartCode(code) || code === 36) {
    if (scanIdentifier(state, current)) return true;
  }
  return scanSymbol(state, current);
};

/** Lexer for the unified `ashfox 1` source language. Newlines are insignificant. */
const scanProgram = (
  source: string,
  limit: number,
): {
  readonly tokens: readonly ProgramToken[];
  readonly diagnostics: readonly SourceDiagnostic[];
} => {
  const lengthIssue = sourceLengthDiagnostic(source);
  if (lengthIssue) {
    const eof = token(
      'eof',
      '',
      (start, end) => sourceSpan(source, start, end),
      source.length,
      source.length,
    );
    return Object.freeze({
      tokens: Object.freeze([eof]),
      diagnostics: Object.freeze([lengthIssue]),
    });
  }
  const span = spanFactoryFor(source);
  const state: LexState = { source, span, tokens: [], diagnostics: [], index: 0 };
  while (state.index < source.length && state.tokens.length < limit) {
    const current = source[state.index]!;
    if (scanNext(state, current)) continue;
    report(
      state,
      'program.invalid-character',
      'Unexpected character "' + current + '".',
      state.index,
      state.index + 1,
    );
    state.index += 1;
  }
  state.tokens.push(token('eof', '', span, source.length, source.length));
  return Object.freeze({
    tokens: Object.freeze(expandImports(state.tokens)),
    diagnostics: Object.freeze(rootDiagnostics(state.diagnostics)),
  });
};

export const lexProgramSource = (source: string) => scanProgram(source, Infinity);

// Discovery only needs the third token. Domain parsers still validate the complete source.
export const programTopKind = (source: string) => scanProgram(source, 3).tokens[2]?.value;

/** Unknown suffixes leave complete number tokens. Prefer the lexer's suffix span
 * over a second diagnostic from the expression reader on the entire literal. */
export const recoverUnitDiagnostics = (
  lexical: ReturnType<typeof lexProgramSource>,
  limit: number,
  parse: () => readonly SourceDiagnostic[],
): readonly SourceDiagnostic[] => {
  const { diagnostics, tokens } = lexical;
  if (
    tokens.length > limit ||
    diagnostics.some(
      (d) => d.code !== 'program.invalid-number-unit' && d.code !== 'program.invalid-character',
    )
  )
    return diagnostics;
  // Dropped characters leave the parser looking at the next token, across any trivia.
  const suffixEnds = new Set<number>();
  const recoveryStarts = new Set<number>();
  let index = 0;
  for (const issue of diagnostics) {
    const end = issue.span.end.offset;
    if (issue.code === 'program.invalid-number-unit') {
      suffixEnds.add(end);
      continue;
    }
    while (index < tokens.length && tokens[index]!.span.start.offset < end) index++;
    if (tokens[index]) recoveryStarts.add(tokens[index]!.span.start.offset);
  }
  const additional = parse().filter((d) => {
    if (d.code.endsWith('.invalid-number-unit')) return !suffixEnds.has(d.span.end.offset);
    return !recoveryStarts.has(d.span.start.offset) && !suffixEnds.has(d.span.start.offset);
  });
  return rootDiagnostics(
    [...diagnostics, ...additional].sort((a, b) => a.span.start.offset - b.span.start.offset),
  );
};

/** Resume at the next sibling. Delimiters inside strings or nested blocks do not end it. */
export const afterStatement = (tokens: readonly ProgramToken[], start: number): number => {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === 'eof') return i;
    if (token.kind !== 'symbol') continue;
    if (token.value === '{') depth++;
    if (token.value === '}') depth--;
    if (depth < 0) return i;
    if (!depth && (token.value === ';' || token.value === '}')) return i + 1;
  }
  return tokens.length;
};
