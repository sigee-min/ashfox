import assert from 'node:assert/strict';

import { evaluateAssetExpression } from '../../../src/compiler/program/asset/value/evaluate';

const span = {
  start: { offset: 7, line: 1, column: 8 },
  end: { offset: 9, line: 1, column: 10 },
};
const leaf = { kind: 'string', type: 'string', value: '', span } as const;

for (const value of ['', 'iron']) {
  assert.deepEqual(evaluateAssetExpression({ ...leaf, value }, new Map()), {
    ok: true,
    value: { kind: 'string', type: 'string', value },
  });
}

for (const override of [{ value: 42 }, { type: 'bool' }, { value: null }]) {
  const malformed = { ...leaf };
  Object.assign(malformed, override);
  const result = evaluateAssetExpression(malformed, new Map());
  assert.ok(!result.ok);
  assert.deepEqual(
    result.diagnostics.map((item) => [item.code, item.span]),
    [['asset.value.invalid-type', span]],
  );
}
