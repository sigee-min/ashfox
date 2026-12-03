import assert from 'node:assert/strict';
import type { AshfoxNumberExpr } from '../../src/project/program/syntax/blockAst';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { decodeUnitNumber } from '../../src/project/program/syntax/blockLowering';

const findNumber = (node: unknown): AshfoxNumberExpr | null => {
  if (node === null || typeof node !== 'object') return null;
  if ((node as { kind?: unknown }).kind === 'number') return node as AshfoxNumberExpr;
  for (const value of Object.values(node)) {
    const found = findNumber(value);
    if (found !== null) return found;
  }
  return null;
};

const parseLiteral = (literal: string): AshfoxNumberExpr => {
  const parsed = parseAshfoxProgram(`ashfox 1\nstructure s { note = ${literal}; }`);
  assert.deepEqual(parsed.diagnostics, []);
  const expr = findNumber(parsed.file?.top);
  assert.ok(expr, `expected a number literal for ${literal}`);
  return expr;
};

const decode = (literal: string): number => {
  const decoded = decodeUnitNumber(parseLiteral(literal), 'any');
  assert.ok(decoded.ok, `expected ${literal} to decode`);
  return decoded.value;
};

assert.equal(decode('250ms'), 0.25);
assert.equal(decode('1.5ms'), 0.0015);
assert.equal(decode('2.0ms'), 0.002);
assert.equal(decode('.5ms'), 0.0005);
assert.equal(decode('1.5s'), 1.5);
assert.equal(decode('12.5%'), 0.125);
console.log('ashfox millisecond unit tests ok');
