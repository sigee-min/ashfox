import assert from 'node:assert/strict';
import { compileWorkspaceSprite } from '../../src/compiler/directory/sprite';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/workspace';
import { virtualLibraryLogicalPath } from '../../src';
import { loadStdLibsCached } from '../support/stdlibs';

const HIGHLIGHT = 'highlight { power = 28; strength = 0.34; tint = 0.85; }';
const SPINE = 'spine { spread = 0.3; tilt = 0.76; glint = 0.48; rim = 0.82; }';
const pack = (lustre: string, rib: string) =>
  `ashfox 1 module pack { export resource lustre : finish { ${lustre} } export resource rib : finish { ${rib} } }`;
// The same local names in two user packs: one restates standard values, one has its own.
const packs = {
  kiln: pack(
    'highlight { power = 26; strength = 0.34; tint = 0.88; } bevel { profile = round; depth = 0.85; }',
    `${HIGHLIGHT} ${SPINE}`,
  ),
  frost: pack(
    'highlight { power = 90; strength = 1; tint = 0.1; } transmission = 0.9; facet = 0.6;',
    'spine { spread = 0.8; tilt = 1; glint = 1; rim = 0.2; }',
  ),
  dull: pack('transmission = 0;', HIGHLIGHT),
};
const STD = 'std/sprite/finish';
const std = { path: virtualLibraryLogicalPath(STD), source: loadStdLibsCached().get(STD)! };
const cache = createSpriteWorkspaceCache();
const build = (profile: string, layers: string, edited: Partial<typeof packs> = {}) => {
  const used = new Set([...layers.matchAll(/finish = (\w+)\./g)].map(([, alias]) => alias!));
  const source = `ashfox 1 sprite sheet {
    ${[...used].map((a) => `import "${a === 'std' ? STD : `./${a}.ashfox`}" as ${a};`).join(' ')}
    export resource ink : material { ramp { mode = auto; base = #7f9bb8; preset = metal; } }
    profile = ${profile}; canvas = (64px, 64px); ${layers} }`;
  const files = Object.entries({ ...packs, ...edited }).map(([name, text]) => ({
    path: `assets/${name}.ashfox`,
    source: text,
  }));
  const all = [...files, std, { path: 'assets/sheet.ashfox', source }];
  const input = new Map(all.map((file) => [file.path, file]));
  return compileWorkspaceSprite(input, 'assets/sheet.ashfox', cache).result;
};
const pixels = (profile: string, layers: string, edited?: Partial<typeof packs>): Uint8Array => {
  const result = build(profile, layers, edited);
  assert.ok(result.ok, JSON.stringify(!result.ok && result.diagnostics));
  return result.products[0]!.raster.rgba.copy();
};
const alphaOf = (rgba: Uint8Array) => rgba.filter((_, i) => i % 4 === 3);
const shade = (finish: string, form = 'round') =>
  `material = ink; shade { form = ${form}; ${finish && `finish = ${finish};`} light = top_left; contrast = 3; specular = 2; }`;
const blade = (finish: string) =>
  `blade b { from = (6px, 58px); to = (58px, 6px); base_width = 20px; tip_width = 6px; ${shade(finish)} }`;
const sheets = [
  [
    'item',
    (a: string) =>
      `${blade(`${a}.rib`)} rect r { at = (4px, 6px); size = (30px, 20px); rotate = 27; ${shade(`${a}.lustre`)} }`,
  ],
  [
    'tile',
    (a: string) =>
      `capsule c { from = (-20px, 32px); to = (84px, 32px); radius = 14px; ${shade(`${a}.lustre`)} }`,
  ],
] as const;
for (const [profile, layers] of sheets) {
  const [kiln, frost] = [pixels(profile, layers('kiln')), pixels(profile, layers('frost'))];
  assert.notDeepEqual(kiln, frost);
  assert.deepEqual(alphaOf(kiln), alphaOf(frost), 'a finish never moves a silhouette');
  const standard = layers('std').replaceAll('std.rib', 'std.metal');
  assert.deepEqual(kiln, pixels(profile, standard.replaceAll('std.lustre', 'std.gold')));
  if (profile !== 'tile') continue;
  for (const rgba of [kiln, frost])
    for (let row = 0; row < 64 * 64 * 4; row += 64 * 4)
      assert.deepEqual(rgba.slice(row, row + 4), rgba.slice(row + 252, row + 256), 'tile seam');
}
// Both aliases stay distinct within one sheet.
const half = (id: string, x: number, finish: string) =>
  `ellipse ${id} { at = (${x}px, 32px); rx = 14px; ry = 20px; ${shade(finish)} }`;
const pair = pixels('item', half('a', 16, 'kiln.lustre') + half('b', 48, 'frost.lustre'));
assert.deepEqual(pair, pixels('item', half('a', 16, 'std.gold') + half('b', 48, 'frost.lustre')));

// A spine lights the ridge of a blade; a shape without one keeps its dome, or rounds a flat rim.
const ridge = (finish: string) => pixels('item', blade(finish))[(31 * 64 + 31) * 4]!;
assert.ok(ridge('kiln.rib') > ridge('dull.rib'));
const round = half('a', 32, 'kiln.rib');
assert.deepEqual(pixels('item', round), pixels('item', half('a', 32, 'dull.rib')));
const unlit = round.replace(/shade \{.*?\}/, 'shade { form = flat; }');
assert.notDeepEqual(
  pixels('item', round.replace('form = round', 'form = flat')),
  pixels('item', unlit),
);
// Editing an imported pack invalidates the cached sheet.
const before = pixels('item', blade('frost.rib'));
assert.notDeepEqual(before, pixels('item', blade('frost.rib'), { frost: packs.kiln }));
for (const [edited, finish, expected] of [
  [{ kiln: pack('facet = 2;', HIGHLIGHT) }, 'kiln.lustre', /sprite\.contract.*\/facet/],
  [{}, 'kiln.gold', /Missing finishes declaration kiln\.gold/],
] as const) {
  const result = build('item', blade(finish), edited);
  assert.ok(!result.ok);
  assert.match(JSON.stringify(result.diagnostics[0]), expected);
}
