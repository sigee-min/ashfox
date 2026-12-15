import { scanProgram } from './lex';
import { expandStaticForTokens } from './staticFor';
import type { SourceDiagnostic } from './contract';

// The audio reader consumes text. Preserve original trivia and exact decimal
// spellings wherever expansion leaves tokens intact.
export const expandSoundSource = (source: string, fail: (issue: SourceDiagnostic) => never) => {
  const scanned = scanProgram(source, Infinity);
  const expanded = expandStaticForTokens(scanned.tokens);
  if (expanded.diagnostics[0]) return fail(expanded.diagnostics[0]);
  if (
    expanded.tokens.length === scanned.tokens.length &&
    expanded.tokens.every((t, i) => t === scanned.tokens[i])
  )
    return source;
  const originals = new Set(scanned.tokens);
  let result = '',
    last = 0;
  for (const token of expanded.tokens) {
    const start = token.span.start.offset;
    const end = token.span.end.offset;
    const gap = source.slice(last, start);
    result += start >= last && !gap.trim() ? gap : ' ';
    result += originals.has(token)
      ? source.slice(start, end)
      : token.kind === 'string'
        ? JSON.stringify(token.value)
        : token.value;
    last = end;
  }
  return result;
};
