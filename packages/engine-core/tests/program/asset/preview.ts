import assert from 'node:assert/strict';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import { parsePreviewTokens } from '../../../src/project/program/asset/preview';
import { lexProgramSource, type ProgramToken } from '../../../src/project/program/syntax/lex';
import { expandStaticForTokens } from '@ashfox/internal-contracts/program';
import { MAX_STATIC_FOR_TOKENS } from '@ashfox/internal-contracts/program';
import { SourceFailureError } from '../../../src/project/source/failure';

const parse = (tokens: readonly ProgramToken[]) =>
  parsePreviewTokens(tokens, 1, 'main.ashfox').preview.properties;
const read = (text: string) => parse(lexProgramSource('preview { ' + text + ' }').tokens);
function rejected(tokens: readonly ProgramToken[]) {
  try {
    parse(tokens);
  } catch (error) {
    assert.ok(error instanceof SourceFailureError);
    return error.diagnostics;
  }
  assert.fail('Expected a preview diagnostic');
}

for (const field of ['clip', 'texture']) {
  for (const value of ['1s', '-1s', '-2px']) {
    const text = 'preview { ' + field + ' = ' + value + '; }';
    const [issue] = rejected(lexProgramSource(text).tokens);
    assert.equal(issue?.actual, value);
    const span = issue?.location?.span;
    assert.ok(span);
    assert.equal(text.slice(span.start.offset, span.end.offset), value);
    assert.equal(read(field + ' = "' + value + '";')[field], value);
  }
}
assert.deepEqual(read('size=(0016.0,32); elevation=-.5; zoom=.1;'), {
  size: [16, 32],
  elevation: -0.5,
  zoom: 0.1,
});
const zeros = '0'.repeat(18000);
assert.deepEqual(read('size=(16.' + zeros + ',32);').size, [16, 32]);
assert.throws(() => read('size=(16.' + zeros + '1,32);'), SourceFailureError);
assert.throws(() => read('azimuth=-360.' + zeros + '1;'), SourceFailureError);
assert.throws(() => read('time=-0.' + zeros + '1;'), SourceFailureError);
assert.throws(() => read('size=(16,32); size=-2s;'), /unique field/);
assert.throws(() => read('unknown=-2s;'), /preview field/);
assert.throws(() => read('widt=-2s;'), /preview field/);
const midpoint = '1.00000000000000011102230246251565404236316680908203125';
assert.equal(read('zoom=' + midpoint + zeros + ';').zoom, 1);
assert.equal(read('zoom=' + midpoint + zeros + '1;').zoom, 1 + Number.EPSILON);

for (const repeats of [2, 120]) {
  const text =
    'preview { for i in 0..' + repeats + ' { for j in 0..120 { fps = 1' + zeros + '; } } }';
  const expanded = expandStaticForTokens(lexProgramSource(text).tokens);
  assert.deepEqual(expanded.diagnostics, []);
  let reads = 0;
  const tokens = expanded.tokens.map((t) =>
    t.kind === 'number'
      ? {
          ...t,
          get value() {
            reads++;
            return t.value;
          },
        }
      : t,
  );
  const errors = rejected(tokens);
  assert.equal(errors[0]?.location?.span?.start.offset, text.indexOf('1' + zeros));
  assert.equal(errors.length, 1);
  assert.equal(reads, 1);
}

// 125 * 128 assignments of four tokens. One leading delimiter exceeds the limit.
for (const prefix of ['', ';']) {
  const text = prefix + 'for i in 0..125 { for j in 0..128 { fps = 16; } }';
  const result = expandStaticForTokens(lexProgramSource(text).tokens);
  if (prefix) assert.equal(result.diagnostics[0]?.code, 'program.static-for-token-budget');
  else {
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.tokens.length - 1, MAX_STATIC_FOR_TOKENS);
  }
}

for (const [field, value] of [
  ['constructor', 'foo'],
  ['__proto__', '"x"'],
  ['toString', 'front'],
  ['unknown', 'foo'],
] as const) {
  const assignment = `${field} = ${value};`;
  const source = `ashfox 1
model sample { preview { size = (32,32); ${assignment} } }`;
  const parsed = parseAssetSource(source);
  assert.equal(parsed.unit, null);
  assert.equal(parsed.diagnostics.length, 1);
  const [issue] = parsed.diagnostics;
  assert.ok(issue);
  assert.equal(issue.code, 'asset.invalid-declaration');
  assert.equal(issue.actual, field);
  assert.match(issue.message, /Expected preview field/);
  assert.equal(source.slice(issue.span.start.offset, issue.span.end.offset), assignment);
}
assert.deepEqual(
  read('camera = front; clip = customIdle; texture = "custom skin"; textures = true;'),
  {
    camera: 'front',
    clip: 'customIdle',
    texture: 'custom skin',
    textures: true,
  },
);
