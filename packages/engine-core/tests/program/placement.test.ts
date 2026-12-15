import assert from 'node:assert/strict';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseSpriteSource } from '../../src/project/sprite/source';
import { declarationSchemas } from '../../src/project/program/syntax/schemas';
import { modelPreviewSchema } from '../../src/project/directory/previewDecl';
import { SHAPE_KEYS_BY_KIND } from '../../src/textures/shape/source';
import { lexProgramSource } from '../../src/project/program/syntax/lex';

const concepts = [
  ['at', 'origin', 'position', 'x', 'y', 'z', 'cx', 'cy', 'center'],
  ['size', 'width', 'height', 'depth'],
  ['rotate', 'rotation', 'rotation_deg', 'angle'],
  ['from', 'start', 'x1', 'y1'],
  ['to', 'end', 'x2', 'y2'],
  ['offset'],
  ['facing'],
];
const check = (id: string, keys: string[]) => {
  for (const key of keys) assert.match(key, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, id + '.' + key);
  for (const [canonical, ...others] of concepts) {
    const matches = keys.filter((k) => k === canonical || others.includes(k));
    assert.ok(matches.length <= 1, id + ' repeats ' + canonical + ' as ' + matches);
    // A single scalar width, height or depth is not an extent tuple.
    if (canonical !== 'size')
      assert.ok(!matches.length || matches[0] === canonical, id + ' uses ' + matches);
  }
};
const visit = (value: unknown) => {
  if (typeof value === 'function') return visit(value(true, true, true));
  if (!value || typeof value !== 'object') return;
  if ('fields' in value && 'id' in value) check(String(value.id), Object.keys(value.fields!));
  else Object.values(value).forEach(visit);
};
visit(declarationSchemas);
visit(modelPreviewSchema);
for (const [kind, keys] of Object.entries(SHAPE_KEYS_BY_KIND)) check(kind, [...keys]);
assert.throws(() => check('collision', ['at', 'origin']));
assert.throws(() => check('collision', ['height', 'width']));
assert.throws(() => check('case', ['someKey']));

const model = (body: string) => 'ashfox 1 model test { component A { geometry { ' + body + ' } } }';
for (const shape of ['cube', 'taper', 'wedge', 'cylinder']) {
  for (const key of ['position', 'rotation', 'origin', 'rotation_deg', 'angle', 'x', 'y', 'z']) {
    const source = model(shape + ' a { ' + key + ' = (1u,2u,3u); }');
    assert.deepEqual(lexProgramSource(source).diagnostics, []);
    const [issue] = parseAssetSource(source).diagnostics;
    assert.equal(issue?.code, 'asset.invalid-geometry-property', source);
    assert.equal(issue.span.start.offset, source.indexOf(key + ' ='));
  }
}
const valid = model('/* rig contract A { origin = p; } */ cube origin { offset = (1u,2u,3u); }');
assert.deepEqual(parseAssetSource(valid).diagnostics, []);
const tile = (body: string) =>
  parseSpriteSource(
    'ashfox 1 module test { export resource brick : tile { ' + body + ' } }',
    'tile.ashfox',
  );
assert.throws(() => tile('palette { red = #ff0000; }'), /palette/);
assert.throws(() => tile('width = 64px; height = 64px;'), /width/);
assert.equal(tile('canvas = (64px,64px);').tiles?.length, 1);
