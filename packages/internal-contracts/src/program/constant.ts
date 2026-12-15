import { parseDesignExpr, evalDesignExpr, DESIGN_UNIT_TO_SHORT } from '@ashfox/internal-contracts';
import type { ProgramToken as Token } from './lex';

const ops = new Set(['+', '-', '*', '/', '%']);
const stops = new Set([';', ')', ']', ',', '}', '..']);
const expressionEnd = (tokens: readonly Token[], start: number) => {
  let depth = 0,
    operator = false;
  for (let i = start; i < Math.min(start + 128, tokens.length); i++) {
    const t = tokens[i]!;
    if (t.kind === 'number') continue;
    if (t.kind !== 'symbol') break;
    if (depth === 0 && stops.has(t.value)) return operator ? i : null;
    if (t.value === '(') depth++;
    else if (t.value === ')') depth--;
    else if (ops.has(t.value)) operator = true;
    else break;
  }
  return null;
};

// Only materialize exact terminating decimals. Never round an expression before
// the field reader enforces its own precision, grid or integer contract.
const decimal = (n: bigint, d: bigint) => {
  let text = String(n / d);
  let remainder = n % d;
  if (remainder) text += '.';
  for (let i = 0; remainder && i < 18; i++) {
    remainder *= 10n;
    text += String(remainder / d);
    remainder %= d;
  }
  return remainder ? null : text;
};

export const constantAt = (tokens: readonly Token[], start: number) => {
  const next = expressionEnd(tokens, start);
  if (next === null) return null;
  const expression = tokens
    .slice(start, next)
    .map((t) => t.value)
    .join(' ');
  if (expression.length > 512) return null;
  const ast = parseDesignExpr(expression);
  if (!ast) return null;
  const value = evalDesignExpr(ast, '', new Map(), new Map(), new Set());
  if (value?.kind !== 'number') return null;
  const { numerator: n, denominator: d, unit } = value;
  const text = decimal((n < 0n ? -n : n) * (unit === 'ratio' ? 100n : 1n), d);
  if (!text) return null;
  const span = { start: tokens[start]!.span.start, end: tokens[next - 1]!.span.end };
  const result: Token[] = [];
  if (n < 0n) result.push({ kind: 'symbol', value: '-', span });
  result.push({
    kind: 'number',
    value: text + (unit === 'ratio' ? '%' : DESIGN_UNIT_TO_SHORT[unit]),
    span,
  });
  return { tokens: result, next };
};
