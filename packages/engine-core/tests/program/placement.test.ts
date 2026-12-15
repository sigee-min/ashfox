import assert from 'node:assert/strict';
import { RETIRED_SYNTAX } from '@ashfox/internal-contracts';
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

const cases: [string, string, string, string[]][] = [
  ['line a', 'x1 = a; y1 = b;', 'from = (a, b);', ['x1', 'y1']],
  ['blade a', 'x2 = a; y2 = b;', 'to = (a, b);', ['x2', 'y2']],
  ['bay_window', 'width = 3b; height = 2b;', 'size = (3b, 2b);', ['width', 'height']],
  ['cube a', 'origin = p;', 'at = p;', ['origin']],
  ['locator a', 'position = p;', 'at = p;', ['position']],
  ['ellipse a', 'cx = 1px; cy = 2px;', 'at = (1px, 2px);', ['cx', 'cy']],
  ['rect a', 'y = 2px; x = 1px;', 'at = (1px, 2px);', ['x', 'y']],
  ['locator a', 'x = a; y = b; z = c;', 'at = (a, b, c);', ['z']],
  ['rect a', 'width = 1px; height = 2px;', 'size = (1px, 2px);', ['width', 'height']],
  ['alcove a', 'width = a; height = b; depth = c;', 'size = (a, b, c);', ['depth']],
  ['frame', 'origin = p;', 'at = p;', ['origin']],
  ['place chair', 'rotation_deg = 90;', 'rotate = 90;', ['rotation_deg']],
  ['cube a', 'rotation = r;', 'rotate = r;', ['rotation']],
  ['rect a', 'angle = 45deg;', 'rotate = 45deg;', ['angle']],
  ['canopy', 'center = p;', 'at = p;', ['center']],
  ['element a : beam', 'start = a;', 'from = a;', ['start']],
  ['element a : beam', 'end = b;', 'to = b;', ['end']],
  ['design a : flora', 'width = 2m;', 'card_width = 2m;', ['flora.width']],
  ['design a : texture_layer', 'depth = 0.2;', 'joint_depth = 0.2;', ['texture_layer.depth']],
];
for (const axis of ['x', 'y', 'z'])
  cases.push(['frame', axis + ' = p;', axis + '_axis = p;', ['frame.' + axis]]);
for (const kind of ['element', 'emitter'])
  cases.push([kind + ' a', 'at = 0s..1s;', 'time = 0s..1s;', [kind + '.at']]);
for (const kind of ['cube', 'taper', 'wedge', 'cylinder', 'expression_slot'])
  cases.push([kind + ' a', 'position = p;', 'offset = p;', [kind + '.position']]);
const covered = new Set<string>();
for (const [owner, old, next, keys] of cases) {
  const source = 'ashfox 1 module test { ' + owner + ' { ' + old + ' } }';
  const [issue] = lexProgramSource(source).diagnostics;
  assert.equal(issue?.code, 'program.retired-syntax', source);
  const fix = issue?.fix;
  assert.ok(fix, source);
  const fixed =
    source.slice(0, fix.span.start.offset) + fix.replacement + source.slice(fix.span.end.offset);
  assert.equal(fixed, source.replace(old, next));
  assert.deepEqual(lexProgramSource(fixed).diagnostics, []);
  for (const key of keys) covered.add(key);
}
assert.deepEqual(covered, new Set(Object.keys(RETIRED_SYNTAX.placement)));
