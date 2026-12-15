import { afterStatement } from '@ashfox/internal-contracts/program';
import { declFailure, type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { ProgramExpr } from '../syntax/contract';
import { parseProgramExpression } from '../syntax/expression';
import { PROGRAM_PARSE_NESTING_LIMIT } from '../../limits';
import type { SourceSpan } from '../../source/contract';
import type { AssetDiagnostic, AssetQualifiedName } from './contract';
import {
  ParserAbort,
  badName,
  isAssignmentTokens,
  isKebabAssignmentTokens,
  join,
  type Token,
} from './parserSupport';

export class ParserLimit extends ParserAbort {}

/** Low-level token stream cursor, diagnostic recorder, and recovery primitives for asset parsing. */
export class ParserCursor {
  protected index = 0;
  private depth = 0;
  private declarations = 0;
  protected lastBlockEnd: SourceSpan | null = null;
  protected readonly diagnostics: AssetDiagnostic[] = [];

  constructor(
    protected readonly tokens: readonly Token[],
    protected readonly source: string,
    protected readonly path: string,
  ) {}

  protected current(): Token {
    return this.tokens[this.index] ?? this.tokens[this.tokens.length - 1]!;
  }

  protected end(): boolean {
    return this.current().kind === 'eof';
  }

  protected take(): Token {
    const token = this.current();
    if (!this.end()) this.index += 1;
    return token;
  }

  protected prevSpan(): SourceSpan {
    return this.tokens[Math.max(0, this.index - 1)]!.span;
  }

  protected nextIsWord(value: string): boolean {
    const next = this.tokens[this.index + 1];
    return next?.kind === 'identifier' && next.value === value;
  }

  protected check(value: string): boolean {
    return !this.end() && this.current().kind === 'symbol' && this.current().value === value;
  }

  protected match(value: string): boolean {
    if (!this.check(value)) return false;
    this.take();
    return true;
  }

  protected checkWord(value: string): boolean {
    return !this.end() && this.current().kind === 'identifier' && this.current().value === value;
  }

  protected matchWord(value: string): boolean {
    if (!this.checkWord(value)) return false;
    this.take();
    return true;
  }

  protected fail(
    code: string,
    message: string,
    token = this.current(),
    hint?: string,
    details?: DiagnosticDetails,
  ): void {
    this.failSpan(code, message, token.span, hint, details);
  }

  protected failSpan(
    code: string,
    message: string,
    span: SourceSpan,
    hint?: string,
    details?: DiagnosticDetails,
  ): void {
    this.diagnostics.push(
      Object.freeze({
        ...declFailure(code, message, span, details),
        path: this.path,
        span,
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  }

  protected expect(value: string, message: string): Token {
    if (this.check(value)) return this.take();
    this.fail('asset.expected-token', message);
    return this.current();
  }

  protected expectWord(value: string, message: string): Token {
    if (this.checkWord(value)) return this.take();
    this.fail('asset.expected-token', message);
    return this.current();
  }

  protected enter(token = this.current()): void {
    this.depth += 1;
    if (this.depth > PROGRAM_PARSE_NESTING_LIMIT) {
      this.fail('asset.nesting-limit', 'Asset source nesting exceeds the parser limit.', token);
      throw new ParserLimit();
    }
  }

  protected leave(): void {
    this.depth -= 1;
  }

  protected count(): void {
    this.declarations += 1;
    if (this.declarations > 4096) {
      this.fail('asset.declaration-limit', 'Asset source declares too many entries.');
      throw new ParserLimit();
    }
  }

  protected recover(): void {
    this.index = afterStatement(this.tokens, this.index);
  }

  protected scopeError(scope: string): void {
    this.fail(
      'asset.invalid-scope',
      'Statement "' + this.current().value + '" is not allowed in ' + scope + ' scope.',
    );
    this.recover();
  }

  protected id(message = 'Expected an identifier.'): Token {
    const token = this.current();
    if (!badName(token)) {
      this.take();
      return token;
    }
    this.fail('asset.expected-identifier', message, token);
    return token;
  }

  protected qualified(message = 'Expected a qualified name.'): AssetQualifiedName {
    const first = this.id(message);
    const segments = [first.value];
    while (this.match('.')) {
      const next = this.id('Expected a name after the qualified-name dot.');
      segments.push(next.value);
      if (segments.length > 2) {
        this.fail(
          'asset.invalid-qualified-name',
          'Qualified names contain one local name and at most one module alias.',
          next,
        );
      }
    }
    return Object.freeze({
      kind: 'qualified-name',
      segments: Object.freeze(segments),
      span: join(first.span, this.prevSpan()),
    });
  }

  protected expression(): ProgramExpr {
    return parseProgramExpression({
      qualifiedNames: true,
      current: () => this.current(),
      take: () => this.take(),
      check: (value) => this.check(value),
      match: (value) => this.match(value),
      fail: (code, message, token, hint, details) =>
        this.fail(code.replace(/^(?:model|program)\./, 'asset.'), message, token, hint, details),
      enterDepth: () => this.enter(),
      leaveDepth: () => this.leave(),
    });
  }

  protected assignment(): boolean {
    return isAssignmentTokens(this.tokens, this.index);
  }

  protected kebabAssignment(): boolean {
    return isKebabAssignmentTokens(this.tokens, this.index);
  }

  protected finish(): void {
    if (this.match(';')) {
      this.lastBlockEnd = this.prevSpan();
      return;
    }
    if (this.check('}') || this.end()) {
      this.lastBlockEnd = this.current().span;
      return;
    }
    this.fail('asset.expected-terminator', 'Statements must end with ;.');
    this.recover();
  }

  protected finishEnd(): SourceSpan {
    return this.lastBlockEnd ?? this.current().span;
  }

  protected word(message: string): string {
    const token = this.current();
    if (token.kind === 'identifier') {
      this.take();
      return token.value;
    }
    this.fail('asset.expected-identifier', message, token);
    return '';
  }

  protected name(message = 'Expected a name.'): string {
    return this.id(message).value;
  }

  protected abort(): never {
    throw new ParserAbort();
  }
}
