import assert from 'node:assert/strict';
import { inspectNativeSource } from '../../src';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';

// Deeply nested parentheses must end in a nesting diagnostic, never a stack overflow, for
// every source kind. The static-for constant folder runs before the block parser, so it
// carries the same depth budget.
const DEPTH = 5000;
const deep = `${'('.repeat(DEPTH)}1${')'.repeat(DEPTH)}`;
const unary = `${'-'.repeat(DEPTH)}1`;
const KINDS = ['model', 'module', 'sprite', 'sound', 'structure', 'vfx', 'world'] as const;

for (const kind of KINDS) {
  for (const expr of [deep, unary]) {
    const source = `ashfox 1\n${kind} deep {\n  value = ${expr};\n}\n`;
    let thrown: unknown = null;
    try {
      inspectNativeSource(source, `${kind}.ashfox`);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, `${kind}: deeply nested source must be rejected`);
    assert.ok(!(thrown instanceof RangeError), `${kind}: stack overflow escaped as RangeError`);
  }
}

const parsed = parseAshfoxProgram(`ashfox 1\nmodel deep {\n  value = ${deep};\n}\n`, 'deep.ashfox');
assert.equal(parsed.file, null);
assert.deepEqual(
  parsed.diagnostics.map((entry) => entry.code),
  ['program.nesting-limit'],
);
