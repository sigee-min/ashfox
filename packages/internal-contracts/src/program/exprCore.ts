import type { ProgramToken } from './lex';

/** Full binary operator precedence table shared across Ashfox expression parsers. */
const BINARY_PRECEDENCE: Readonly<Partial<Record<string, number>>> = Object.freeze({
  '==': 1,
  '!=': 1,
  '<': 2,
  '<=': 2,
  '>': 2,
  '>=': 2,
  '+': 3,
  '-': 3,
  '*': 4,
  '/': 4,
  '%': 4,
});

/** Arithmetic-only binary operator precedence table for compile-time numeric expressions. */
export const ARITHMETIC_PRECEDENCE: Readonly<Partial<Record<string, number>>> = Object.freeze({
  '+': 3,
  '-': 3,
  '*': 4,
  '/': 4,
  '%': 4,
});

/** Token-stream adapter for shared unary and precedence-climbing binary expression parsing. */
interface PrecedenceExprSpec<T> {
  readonly current: () => ProgramToken | undefined;
  readonly take: () => ProgramToken;
  readonly primary: (depth: number) => T | null;
  readonly unary: (operator: ProgramToken, operand: T) => T;
  readonly binary: (operator: ProgramToken, left: T, right: T) => T | null;
  readonly precedence?: Readonly<Partial<Record<string, number>>>;
  /** Required nesting guard: every recursive descent goes through it, so no caller can omit it. */
  readonly withDepth: <R>(operator: ProgramToken, parse: () => R) => R;
}

const wrapDepth = <T, R>(spec: PrecedenceExprSpec<T>, operator: ProgramToken, parse: () => R): R =>
  spec.withDepth(operator, parse);

const parseUnaryExpr = <T>(spec: PrecedenceExprSpec<T>, depth: number): T | null => {
  const token = spec.current();
  if (token?.kind === 'symbol' && (token.value === '+' || token.value === '-')) {
    const operator = spec.take();
    const operand = wrapDepth(spec, operator, () => parseUnaryExpr(spec, depth + 1));
    return operand === null ? null : spec.unary(operator, operand);
  }
  return spec.primary(depth);
};

/** Parse a unary/binary expression with precedence climbing, returning `null` if aborted. */
export const tryParseBinaryExpr = <T>(
  spec: PrecedenceExprSpec<T>,
  minPrecedence = 0,
  depth = 0,
): T | null => {
  let left = parseUnaryExpr(spec, depth);
  if (left === null) return null;
  const table = spec.precedence ?? BINARY_PRECEDENCE;
  while (true) {
    const token = spec.current();
    const precedence = token?.kind === 'symbol' ? table[token.value] : undefined;
    if (precedence === undefined || precedence < minPrecedence) break;
    const operator = spec.take();
    const right = wrapDepth(spec, operator, () =>
      tryParseBinaryExpr(spec, precedence + 1, depth + 1),
    );
    if (right === null) return null;
    const combined = spec.binary(operator, left, right);
    if (combined === null) return null;
    left = combined;
  }
  return left;
};

/** Parse a non-nullable unary/binary expression with precedence climbing. */
export const parseBinaryExpr = <T>(
  spec: PrecedenceExprSpec<T> & {
    readonly primary: (depth: number) => T;
    readonly binary: (operator: ProgramToken, left: T, right: T) => T;
  },
  minPrecedence = 0,
  depth = 0,
): T => {
  const result = tryParseBinaryExpr(spec, minPrecedence, depth);
  if (result === null) {
    throw new Error('Unexpected null result from non-nullable expression parser.');
  }
  return result;
};

export const evaluateArithmetic = (op: string, l: number, r: number, isInt = false): number => {
  if (op === '+') return l + r;
  if (op === '-') return l - r;
  if (op === '*') return l * r;
  if (op === '/') return isInt ? Math.trunc(l / r) : l / r;
  return l % r;
};
