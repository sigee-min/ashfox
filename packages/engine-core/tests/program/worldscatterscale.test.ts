import assert from 'node:assert/strict';
import { parseWorldSource, WorldInputError } from '../../src/project/world';

const file = 'scatter_scale.ashfox';
const world = (scale?: string): string => `ashfox 1
world scatter_scale {
  terrain { size = 128u; chunk_size = 64u; }
  scatter trees { asset = oak_tree; ${scale === undefined ? '' : `scale = ${scale};`} }
}`;

const validCases = [
  [undefined, [0.85, 1.15]],
  ['1.5', [1.5, 1.5]],
  ['(0.5, 1.5)', [0.5, 1.5]],
  ['(1, 1)', [1, 1]],
] as const;
for (const [scale, range] of validCases) {
  const { scatters } = parseWorldSource(world(scale), file);
  assert.deepEqual(scatters[0]?.scaleRange, range);
}

const overflow = '9'.repeat(310);
const invalidCases = [
  ['0', '0', 'positive scale'],
  ['(0, 1)', '0', 'positive scale minimum'],
  ['(1, 0)', '0', 'positive scale maximum'],
  ['(-1, 1)', '-1', 'positive scale minimum'],
  ['(1, -1)', '-1', 'positive scale maximum'],
  ['(NaN, 1)', 'NaN', 'finite numeric literal'],
  [`(1, ${overflow})`, overflow, 'positive scale maximum'],
  ['(1.5, 0.5)', '(1.5, 0.5)', 'scale minimum <= maximum'],
  ['(1, 2, 3)', '(1, 2, 3)', 'scale (min, max) tuple'],
] as const;
for (const [scale, locatedText, expected] of invalidCases) {
  const source = world(scale);
  assert.throws(
    () => parseWorldSource(source, file),
    (error) => {
      assert.ok(error instanceof WorldInputError, scale);
      assert.equal(error.detail.expected, expected);
      const [diagnostic] = error.diagnostics;
      assert.ok(diagnostic);
      assert.equal(diagnostic.code, 'world.syntax');
      assert.equal(diagnostic.file, file);
      const span = diagnostic.location?.span;
      assert.ok(span);
      assert.equal(source.slice(span.start.offset, span.end.offset), locatedText);
      return true;
    },
  );
}
