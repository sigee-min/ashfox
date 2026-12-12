import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import type { AssetTypedExpression } from './contract';

type Expression = ProgramExpr | AssetTypedExpression;

/** Child positions align compiler expectations with evaluated operands. */
export function childrenOf(expression: ProgramExpr): readonly ProgramExpr[];
export function childrenOf(expression: AssetTypedExpression): readonly AssetTypedExpression[];
export function childrenOf(expression: Expression): readonly Expression[] {
  switch (expression.kind) {
    case 'unary':
      return [expression.operand];
    case 'binary':
      return [expression.left, expression.right];
    case 'member':
      return [expression.object];
    case 'vector':
      return Array.isArray(expression.values) ? expression.values : [];
    case 'call':
      return Array.isArray(expression.args) ? expression.args : [];
    case 'number':
    case 'boolean':
    case 'color':
    case 'string':
    case 'name':
      return [];
  }
}
