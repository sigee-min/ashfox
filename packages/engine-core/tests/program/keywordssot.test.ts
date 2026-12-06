import assert from 'node:assert/strict';
import {
  ASHFOX_LANGUAGE_KEYWORDS,
  ASHFOX_TOP_KINDS,
  ASHFOX_UNIT_SUFFIXES,
  createLineTable,
  evalDesignExpr,
  parseDesignExpr,
  positionInLineTable,
} from '@ashfox/internal-contracts';
import { ALLOWED_NUMBER_UNITS, lexProgramSource } from '../../src/project/program/syntax/lex';
import { ASHFOX_TOP_KINDS as AST_TOP_KINDS } from '../../src/project/program/syntax/blockAst';
import { HOOK_PASS_KINDS } from '../../src/project/program/syntax/blockLowering';
import { sourceSpan } from '../../src/project/source/lexer';
import { ASHFOX_UNITS } from '../../src/project/source/suggest';

// 1. Keyword & unit SSOT parity between @ashfox/internal-contracts and engine-core.
assert.equal(Object.isFrozen(ASHFOX_LANGUAGE_KEYWORDS), true);
assert.equal(Object.isFrozen(ASHFOX_UNIT_SUFFIXES), true);
assert.equal(new Set(ASHFOX_LANGUAGE_KEYWORDS).size, ASHFOX_LANGUAGE_KEYWORDS.length);
assert.equal(new Set(ASHFOX_UNIT_SUFFIXES).size, ASHFOX_UNIT_SUFFIXES.length);
assert.deepEqual(AST_TOP_KINDS, ASHFOX_TOP_KINDS);
assert.deepEqual(ASHFOX_UNITS, ASHFOX_UNIT_SUFFIXES);
assert.deepEqual(ALLOWED_NUMBER_UNITS, new Set(['', ...ASHFOX_UNIT_SUFFIXES]));

const kwSet = new Set(ASHFOX_LANGUAGE_KEYWORDS);
for (const expected of [
  ...ASHFOX_TOP_KINDS,
  ...HOOK_PASS_KINDS,
  'world',
  'terrain',
  'settlement',
  'biome',
  'hydrology',
  'atmosphere',
  'scatter',
  'road',
  'route',
  'bridge',
  'cave',
  'landmark',
  'hooks',
  'cue',
  'volume',
  'socket',
  'skeleton',
  'ik',
]) {
  assert.ok(kwSet.has(expected), `Missing SSOT keyword: ${expected}`);
}

// 2. O(log N) LineTable parity with sourceSpan and multi-line lexing.
const multiLine = 'ashfox 1\nmodel test {\n  a = 1u;\n}\n';
const table = createLineTable(multiLine);
assert.deepEqual(positionInLineTable(table, 0), { offset: 0, line: 1, column: 1 });
assert.deepEqual(positionInLineTable(table, 9), { offset: 9, line: 2, column: 1 });
assert.deepEqual(positionInLineTable(table, 22), { offset: 22, line: 3, column: 1 });
assert.deepEqual(sourceSpan(multiLine, 9, 14), {
  start: { offset: 9, line: 2, column: 1 },
  end: { offset: 14, line: 2, column: 6 },
});
assert.deepEqual(sourceSpan(multiLine, multiLine.length, multiLine.length + 2), {
  start: { offset: multiLine.length, line: 5, column: 1 },
  end: { offset: multiLine.length + 2, line: 5, column: 3 },
});

// 3. Unified lexProgramSource handles pipes (hooks schemas) and khz units.
const schemaLex = lexProgramSource(
  'ashfox 1\nmodule m { export schema S : anchor | meta { f = 5.5khz; } }',
);
assert.equal(schemaLex.diagnostics.length, 0);
assert.ok(schemaLex.tokens.some((t) => t.kind === 'symbol' && t.value === '|'));
assert.ok(schemaLex.tokens.some((t) => t.kind === 'number' && t.value === '5.5khz'));

// 4. Exact BigInt rational design expression evaluation (zero float64 drift).
const exactChecks = [
  '0.1 + 0.2 == 0.3',
  '5khz == 5000hz',
  '20% + 30% == 50%',
  '0.2 * 100% == 20%',
  '1s + 500ms == 1.5s',
  '12st - 200cents == 10st',
];
const emptyDesigns = new Map();
for (const exprText of exactChecks) {
  const ast = parseDesignExpr(exprText);
  assert.ok(ast, `Failed to parse: ${exprText}`);
  const val = evalDesignExpr(ast, 'D', emptyDesigns, new Map(), new Set());
  assert.deepEqual(val, { kind: 'bool', value: true }, `Expected true for ${exprText}`);
}

console.log('keyword SSOT, LineTable, and exact BigInt design parity ok');
