import type { AshfoxExpr } from './blockAst';
import { ARITHMETIC_PRECEDENCE, evaluateArithmetic } from '@ashfox/internal-contracts/program';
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
