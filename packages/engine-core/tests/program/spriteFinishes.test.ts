import assert from 'node:assert/strict';
import { compileWorkspaceSprite } from '../../src/compiler/directory/sprite';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/workspace';
import { virtualLibraryLogicalPath } from '../../src';
import { loadStdLibsCached } from '../support/stdlibs';

const packs = { kiln: '', frost: '' };
const STD = 'std/sprite/finish';
const std = { path: virtualLibraryLogicalPath(STD), source: loadStdLibsCached().get(STD)! };
const cache = createSpriteWorkspaceCache();
const build = (profile: string, layers: string, edited: Partial<typeof packs> = {}) => {
  const used = new Set(
    [...layers.matchAll(/(?:finish|mask) = (\w+)\./g)].map(([, alias]) => alias!),
  );
  const source = `ashfox 1 sprite sheet {
    ${[...used].map((a) => `import "${a === 'std' ? STD : `./${a}.ashfox`}" as ${a};`).join(' ')}
    export resource ink : material { ramp = [#151828,#405479,#7f9bb8,#ddfaff]; }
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
const motif = `ashfox 1 module signs {
  export resource seal : mask { size = (3px,3px);
    patch face { at = (0px,0px); rows = ["012",
      "1.1", "210"]; }
    dot hole { at = (0px,2px); mode = subtract; }
  }
}`;
const stamp =
  'part mark { mask = kiln.seal; at = (61px,61px); material = ink; tone = 2; outline = off; }';
const seal = pixels('icon', stamp, { kiln: motif });
const renamed = stamp.replace('kiln.seal', 'frost.coin');
assert.deepEqual(seal, pixels('icon', renamed, { frost: motif.replace('seal', 'coin') }));
const corner = (rgba: Uint8Array) => [
  ...alphaOf(rgba).filter((_, i) => i >= 61 * 64 && i % 64 >= 61),
];
assert.deepEqual(corner(seal), [255, 255, 255, 255, 0, 255, 0, 255, 255]);
const selected =
  'patch mark { at = (61px,61px); index = 0; rows = ["012","1.1","210"]; material = ink; tone = 2; outline = off; }';
assert.deepEqual(corner(pixels('icon', selected)), [255, 0, 0, 0, 0, 0, 0, 0, 255]);
for (const row of ['11', '1?1']) {
  const invalid = build('icon', stamp, { kiln: motif.replace('1.1', row) });
  assert.ok(!invalid.ok);
  assert.equal(invalid.diagnostics[0]?.file, 'assets/kiln.ashfox');
  assert.equal(invalid.diagnostics[0]?.span?.start.line, 4);
}
for (const inset of [0, 1, 2]) {
  for (const shape of [
    'rect target { size = (9px,9px);',
    'patch target { index = 0; rows = [' + Array(9).fill('"000000000"').join(',') + '];',
    'patch target { index = 0; rows = [' + Array(9).fill('"000000000.1"').join(',') + '];',
  ]) {
    const rgba = pixels(
      'icon',
      `
      export resource red : material { ramp = [#29172e,#9a3547,#ff5141,#ffe398]; }
      ${shape} at = (20px,20px); material = ink; tone = 2; outline = off; }
      rect overlay { at = (18px,18px); size = (14px,14px); clip_to = target; inset = ${inset};
        material = red; tone = 2; outline = off; }`,
    );
    const mask = alphaOf(rgba).map((a, i) => Number(a === 255 && rgba[4 * i]! > rgba[4 * i + 2]!));
    const inside = (v: number) => v >= 20 + inset && v < 29 - inset;
    assert.deepEqual(
      mask,
      Uint8Array.from({ length: 4096 }, (_, i) => Number(inside(i % 64) && inside(i >> 6))),
      shape + inset,
    );
  }
}

const rim =
  'rect body { at = (4px,4px); size = (8px,8px); material = ink; tone = 2; finish = std.cloth; }';
const surface = pixels('icon', rim);
assert.deepEqual(
  [2, 3, 4, 5, 11, 12, 13]
    .map((x) => [...surface.slice(4 * (6 * 64 + x), 4 * (6 * 64 + x) + 4)])
    .map(([r, , , a]) => (a ? r : null)),
  [null, 21, 221, 127, 64, 21, null],
);
const hole = motif.replace('012', '000').replace('1.1', '0.0').replace('210', '000');
const cover =
  stamp + 'fill trim { material = ink; tone = 3; clip_to = mark; inset = 1px; outline = off; }';
assert.deepEqual(pixels('icon', cover, { kiln: hole }), pixels('icon', stamp, { kiln: hole }));
const repeat =
  'rect seam { at = (-2px,0px); size = (4px,64px); material = ink; tone = 1; dither = 6; }';
assert.deepEqual(pixels('tile', repeat), pixels('tile', repeat.replace('-2px', '62px')));
const unused = Array.from(
  { length: 65 },
  (_, i) => `export resource extra_${i} : mask { size = (1px,1px); dot cell { at = (0px,0px); } }`,
).join('\n');
assert.deepEqual(
  pixels('icon', stamp, { kiln: motif.replace('module signs {', 'module signs {' + unused) }),
  seal,
);
