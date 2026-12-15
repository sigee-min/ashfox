import assert from 'node:assert/strict';

import {
  ARITHMETIC_PRECEDENCE,
  PROGRAM_PARSE_NESTING_LIMIT,
  parseBinaryExpr,
  tryParseBinaryExpr,
} from '@ashfox/internal-contracts/program';
import { ParserCursor } from '../../src/project/program/asset/parserCursor';
import { parseExpr } from '../../src/project/program/syntax/blockExpr';
import {
  BlockAbort,
  currentTok,
  type ExpressionState,
} from '../../src/project/program/syntax/blockCursor';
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
    ...options,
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

// Exercise the same token stream at the two declaration boundaries.
for (const asset of [true, false]) {
  const domain = asset ? 'asset' : 'program';
  const cursor = (source: string): ExpressionState => {
    const { tokens } = lexProgramSource(source);
    return asset
      ? new ParserCursor(tokens, source, 'test')
      : {
          tokens,
          path: 'test',
          diagnostics: [],
          imports: new Set(),
          index: 0,
          depth: 0,
          statements: 0,
        };
  };
  const read = (source: string) => {
    const state = cursor(source);
    const expr = parseExpr(state);
    assert.ok(Object.isFrozen(expr));
    assert.equal(state.depth, 0);
    return { expr, diagnostics: state.diagnostics, next: currentTok(state).value };
  };

  const { expr, diagnostics } = read('f(g(.5ms), 12.5%, -(1 + 2) * 3)');
  assert.deepEqual(diagnostics, []);
  assert.ok(expr.kind === 'call' && Object.isFrozen(expr.args));
  const [inner, percent, product] = expr.args;
  assert.ok(inner?.kind === 'call' && percent?.kind === 'number');
  const ms = inner.args[0];
  assert.ok(ms?.kind === 'number');
  assert.equal(ms.unit, asset ? 'second' : 'millisecond');
  assert.equal(ms.numerator, 5n);
  assert.equal(ms.denominator, asset ? 10000n : 10n);
  assert.equal(percent.numerator, 125n);
  assert.equal(percent.denominator, asset ? 1000n : 10n);
  assert.ok(product?.kind === 'binary' && product.operator === '*');
  assert.ok(product.left.kind === 'unary' && product.left.operand.kind === 'binary');

  const pair = read('(1, 2)').expr;
  assert.equal(pair.kind, asset ? 'vector' : 'tuple');
  assert.equal(pair.span.start.offset, asset ? 1 : 0);
  assert.equal(pair.span.end.offset, 6);
  assert.equal(read('[1, 2]').expr.kind, asset ? 'vector' : 'list');
  assert.equal(read('a.x').expr.kind, asset ? 'member' : 'path');
  assert.equal(read('a.x.b').expr.kind, asset ? 'name' : 'path');
  assert.equal(read('a.b(c)').next, asset ? '(' : '');
  assert.equal(read('f().x.y').diagnostics[0]?.code, asset ? 'asset.invalid-member' : undefined);
  assert.equal(read('f(a=1)').diagnostics.length, asset ? 1 : 0);
  assert.equal(read('1..2 -> 3 linear(1)').expr.kind, asset ? 'number' : 'transition');

  const invalid = read('3degg').diagnostics[0]!;
  assert.equal(invalid.code, domain + '.invalid-number-unit');
  assert.deepEqual(invalid.suggestions, ['deg']);
  assert.equal(invalid.span.end.offset, 5);
  const missing = read('f(1;');
  assert.equal(missing.next, ';');
  assert.equal(missing.diagnostics[0]?.code, domain + '.expected-token');
  assert.equal(missing.diagnostics[0]?.span.start.offset, 3);

  const limit = PROGRAM_PARSE_NESTING_LIMIT;
  for (const [open, close] of [
    ['(', ')'],
    ['f(', ')'],
    ['[', ']'],
    ['-', ''],
  ] as const) {
    const nested = (n: number) => open.repeat(n) + '1' + close.repeat(n);
    assert.deepEqual(read(nested(limit - 1)).diagnostics, []);
    const state = cursor(nested(limit));
    assert.throws(() => parseExpr(state), BlockAbort);
    assert.equal(state.diagnostics[0]?.code, domain + '.nesting-limit');
  }
}
