import {
  declFailure,
  diagnosticDetails,
  sourceSpanFromLineTable,
  type DiagnosticDetails,
} from '@ashfox/internal-contracts';
import type { ProgramToken } from '../program/syntax/lex';
import type { SourceSpan } from '../source/contract';
import { SourceFailureError, sourceLocation } from '../source/failure';

/** Throws a located `declaration.contract` source failure for an outputs/preview declaration. */
export function failDecl(
  file: string,
  message: string,
  span?: SourceSpan,
  details?: DiagnosticDetails,
): never {
  const issue = declFailure(
    'declaration.contract',
    message,
    span ?? sourceSpanFromLineTable('', 0, 0),
    details,
  );
  throw new SourceFailureError([
    {
      ...diagnosticDetails(issue),
      code: issue.code,
      file,
      message: issue.message,
      ...(span && { location: sourceLocation(file, span)! }),
    },
  ]);
}

/** Reads a signed numeric, string, boolean, or identifier scalar token from a declaration block. */
export const readScalarToken = (
  tokens: readonly ProgramToken[],
  index: number,
  file: string,
): { readonly value: unknown; readonly nextIndex: number } => {
  const tok = tokens[index];
  if (!tok || tok.kind === 'eof') failDecl(file, 'Unexpected end of declaration block');
  if (tok.kind === 'symbol' && tok.value === '-') {
    const num = tokens[index + 1];
    if (num?.kind !== 'number') failDecl(file, 'Expected number after "-"');
    return { value: -Number(num.value), nextIndex: index + 2 };
  }
  if (tok.kind === 'number') return { value: Number(tok.value), nextIndex: index + 1 };
  if (tok.kind === 'string') return { value: tok.value, nextIndex: index + 1 };
  if (tok.kind === 'identifier') {
    if (tok.value === 'true') return { value: true, nextIndex: index + 1 };
    if (tok.value === 'false') return { value: false, nextIndex: index + 1 };
    return { value: tok.value, nextIndex: index + 1 };
  }
  return failDecl(file, `Unexpected token "${tok.value}"`);
};

export const isDeclSymbol = (token: ProgramToken | undefined, value: string): boolean =>
  token?.kind === 'symbol' && token.value === value;

export const expectTok = (
  tokens: readonly ProgramToken[],
  index: number,
  value: string,
  file: string,
): number => {
  const tok = tokens[index];
  if (!isDeclSymbol(tok, value))
    failDecl(
      file,
      `Expected symbol "${value}", got ${tok?.kind ?? 'EOF'} "${tok?.value ?? ''}"`,
      tok?.span,
    );
  return index + 1;
};
