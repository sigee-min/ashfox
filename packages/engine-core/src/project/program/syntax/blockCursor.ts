import { failDecl } from '../../directory/declTokens';
import { afterStatement } from '@ashfox/internal-contracts/program';
import { declFailure, type DiagnosticDetails } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { snakeDetails, docsHint } from '../../source/suggest';
import { toSnakeCaseTrap } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../source/contract';
import type { AshfoxParseDiagnostic } from './blockAst';
import type { ProgramToken } from './lex';
import { PROGRAM_PARSE_NESTING_LIMIT } from '../../limits';

export class BlockAbort extends Error {}

const SNAKE_CASE_RE = /^[a-z][a-z0-9_]*$/;

interface TokenState {
  readonly tokens: readonly ProgramToken[];
  readonly path: string;
  readonly diagnostics: AshfoxParseDiagnostic[];
  index: number;
  depth: number;
}

export interface BlockParserState extends TokenState {
  readonly asset?: false;
  readonly imports: ReadonlySet<string>;
  statements: number;
  model?: 'preview' | 'outputs' | 'camera';
  maxFields?: number;
  truncated?: boolean | Error;
}

export interface AssetExpressionState extends TokenState {
  readonly asset: true;
  readonly model?: never;
}

export type ExpressionState = BlockParserState | AssetExpressionState;

export const joinSpan = (left: SourceSpan, right: SourceSpan): SourceSpan =>
  Object.freeze({ start: left.start, end: right.end });

export const currentTok = (s: ExpressionState): ProgramToken =>
  s.tokens[s.index] ?? s.tokens[s.tokens.length - 1]!;

export const peekTok = (s: ExpressionState, offset = 1): ProgramToken =>
  s.tokens[Math.min(s.index + offset, s.tokens.length - 1)]!;

export const atEnd = (s: ExpressionState): boolean => currentTok(s).kind === 'eof';

export const checkSym = (s: ExpressionState, value: string): boolean =>
  !atEnd(s) && currentTok(s).kind === 'symbol' && currentTok(s).value === value;

export const checkWord = (s: ExpressionState, value: string): boolean =>
  !atEnd(s) && currentTok(s).kind === 'identifier' && currentTok(s).value === value;

export const takeTok = (s: ExpressionState): ProgramToken => {
  const tok = currentTok(s);
  if (!atEnd(s)) s.index += 1;
  return tok;
};

export const failAt = (
  s: ExpressionState,
  code: string,
  message: string,
  tok = currentTok(s),
  hint?: string,
  details?: DiagnosticDetails,
): void => {
  s.diagnostics.push(
    freeze({
      ...declFailure(code, message, tok.span, details),
      path: s.path,
      span: tok.span,
      ...(hint !== undefined ? { hint } : {}),
    }),
  );
};

export const matchSym = (s: ExpressionState, value: string): boolean => {
  if (!checkSym(s, value)) return false;
  takeTok(s);
  return true;
};

export const expectSym = (s: ExpressionState, value: string, message: string): ProgramToken => {
  if (checkSym(s, value)) return takeTok(s);
  if (s.model) {
    const tok = currentTok(s);
    failDecl(s.path, `Expected symbol "${value}", got ${tok.kind} "${tok.value}"`, tok.span);
  }
  failAt(s, s.asset ? 'asset.expected-token' : 'program.expected-token', message);
  return currentTok(s);
};

export const expectWord = (s: BlockParserState, value: string, message: string): ProgramToken => {
  if (checkWord(s, value)) return takeTok(s);
  failAt(s, 'program.expected-token', message);
  return currentTok(s);
};

export const enterDepth = (s: ExpressionState, tok = currentTok(s)): void => {
  s.depth += 1;
  if (s.depth > PROGRAM_PARSE_NESTING_LIMIT) {
    if (s.asset)
      failAt(s, 'asset.nesting-limit', 'Asset source nesting exceeds the parser limit.', tok);
    else failAt(s, 'program.nesting-limit', 'Source nesting exceeds the parser limit.', tok);
    throw new BlockAbort();
  }
};

export const leaveDepth = (s: ExpressionState): void => {
  s.depth -= 1;
};

export const countStmt = (s: BlockParserState): void => {
  s.statements += 1;
  if (s.statements > 8192) {
    failAt(s, 'program.statement-limit', 'Source exceeds the maximum statement count.');
    throw new BlockAbort();
  }
};

export const recoverStmt = (s: BlockParserState): void => {
  s.index = afterStatement(s.tokens, s.index);
};

export const expectIdent = (
  s: BlockParserState,
  message = 'Expected an identifier.',
): ProgramToken => {
  const tok = currentTok(s);
  if (tok.kind === 'identifier' && !tok.value.includes('$')) {
    takeTok(s);
    return tok;
  }
  failAt(s, 'program.expected-identifier', message, tok);
  return tok;
};

export const validateSnakeKey = (s: BlockParserState, tok: ProgramToken): void => {
  if (s.model || SNAKE_CASE_RE.test(tok.value)) return;
  const snake = toSnakeCaseTrap(tok.value);
  failAt(
    s,
    'program.invalid-key',
    `Identifier "${tok.value}" must be snake_case in ashfox 1.`,
    tok,
    docsHint('model'),
    snakeDetails(tok.value, snake),
  );
};

export const readDottedPath = (
  s: BlockParserState,
  requireSnake: boolean,
  message = 'Expected a name.',
): {
  readonly segments: readonly string[];
  readonly value: string;
  readonly span: SourceSpan;
} => {
  const first = expectIdent(s, message);
  if (requireSnake) validateSnakeKey(s, first);
  const segments = [first.value];
  let endSpan = first.span;
  while (!s.model && matchSym(s, '.')) {
    const next = expectIdent(s, 'Expected an identifier after ".". ');
    if (requireSnake) validateSnakeKey(s, next);
    segments.push(next.value);
    endSpan = next.span;
  }
  return freeze({
    segments: freeze(segments),
    value: segments.join('.'),
    span: joinSpan(first.span, endSpan),
  });
};
