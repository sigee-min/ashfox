import { declFailure } from '@ashfox/internal-contracts';
import type { SourceDiagnostic } from './contract';
import type { ProgramToken as Token } from './lex';
import { constantAt } from './constant';
import { MAX_STATIC_FOR_TOKENS } from './staticForExpr';

type Tokens = readonly Token[];
type Scope = Map<string, Tokens>;
const starts = new Set(['=', ',', '[', '(', '..']);
const follows = new Set(['+', '-', '*', '/', '%']);
const terminator = (tokens: Tokens, start: number, end: string) => {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'symbol') continue;
    if (!depth && token.value === end) return i;
    if ('([{'.includes(token.value)) depth++;
    if (')]}'.includes(token.value) && --depth < 0) break;
  }
  return -1;
};

export const foldConstants = (tokens: Tokens): Tokens => {
  const out: Token[] = [];
  for (let i = 0; i < tokens.length;) {
    const t = tokens[i]!;
    if (t.kind === 'identifier' && t.value === 'design' && tokens[i + 2]?.value === '{') {
      const end = terminator(tokens, i + 3, '}');
      if (end > 0) {
        while (i <= end) out.push(tokens[i++]!);
        continue;
      }
    }
    const prev = tokens[i - 1];
    if (
      prev?.kind === 'symbol' &&
      starts.has(prev.value) &&
      (t.value === '(' || follows.has(tokens[i + 1]?.value ?? ''))
    ) {
      const folded = constantAt(tokens, i);
      if (folded) {
        out.push(...folded.tokens);
        i = folded.next;
        continue;
      }
    }
    out.push(t);
    i++;
  }
  return out;
};

const bindingAt = (tokens: Tokens, i: number, scope: Scope) => {
  const t = tokens[i]!;
  if (t.kind !== 'identifier' || tokens[i - 1]?.value === '.') return;
  if (tokens[i + 1]?.value === '.') {
    const value = scope.get(t.value + '.' + tokens[i + 2]?.value);
    if (value) return { value, length: 3 };
  }
  const previous = tokens[i - 1]?.value ?? '';
  const value = scope.get(t.value);
  if (value && (starts.has(previous) || follows.has(previous) || previous === 'in'))
    return { value, length: 1 };
};

const substitute = (tokens: Tokens, scope: Scope, diagnostics: SourceDiagnostic[]) => {
  const out: Token[] = [];
  for (let i = 0; i < tokens.length;) {
    const key = bindingAt(tokens, i, scope);
    if (!key) {
      out.push(tokens[i++]!);
      continue;
    }
    const span = { start: tokens[i]!.span.start, end: tokens[i + key.length - 1]!.span.end };
    if (out.length + key.value.length > MAX_STATIC_FOR_TOKENS) {
      diagnostics.push(
        declFailure(
          'program.expression-limit',
          'Expanded expression exceeds the token budget.',
          span,
        ),
      );
      break;
    }
    for (const token of key.value) out.push({ ...token, span });
    i += key.length;
  }
  return out;
};

const readFields = (
  tokens: Tokens,
  start: number,
  end: number,
  name: string,
  scope: Scope,
  diagnostics: SourceDiagnostic[],
) => {
  for (let i = start; i < end;) {
    const key = tokens[i]!;
    const semi = terminator(tokens, i, ';');
    if (key.kind !== 'identifier' || tokens[i + 1]?.value !== '=' || semi <= i + 2 || semi >= end) {
      diagnostics.push(
        declFailure('program.invalid-binding', 'Expected name = value; in ' + name + '.', key.span),
      );
      return;
    }
    const path = name + '.' + key.value;
    if (scope.has(path))
      diagnostics.push(
        declFailure('program.duplicate-binding', 'Duplicate binding ' + path + '.', key.span),
      );
    const value = foldConstants(
      substitute(tokens.slice(i + 1, semi + 1), scope, diagnostics),
    ).slice(1, -1);
    scope.set(path, value);
    if (name === 'params') scope.set(key.value, value);
    i = semi + 1;
  }
};

// Explicit compile-time bindings are local to a unit. Keep exported designs and
// configurable module parameters for the linker, which owns overrides.
export const bindConstants = (tokens: Tokens, diagnostics: SourceDiagnostic[]): Tokens => {
  const scope: Scope = new Map();
  const out: Token[] = [];
  const kind = tokens[2]?.value;
  const qualified = tokens.some((t, i) => t.value === 'params' && tokens[i + 1]?.value === '.');
  let depth = 0;
  for (let i = 0; i < tokens.length;) {
    const token = tokens[i]!;
    if (depth === 1 && token.kind === 'identifier' && tokens[i - 1]?.value !== 'export') {
      const params =
        tokens[i - 1]?.value !== 'design' &&
        token.value === 'params' &&
        tokens[i + 1]?.value === '{';
      const design =
        token.value === 'design' && tokens[i + 2]?.value === '{' && tokens[i + 4]?.value === '=';
      if (params || design) {
        const begin = i + (params ? 2 : 3);
        const end = terminator(tokens, begin, '}');
        const local =
          design ||
          qualified ||
          kind === 'model' ||
          kind === 'sprite' ||
          kind === 'world' ||
          tokens.slice(begin, end).some((t) => t.value === '[' || t.value === '{');
        if (end !== -1 && local) {
          readFields(
            tokens,
            begin,
            end,
            params ? 'params' : tokens[i + 1]!.value,
            scope,
            diagnostics,
          );
          i = end + 1;
          continue;
        }
      }
    }
    if (token.kind === 'symbol' && token.value === '{') depth++;
    if (token.kind === 'symbol' && token.value === '}') depth--;
    out.push(token);
    i++;
  }
  return scope.size ? substitute(out, scope, diagnostics) : tokens;
};
