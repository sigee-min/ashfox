import assert from 'node:assert/strict';
import { parseSoundUnit } from '@ashfox/audio-core';
import { RETIRED_SYNTAX } from '@ashfox/internal-contracts';
import { expandStaticForTokens, scanProgram } from '@ashfox/internal-contracts/program';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { lexProgramSource } from '../../src/project/program/syntax/lex';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { parseSpriteSource } from '../../src/project/sprite/source';
import { parseStructureSource } from '../../src/project/structure/parse';
import { parseVfxSource } from '../../src/project/vfx/source';
import { parseWorldSource } from '../../src/project/world/parse';

const common = `design Grid { step = 1 + 2 * 3; }
 params { count = 1 + 1; values = [Grid.step, 3 + 5]; point = (1u + 2u, 4u); record = { value = Grid.step; }; }`;
const entries = {
  model: 'for i in 0..params.count { component part_${i} { geometry {} } }',
  sprite:
    'for i in 0..params.count { rect bar_${i} { x = 1px + 2px; y = 0px; width = 1px; height = 1px; } }',
  vfx: `duration = 1s; fps = 24; loop = once;
 palette p { core = #fff4c2; mid = #ff962a; edge = #cc3311; smoke = #44332a; }
 palette = p;
 for i in 0..params.count { element ring_\${i} : slash_arc {
 at = 0.1s..0.5s; blend = additive; radius = 4u..10u; arc = -60deg..60deg;
 texture slash_streak { posterize = 4; bristles = 50%; seed = Grid.step; }
 scale = 0.8 -> 1.1; alpha = 0.5 -> 1.0 -> 0.0; } }`,
  sound: 'for i in 0..params.count { voice note_${i} : noise { color = white; } }',
  structure:
    'size = (4b,4b,4b); palette { stone = stone_bricks; } for i in 0..params.count { box { from = (0b,0b,0b); to = (1b,1b,1b); block = stone; } }',
  world:
    'terrain { size = 128u; chunk_size = 64u; seed = Grid.step; } for i in 0..params.count { region land_${i} { landform = continent; at = (0,0); radius = 60; elevation = 32; climate = temperate; } }',
};
for (const [kind, body] of Object.entries(entries)) {
  const unit = (fields: string) => 'ashfox 1 ' + kind + ' probe { ' + common + ' ' + fields + ' }';
  const source = unit(
    'for i in 0..params.count { sample_${i} { list = params.values; point = params.point; data = params.record; amount = Grid.step + i; } }',
  );
  const scanned = scanProgram(source, Infinity);
  assert.deepEqual(scanned.diagnostics, [], kind);
  const result = expandStaticForTokens(scanned.tokens);
  assert.deepEqual(result.diagnostics, [], kind);
  assert.equal(
    result.tokens
      .slice(5, -2)
      .map((t) => t.value)
      .join(' '),
    [0, 1]
      .map(
        (i) =>
          'sample_' +
          i +
          ' { list = [ 7 , 8 ] ; point = ( 3u , 4u ) ; data = { value = 7 ; } ; amount = ' +
          (7 + i) +
          ' ; }',
      )
      .join(' '),
    kind,
  );
  const text = unit(body),
    file = kind + '.ashfox';
  switch (kind) {
    case 'model':
      assert.equal(
        parseAssetSource(text).unit?.declarations.filter((d) => d.kind === 'component').length,
        2,
      );
      break;
    case 'sprite':
      {
        const layers = parseSpriteSource(text, file).item?.layers;
        assert.ok(Array.isArray(layers));
        assert.equal(layers.length, 2);
      }
      break;
    case 'sound':
      assert.equal(parseSoundUnit(text).voices.length, 2);
      break;
    case 'vfx':
      assert.equal(parseVfxSource(text, file).recipe?.elements.length, 2);
      break;
    case 'structure':
      assert.equal(parseStructureSource(text, file).ops.length, 2);
      break;
    case 'world':
      assert.equal(parseWorldSource(text).regions.length, 2);
      break;
  }
}
const retired: Record<string, string> = {
  'rig contract': 'rig contract R {',
  'surface contract': 'surface contract S {',
  'socket contract': 'socket contract H {',
  'chart box': 'chart body box {',
  'chart flat': 'chart eyes flat : Base {',
  'motion for': 'motion walk for Rig {',
  'skeleton implements': 'skeleton S implements Rig {',
  'secondary chain': 'secondary chain tail {',
  'secondary joint': 'secondary joint head {',
  'component()': 'component Box(param width: unit, param height: unit) {',
  'layer()': 'layer walk : base(weight = 1) {',
  'stamp()': 'stamp Eye(iris:color) {',
  'use as': 'use kit.Box(w = 1u) as part {',
  'use()': 'use kit.Box(w = 1u) {',
  'building as': 'inn as north {',
  mask: 'mask M {',
  material: 'material M {',
  tile: 'tile T {',
  palette: 'export palette P {',
  stamp: 'stamp S {',
};
assert.deepEqual(Object.keys(retired).sort(), Object.keys(RETIRED_SYNTAX.declaration).sort());
for (const [key, header] of Object.entries(retired)) {
  const text =
    'ashfox 1 ' + (key === 'building as' ? 'world' : 'model') + ' test { ' + header + ' } }';
  const [issue] = lexProgramSource(text).diagnostics;
  assert.equal(issue?.actual, key, text);
  const fix = issue?.fix;
  assert.ok(fix);
  const fixed =
    text.slice(0, fix.span.start.offset) + fix.replacement + text.slice(fix.span.end.offset);
  assert.deepEqual(lexProgramSource(fixed).diagnostics, [], fixed);
}
assert.ok(parseAshfoxProgram('ashfox 1 sprite test { layer x y {} }').diagnostics.length);
