import assert from 'node:assert/strict';
import {
  lowerOutputsStmt,
  validateAssetDeclarations,
} from '../../src/project/directory/declarations';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import type { SourceSpan } from '../../src/project/source/contract';
import { SourceFailureError } from '../../src/project/source/failure';

const file = 'marker.ashfox';
const modelWithOutputs = (entries: string): string => `ashfox 1
model marker {
  outputs {
    ${entries}
  }
}`;

const astOutputs = (source: string) => {
  const parsed = parseAshfoxProgram(source, file);
  assert.deepEqual(parsed.diagnostics, []);
  const statement = parsed.file?.top.block.statements[0];
  assert.ok(statement);
  const outputs = lowerOutputsStmt(statement, file);
  assert.ok(outputs);
  return outputs;
};

const assertRepeatedKeySpan = (span: SourceSpan, source: string, key: string): void => {
  const offset = source.lastIndexOf(key);
  const column = offset - source.lastIndexOf('\n', offset);
  assert.deepEqual(span.start, { offset, line: 5, column });
  assert.deepEqual(span.end, { offset: offset + key.length, line: 5, column: column + key.length });
};

for (const [format, key] of [
  ['glb', 'path'],
  ['java_block', 'namespace'],
  ['glb', 'constructor'],
] as const) {
  const source = modelWithOutputs(`${format} ${key} = "first"
      ${key} = "second";`);
  const message = `Duplicate output attribute "${key}"`;
  const parsed = parseAssetSource(source, file);
  assert.equal(parsed.unit, null);
  assert.equal(parsed.diagnostics.length, 1);
  const [diagnostic] = parsed.diagnostics;
  assert.ok(diagnostic);
  assert.equal(diagnostic.code, 'asset.invalid-declaration');
  assert.equal(diagnostic.path, file);
  assert.equal(diagnostic.message, message);
  assertRepeatedKeySpan(diagnostic.span, source, key);

  assert.throws(
    () => astOutputs(source),
    (error: unknown) => {
      assert.ok(error instanceof SourceFailureError);
      assert.equal(error.diagnostics.length, 1);
      const [diagnostic] = error.diagnostics;
      assert.ok(diagnostic?.location?.span);
      assert.equal(diagnostic.code, 'declaration.contract');
      assert.equal(diagnostic.file, file);
      assert.equal(diagnostic.message, message);
      assertRepeatedKeySpan(diagnostic.location.span, source, key);
      return true;
    },
  );
}

const valid = modelWithOutputs(`glb path = "marker.glb";
    java_block namespace = "demo" path = "props/marker";`);
const parsed = parseAssetSource(valid, file);
assert.deepEqual(parsed.diagnostics, []);
assert.equal(parsed.unit?.kind, 'asset');
const expectedOutputs = [
  { format: 'glb', modelPath: 'marker.glb' },
  { format: 'java_block', namespace: 'demo', modelPath: 'props/marker' },
];
for (const outputs of [parsed.unit.outputs, astOutputs(valid)]) {
  assert.deepEqual(validateAssetDeclarations('model', outputs, [], file).outputs, expectedOutputs);
}
