import { ashfoxNumberRatio } from '@ashfox/internal-contracts';
import { evaluateNumeric } from '../program/syntax/exprCore';
import {
  StructureInputError,
  type ExprVec2,
  type ExprVec3,
  type StructureSourceUnit,
  type StructureScalarExpr,
} from './contract';

const failExpr = (file: string, pointer: string, message: string): never => {
  throw new StructureInputError({
    code: 'structure.bad-expr',
    file,
    pointer,
    expected: 'finite scalar expression',
    actual: message,
  });
};

const evalCall = (fn: string, vals: readonly number[], file: string, ptr: string): number => {
  if (fn === 'floor' && vals.length === 1) return Math.floor(vals[0]!);
  if (fn === 'ceil' && vals.length === 1) return Math.ceil(vals[0]!);
  if (fn === 'round' && vals.length === 1) return Math.round(vals[0]!);
  if (fn === 'abs' && vals.length === 1) return Math.abs(vals[0]!);
  if (fn === 'min' && vals.length >= 1) return Math.min(...vals);
  if (fn === 'max' && vals.length >= 1) return Math.max(...vals);
  if (fn === 'clamp' && vals.length === 3) return Math.min(vals[2]!, Math.max(vals[1]!, vals[0]!));
  return failExpr(file, ptr, `Invalid arguments for ${fn}()`);
};

export const evaluateScalarExpr = (
  expr: StructureScalarExpr,
  params: StructureSourceUnit['params'],
  file: string,
  ptr = 'expr',
): number => {
  const fail = (reason: string) => failExpr(file, ptr, reason);
  const reference = (name: string) => {
    const value = params[name];
    if (typeof value === 'boolean') return Number(value);
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return fail('Undefined or non-numeric param "' + name + '"');
  };
  const value =
    typeof expr === 'number'
      ? expr
      : typeof expr === 'string'
        ? reference(expr)
        : evaluateNumeric(expr, {
            literal: (n) =>
              n.unit === 'plain' || n.unit === 'block'
                ? ashfoxNumberRatio(n)
                : fail('Expected plain or block unit'),
            reference,
            call: (fn, args) => evalCall(fn, args, file, ptr),
            fail,
          });
  return value !== null && Number.isFinite(value) ? value : fail('Invalid scalar expression');
};
// Diagnostics alone need text. Evaluation always consumes the original nodes.
export const describeScalar = (expr: StructureScalarExpr): string => {
  if (typeof expr !== 'object') return String(expr);
  switch (expr.kind) {
    case 'number':
      return expr.text;
    case 'path':
      return expr.value;
    case 'unary':
      return expr.operator + describeScalar(expr.operand);
    case 'call':
      return expr.callee + '(' + expr.args.map(describeScalar).join(', ') + ')';
    case 'binary':
      return (
        '(' +
        describeScalar(expr.left) +
        ' ' +
        expr.operator +
        ' ' +
        describeScalar(expr.right) +
        ')'
      );
    default:
      return expr.kind;
  }
};
export const evaluateScalarInt = (
  expr: StructureScalarExpr,
  params: StructureSourceUnit['params'],
  file: string,
  ptr = 'expr',
): number => {
  const val = evaluateScalarExpr(expr, params, file, ptr);
  if (!Number.isInteger(val))
    failExpr(file, ptr, `Expected integer from "${describeScalar(expr)}", got ${val}`);
  return val;
};

export const evaluateExprVec2 = (
  vec: ExprVec2,
  params: StructureSourceUnit['params'],
  file: string,
  ptr = 'vec2',
): readonly [number, number] => [
  evaluateScalarInt(vec[0], params, file, ptr),
  evaluateScalarInt(vec[1], params, file, ptr),
];

export const evaluateExprVec3 = (
  vec: ExprVec3,
  params: StructureSourceUnit['params'],
  file: string,
  ptr = 'vec3',
): readonly [number, number, number] => [
  evaluateScalarInt(vec[0], params, file, ptr),
  evaluateScalarInt(vec[1], params, file, ptr),
  evaluateScalarInt(vec[2], params, file, ptr),
];
