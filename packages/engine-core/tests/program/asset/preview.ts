import assert from 'node:assert/strict';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import { Parser } from '../../../src/project/program/asset/parser';
import { lexProgramSource } from '../../../src/project/program/syntax/lex';
import { expandStaticForTokens, MAX_STATIC_FOR_TOKENS } from '@ashfox/internal-contracts/program';

const model = (body: string) => 'ashfox 1 model sample { preview { ' + body + ' } }';
const read = (body: string) => {
  const parsed = parseAssetSource(model(body));
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.unit?.kind, 'asset');
  return parsed.unit.previews[0]!.properties;
};
const rejected = (body: string) => {
  const parsed = parseAssetSource(model(body));
  assert.equal(parsed.unit, null);
  assert.equal(parsed.diagnostics[0]?.code, 'asset.invalid-declaration');
  return parsed.diagnostics[0]!;
};

for (const field of ['clip', 'texture']) {
  for (const value of ['1s', '-1s', '-2px']) {
    const body = field + ' = ' + value + ';';
    const text = model(body);
    const issue = rejected(body);
    assert.equal(issue?.actual, value);
    const span = issue.span;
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
rejected('size=(16.' + zeros + '1,32);');
rejected('azimuth=-360.' + zeros + '1;');
rejected('time=-0.' + zeros + '1;');
assert.match(rejected('size=(16,32); size=-2s;').message, /unique field/);
assert.match(rejected('unknown=-2s;').message, /preview field/);
assert.match(rejected('widt=-2s;').message, /preview field/);
const midpoint = '1.00000000000000011102230246251565404236316680908203125';
assert.equal(read('zoom=' + midpoint + zeros + ';').zoom, 1);
assert.equal(read('zoom=' + midpoint + zeros + '1;').zoom, 1 + Number.EPSILON);

for (const repeats of [2, 120]) {
  const text = model('for i in 0..' + repeats + ' { for j in 0..120 { fps = 1' + zeros + '; } }');
  const expanded = expandStaticForTokens(lexProgramSource(text).tokens);
  assert.deepEqual(expanded.diagnostics, []);
  const literalOffset = text.indexOf('1' + zeros);
  let reads = 0;
  const tokens = expanded.tokens.map((t) =>
    t.kind === 'number' && t.span.start.offset === literalOffset
      ? {
          ...t,
          get value() {
            reads++;
            return t.value;
          },
        }
      : t,
  );
  const errors = new Parser(tokens, text, 'main.ashfox').result().diagnostics;
  assert.equal(errors[0]?.span.start.offset, literalOffset);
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

const mixed = parseAssetSource(`ashfox 1 model example {
  preview { kind = "still"; }
  outputs = [glb,];
  preview side { camera { preset = studio.side; } elevation = -.5; }
  outputs { java_block namespace = demo path = "props/side"; }
}`);
assert.deepEqual(mixed.diagnostics, []);
assert.equal(mixed.unit?.kind, 'asset');
assert.deepEqual(
  mixed.unit.previews.map((p) => p.name),
  ['default', 'side'],
);
assert.equal(mixed.unit.previews[1]?.camera?.preset, 'studio.side');
assert.deepEqual(mixed.unit.outputs, [
  { format: 'glb', attributes: {} },
  { format: 'java_block', attributes: { namespace: 'demo', path: 'props/side' } },
]);

for (const [declaration, message] of [
  ['preview named.extra {}', /Expected symbol "\{"/],
  ['preview : extra {}', /Expected preview view name/],
  ['preview { zoom=(1); }', /Expected symbol ","/],
  ['preview { size=(16,32,); }', /Expected symbol "\)"/],
  ['preview { clip=foo.bar; }', /Expected symbol ";"/],
  ['preview { zoom=+1; }', /Expected a preview scalar/],
  ['preview { camera { preset=a.b.c; } }', /Expected symbol ";"/],
  ['preview { camera { fov=50deg; } }', /camera.fov/],
  ['preview { camera { fov=10 fov=20; } }', /camera.fov/],
  ['preview { camera {} camera { fov=; } }', /Duplicate camera block/],
  ['outputs named {}', /Expected symbol "\{"/],
  ['outputs = [glb glb];', /Expected symbol "\]"/],
  ['outputs { glb path=foo.bar; }', /Expected output attribute name/],
  ['outputs { glb path=a path=b path=; }', /Duplicate output attribute/],
] as const) {
  const source = 'ashfox 1 model m { ' + declaration + ' preview next { knd=still; } }';
  const { unit, diagnostics } = parseAssetSource(source);
  assert.equal(unit, null);
  assert.deepEqual(
    diagnostics.map((d) => d.code),
    ['asset.invalid-declaration', 'asset.invalid-declaration'],
    declaration,
  );
  assert.match(diagnostics[0]!.message, message);
  const repair = diagnostics[1]!;
  assert.deepEqual(repair.suggestions, ['kind']);
  assert.equal(repair.docs, 'ashfox docs schema preview --json');
  assert.equal(source.slice(repair.span.start.offset, repair.span.end.offset), 'knd=still;');
}
