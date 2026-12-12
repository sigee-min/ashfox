import type { ProgramExpr } from '../../../../project/program/syntax/contract';
import { diagnostic } from './diagnostic';
import type { AssetExpressionType, AssetTypedExpression, AssetValueDiagnostic } from './contract';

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

const MAX_EXPRESSION_NODES = 16384;

type Expected = AssetExpressionType | undefined;
export type Expectations = Expected | readonly Expected[];

export interface Branch<E extends Expression> {
  readonly children: readonly E[];
  readonly expectations: Expectations;
}

interface Frame<E extends Expression> {
  readonly expression: E;
  readonly expected: Expected;
  readonly branch: Branch<E>;
  next: number;
}

export const expectedAt = (expectations: Expectations, index: number): Expected =>
  typeof expectations === 'object' ? expectations[index] : expectations;

interface Visitor<E extends Expression> {
  readonly diagnostics: AssetValueDiagnostic[];
  readonly enter: (expression: E, expected: Expected) => Branch<E> | 'done' | 'stop';
  readonly exit: (expression: E, expected: Expected, branch: Branch<E>) => void;
}

/** Charge every edge, including cache hits, before expanding another child. */
export const walkExpression = <E extends Expression>(
  root: E,
  rootExpected: Expected,
  visitor: Visitor<E>,
): void => {
  const pending: Frame<E>[] = [];
  let expression = root;
  let expected = rootExpected;
  let visited = 0;
  while (true) {
    if (++visited > MAX_EXPRESSION_NODES) {
      visitor.diagnostics.push(
        diagnostic(
          'asset.value.expression-limit',
          'Expression exceeds the compiler node budget.',
          expression.span,
        ),
      );
      return;
    }
    const branch = visitor.enter(expression, expected);
    if (branch === 'stop') return;
    if (branch !== 'done') pending.push({ expression, expected, branch, next: 0 });

    while (pending.length > 0) {
      const parent = pending[pending.length - 1]!;
      if (parent.next < parent.branch.children.length) {
        expression = parent.branch.children[parent.next]!;
        expected = expectedAt(parent.branch.expectations, parent.next++);
        break;
      }
      pending.pop();
      visitor.exit(parent.expression, parent.expected, parent.branch);
    }
    if (pending.length === 0) return;
  }
};
