import { HOOK_PASS_KINDS } from '@ashfox/internal-contracts/program';
import assert from 'node:assert/strict';
import {
  ASHFOX_LANGUAGE_KEYWORDS,
  ASHFOX_TOP_KINDS,
  ASHFOX_UNIT_SUFFIXES,
  createLineTable,
  evalDesignExpr,
  parseDesignExpr,
  positionInLineTable,
  spanInLineTable,
} from '@ashfox/internal-contracts';
import { ALLOWED_NUMBER_UNITS, lexProgramSource } from '../../src/project/program/syntax/lex';
import { ASHFOX_TOP_KINDS as AST_TOP_KINDS } from '../../src/project/program/syntax/blockAst';
import { PROJECT_SOURCE_MAX_CODE_UNITS } from '../../src/project/limits';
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
  'look',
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
for (const [start, end] of [
  [0, 0],
  [8, 9],
  [9, 9],
  [14, 9],
  [-3, 4],
  [2.2, 22.8],
  [Number.NaN, 22],
  [22, Number.NaN],
  [Number.NaN, Number.NaN],
  [multiLine.length, multiLine.length],
] as const) {
  assert.deepEqual(sourceSpan(multiLine, start, end), spanInLineTable(table, start, end));
}
const threeLines = 'a\nb\nc';
const threeLinesTable = createLineTable(threeLines);
for (const [start, end] of [
  [Number.NaN, 5],
  [5, Number.NaN],
  [Number.NaN, Number.NaN],
] as const) {
  assert.deepEqual(
    sourceSpan(threeLines, start, end),
    spanInLineTable(threeLinesTable, start, end),
  );
}
const nanStartSpan = sourceSpan(threeLines, Number.NaN, 5);
assert.equal(nanStartSpan.start.line, 1);
assert.ok(Number.isNaN(nanStartSpan.start.offset));
assert.ok(Number.isNaN(nanStartSpan.start.column));
assert.deepEqual(nanStartSpan.end, { offset: 5, line: 3, column: 2 });

// 2b. Over-limit newline-heavy sources reject before building a LineTable, with exact spans.
// Observe LineTable freezing directly so both package-export calls (lexProgramSource) and
// module-local createLineTable calls inside sourceSpanFromLineTable are counted.
const isLineTableRecord = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as { readonly length?: unknown; readonly starts?: unknown };
  return typeof record.length === 'number' && Array.isArray(record.starts);
};

const countLineTableBuilds = <T>(run: () => T): { readonly value: T; readonly builds: number } => {
  let builds = 0;
  const originalFreeze = Object.freeze;
  Object.freeze = ((value: unknown) => {
    if (isLineTableRecord(value)) builds += 1;
    return originalFreeze(value);
  }) as typeof Object.freeze;
  try {
    return { value: run(), builds };
  } finally {
    Object.freeze = originalFreeze;
  }
};

const exactLimitNewlines = '\n'.repeat(PROJECT_SOURCE_MAX_CODE_UNITS);
const exactLimitRun = countLineTableBuilds(() => lexProgramSource(exactLimitNewlines));
const exactLimitLex = exactLimitRun.value;
assert.equal(exactLimitRun.builds, 1);
assert.equal(exactLimitLex.diagnostics.length, 0);
assert.equal(exactLimitLex.tokens.length, 1);
assert.deepEqual(exactLimitLex.tokens[0], {
  kind: 'eof',
  value: '',
  span: {
    start: {
      offset: PROJECT_SOURCE_MAX_CODE_UNITS,
      line: PROJECT_SOURCE_MAX_CODE_UNITS + 1,
      column: 1,
    },
    end: {
      offset: PROJECT_SOURCE_MAX_CODE_UNITS,
      line: PROJECT_SOURCE_MAX_CODE_UNITS + 1,
      column: 1,
    },
  },
});

