import assert from 'node:assert/strict';

import {
  ARITHMETIC_PRECEDENCE,
  BINARY_PRECEDENCE,
  parseBinaryExpr,
  tryParseBinaryExpr,
} from '../../src/project/program/syntax/exprCore';
import { lexProgramSource } from '../../src/project/program/syntax/lex';

type TestAst =
  | { readonly kind: 'num'; readonly value: string; readonly depth: number }
  | { readonly kind: 'unary'; readonly op: string; readonly inner: TestAst }
  | {
      readonly kind: 'binary';
      readonly op: string;
      readonly left: TestAst;
      readonly right: TestAst;
    };

const parseWith = (
  source: string,
  options: {
    readonly precedence?: Readonly<Partial<Record<string, number>>>;
    readonly failOnPrimary?: string;
    readonly failOnOp?: string;
  } = {},
) => {
  const tokens = lexProgramSource(source).tokens;
  let index = 0;
  let depthLog = 0;
  let maxDepthBalance = 0;
  const spec = {
    current: () => tokens[index],
    take: () => tokens[index++]!,
    precedence: options.precedence ?? BINARY_PRECEDENCE,
    withDepth: <R>(_op: unknown, fn: () => R): R => {
      depthLog += 1;
      maxDepthBalance = Math.max(maxDepthBalance, depthLog);
      try {
        return fn();
      } finally {
        depthLog -= 1;
      }
    },
    primary: (depth: number): TestAst | null => {
      const tok = tokens[index];
      if (!tok || tok.kind === 'eof' || tok.value === options.failOnPrimary) return null;
      index += 1;
      return { kind: 'num', value: tok.value, depth };
    },
    unary: (op: { readonly value: string }, inner: TestAst): TestAst => ({
      kind: 'unary',
      op: op.value,
      inner,
    }),
    binary: (op: { readonly value: string }, left: TestAst, right: TestAst): TestAst | null =>
      op.value === options.failOnOp ? null : { kind: 'binary', op: op.value, left, right },
  };
  return {
    runTry: () => tryParseBinaryExpr(spec),
    runRequired: () =>
      parseBinaryExpr({
        ...spec,
        primary: (depth) => {
          const res = spec.primary(depth);
          if (!res) throw new Error('missing primary');
          return res;
        },
        binary: (op, left, right) => {
          const res = spec.binary(op, left, right);
          if (!res) throw new Error('missing binary');
          return res;
        },
      }),
    remaining: () => tokens[index]?.value,
    balanced: () => depthLog === 0 && maxDepthBalance > 0,
  };
};

// 1. Precedence, associativity, unary chaining, and depth balance
{
  const parsed = parseWith('-+1 + 2 * 3 - 4 == 1');
  const ast = parsed.runRequired();
  assert.equal(parsed.remaining(), '');
  assert.equal(parsed.balanced(), true);
  assert.deepEqual(ast, {
    kind: 'binary',
    op: '==',
    left: {
      kind: 'binary',
      op: '-',
      left: {
        kind: 'binary',
        op: '+',
        left: {
          kind: 'unary',
          op: '-',
          inner: {
            kind: 'unary',
            op: '+',
            inner: { kind: 'num', value: '1', depth: 2 },
          },
        },
        right: {
          kind: 'binary',
          op: '*',
          left: { kind: 'num', value: '2', depth: 1 },
          right: { kind: 'num', value: '3', depth: 2 },
        },
      },
      right: { kind: 'num', value: '4', depth: 1 },
    },
    right: { kind: 'num', value: '1', depth: 1 },
  });
}

// 2. ARITHMETIC_PRECEDENCE stops before comparison operators
{
  const parsed = parseWith('1 + 2 == 3', { precedence: ARITHMETIC_PRECEDENCE });
  const ast = parsed.runTry();
  assert.equal(parsed.remaining(), '==');
  assert.deepEqual(ast, {
    kind: 'binary',
    op: '+',
    left: { kind: 'num', value: '1', depth: 0 },
    right: { kind: 'num', value: '2', depth: 1 },
  });
}

// 3. tryParseBinaryExpr propagates null from primary or binary combinators
{
  assert.equal(parseWith('1 + bad', { failOnPrimary: 'bad' }).runTry(), null);
  assert.equal(parseWith('1 / 0', { failOnOp: '/' }).runTry(), null);
}
