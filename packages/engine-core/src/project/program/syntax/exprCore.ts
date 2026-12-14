import type { AshfoxExpr } from './blockAst';
import type { ProgramToken } from './lex';

/** Full binary operator precedence table shared across Ashfox expression parsers. */
export const BINARY_PRECEDENCE: Readonly<Partial<Record<string, number>>> = Object.freeze({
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

const relation = (op: string, l: number, r: number) => {
  switch (op) {
    case '==':
      return l === r;
    case '!=':
      return l !== r;
    case '<':
      return l < r;
    case '>':
      return l > r;
    case '<=':
      return l <= r;
    default:
      return l >= r;
  }
};
interface NumericScope {
  literal(expr: Extract<AshfoxExpr, { kind: 'number' }>): number | null;
  reference?(name: string): number;
  call?(name: string, args: readonly number[]): number;
  fail?(reason: string): never;
}
/** Fold constant arithmetic or resolve a scalar tree with the caller's units and bindings. */
export const evaluateNumeric = (
  expr: AshfoxExpr,
  scope: NumericScope,
  depth = 0,
): number | null => {
  if (depth > 24) return scope.fail?.('expression depth exceeds 24') ?? null;
  const visit = (node: AshfoxExpr) => evaluateNumeric(node, scope, depth + 1);
  switch (expr.kind) {
    case 'number':
      return scope.literal(expr);
    case 'path':
      return scope.reference?.(expr.value) ?? null;
    case 'unary': {
      const n = visit(expr.operand);
      return n === null || expr.operator === '+' ? n : -n;
    }
    case 'call':
      return numericCall(expr, scope, visit);
    case 'binary': {
      const l = visit(expr.left),
        r = visit(expr.right);
      return l === null || r === null ? null : numericBinary(expr.operator, l, r, scope);
    }
    default:
      return null;
  }
};
const numericBinary = (op: string, l: number, r: number, scope: NumericScope) => {
  if (op === '%' && !scope.fail) return null;
  if (!Object.hasOwn(ARITHMETIC_PRECEDENCE, op))
    return scope.fail ? Number(relation(op, l, r)) : null;
  if ((op === '/' || op === '%') && r === 0)
    return scope.fail?.(op === '/' ? 'Division by zero' : 'Modulo by zero') ?? null;
  return evaluateArithmetic(op, l, r);
};
const numericCall = (
  expr: Extract<AshfoxExpr, { kind: 'call' }>,
  scope: NumericScope,
  visit: (arg: AshfoxExpr) => number | null,
) => {
  if (!scope.call) return null;
  const args: number[] = [];
  for (const arg of expr.args) {
    const n = visit(arg);
    if (n === null) return null;
    args.push(n);
  }
  return scope.call(expr.callee, args);
};