const millionNewlines = '\n'.repeat(1_000_000);
const oversizedNewlineRun = countLineTableBuilds(() => lexProgramSource(millionNewlines));
const oversizedNewlineLex = oversizedNewlineRun.value;
assert.equal(oversizedNewlineRun.builds, 0);
assert.equal(oversizedNewlineLex.diagnostics.length, 1);
assert.equal(oversizedNewlineLex.diagnostics[0]?.code, 'source.too_long');
assert.deepEqual(oversizedNewlineLex.diagnostics[0]?.span, {
  start: {
    offset: PROJECT_SOURCE_MAX_CODE_UNITS,
    line: PROJECT_SOURCE_MAX_CODE_UNITS + 1,
    column: 1,
  },
  end: {
    offset: PROJECT_SOURCE_MAX_CODE_UNITS + 1,
    line: PROJECT_SOURCE_MAX_CODE_UNITS + 2,
    column: 1,
  },
});
assert.equal(oversizedNewlineLex.tokens.length, 1);
assert.deepEqual(oversizedNewlineLex.tokens[0], {
  kind: 'eof',
  value: '',
  span: {
    start: { offset: 1_000_000, line: 1_000_001, column: 1 },
    end: { offset: 1_000_000, line: 1_000_001, column: 1 },
  },
});

const mixedOversized = 'ab\n'.repeat(100_000);
const mixedOversizedRun = countLineTableBuilds(() => lexProgramSource(mixedOversized));
const mixedOversizedLex = mixedOversizedRun.value;
assert.equal(mixedOversizedRun.builds, 0);
assert.equal(mixedOversizedLex.diagnostics.length, 1);
assert.equal(mixedOversizedLex.diagnostics[0]?.code, 'source.too_long');
assert.deepEqual(mixedOversizedLex.diagnostics[0]?.span, {
  start: { offset: PROJECT_SOURCE_MAX_CODE_UNITS, line: 6667, column: 3 },
  end: { offset: PROJECT_SOURCE_MAX_CODE_UNITS + 1, line: 6668, column: 1 },
});
assert.equal(mixedOversizedLex.tokens.length, 1);
assert.deepEqual(mixedOversizedLex.tokens[0], {
  kind: 'eof',
  value: '',
  span: {
    start: { offset: 300_000, line: 100_001, column: 1 },
    end: { offset: 300_000, line: 100_001, column: 1 },
  },
});

// 2c. Ordinary accepted-input diagnostic spans and EOF positions remain unchanged.
const diagnosticSource = 'ashfox 1\nmodel bad {\n  a = @;\n  b = #12345;\n}\n';
const diagnosticTable = createLineTable(diagnosticSource);
const diagnosticRun = countLineTableBuilds(() => lexProgramSource(diagnosticSource));
const diagnosticLex = diagnosticRun.value;
assert.equal(diagnosticRun.builds, 1);
assert.equal(diagnosticLex.diagnostics.length, 2);
const atOffset = diagnosticSource.indexOf('@');
const colorOffset = diagnosticSource.indexOf('#12345');
assert.deepEqual(
  diagnosticLex.diagnostics[0]?.span,
  spanInLineTable(diagnosticTable, atOffset, atOffset + 1),
);
assert.deepEqual(
  diagnosticLex.diagnostics[1]?.span,
  spanInLineTable(diagnosticTable, colorOffset, colorOffset + '#12345'.length),
);
const diagnosticEof = diagnosticLex.tokens[diagnosticLex.tokens.length - 1];
assert.equal(diagnosticEof?.kind, 'eof');
assert.deepEqual(
  diagnosticEof?.span,
  spanInLineTable(diagnosticTable, diagnosticSource.length, diagnosticSource.length),
);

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
  const ast = parseDesignExpr(lexProgramSource(exprText).tokens);
  assert.ok(ast, `Failed to parse: ${exprText}`);
  const val = evalDesignExpr(ast, 'D', emptyDesigns, new Map(), new Set());
  assert.deepEqual(val, { kind: 'bool', value: true }, `Expected true for ${exprText}`);
}

console.log('keyword SSOT, LineTable, and exact BigInt design parity ok');
