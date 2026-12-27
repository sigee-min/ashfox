import assert from 'node:assert/strict';
import { compileWorkspaceSprite } from '../../src/compiler/directory/sprite';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/workspace';
import { virtualLibraryLogicalPath } from '../../src';
import { loadStdLibsCached, standardFixture } from '../support/stdlibs';

const packs = { kiln: '', frost: '' };
const STD = 'std/sprite/finish';
const std = { path: virtualLibraryLogicalPath(STD), source: loadStdLibsCached().get(STD)! };
const cache = createSpriteWorkspaceCache();
const build = (profile: string, layers: string, edited: Partial<typeof packs> = {}) => {
  const used = new Set(
    [...layers.matchAll(/(?:finish|mask|use) = (\w+)\./g)].map(([, alias]) => alias!),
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
  Object.assign(input, { packages: standardFixture(input).packages });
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

const badge =
  motif.slice(0, -1) +
  `
  export resource gold : material { ramp = [#29172e,#9a3547,#ff5141,#ffe398]; }
  export resource badge : part {
    anchor tip { at = (1px,0px); }
    part base { mask = seal; material = gold; tone = 1; outline = off; }
    dot gem { at = (0px,0px); material = gold; tone = 3; outline = off; }
  }
}`;
const badges = `
  part row { at = (6px,6px);
    part pair { use = kiln.badge; mirror = x; turn = 1; repeat { count = 2; step = (5px,0px); } }
    part pin { relative = "pair[1].tip"; at = (1px,0px);
      dot point { at = (0px,0px); material = ink; tone = 3; outline = off; } }
    override { target = "pair[1].gem"; hide = true; }
    override { target = "pair[0].gem"; move = (1px,0px); material = ink; }
  }`;
const draw = (body: string) => pixels('icon', body, { kiln: badge });
for (const [placement, left, top, width, height] of [
  ['', 4, 0, 4, 8],
  ['turn = 1; at = (7px,0px);', 0, 4, 8, 4],
  ['mirror = x; at = (63px,0px);', 56, 0, 4, 8],
] as const) {
  const base =
    'rect base { at = (0px,0px); size = (8px,8px); material = ink; tone = 1; outline = off; }';
  const moved = draw(`part group { ${placement} ${base}
    fill coat { clip_to = base; material = ink; tone = 3; outline = off; }
    override { target = "coat"; move = (4px,0px); } }`);
  assert.deepEqual(
    moved,
    draw(`part group { ${placement} ${base} }
    rect coat { at = (${left}px,${top}px); size = (${width}px,${height}px);
      material = ink; tone = 3; outline = off; }`),
    placement,
  );
}
const crossing = `part group { at = (8px,8px); turn = 1;
  rect base { at = (-4px,-4px); size = (8px,8px); material = ink; tone = 1; outline = off; }`;
assert.deepEqual(
  draw(crossing + 'fill coat { clip_to = base; material = ink; tone = 3; outline = off; } }'),
  draw(crossing.replace('tone = 1', 'tone = 3') + '}'),
);
const row = draw(badges);
const reds = (x: number, y: number) => row[4 * (64 * y + x)];
assert.deepEqual([reds(6, 5), reds(6, 6), reds(11, 6), reds(12, 5)], [221, 154, 154, 221]);
assert.deepEqual(
  [4, 5, 6].map((x) => alphaOf(row)[6 * 64 + x]),
  [0, 255, 255],
);
assert.equal(alphaOf(row)[5 * 64 + 5], 0);
assert.deepEqual(draw(stamp + badges).slice(0, 64 * 32), row.slice(0, 64 * 32));
for (const [from, to, expected] of [
  ['pair[1].tip', 'pin.tip', 'acyclic'],
  ['pair[1].tip', 'pair[0].lost', 'named anchor'],
  ['part pin', 'part pair', 'unique sibling'],
  ['count = 2', 'count = 16384', 'bounded'],
  ['pair[1].gem', 'pair[2].gem', 'override target'],
] as const) {
  const bad = build('icon', badges.replace(from, to), { kiln: badge });
  assert.ok(!bad.ok);
  assert.ok(bad.diagnostics[0]?.expected.includes(expected), JSON.stringify(bad.diagnostics));
  assert.ok(bad.diagnostics[0]?.span);
}

const wheel =
  'part wheel { at = (12px,12px); origin = (1px,1px); repeat { count = 3; radius = 3px; } dot hub { at = (1px,1px); material = ink; tone = 2; outline = off; } }';
const orbit = alphaOf(draw(wheel));
assert.deepEqual(
  [...orbit.keys()].filter((i) => orbit[i]),
  [9 * 64 + 10, 12 * 64 + 15, 15 * 64 + 10],
);
const recursive = build('icon', badges, {
  kiln: badge.replace('anchor tip', 'part loop { use = badge; } anchor tip'),
});
assert.ok(!recursive.ok);
assert.equal(recursive.diagnostics[0]?.file, 'assets/kiln.ashfox');
assert.match(recursive.diagnostics[0]!.expected, /acyclic part/);

const motion = `
  part row { at = (10px,10px); repeat { count = 2; step = (6px,0px); }
    anchor tip { at = (1px,0px); }
    dot mark { at = (0px,0px); material = ink; tone = 1; outline = off; } }
  frame rest {}
  frame blink { override { target = "row[1]"; move = (2px,1px); hide = true; } }
  frame reach { from = blink;
    override { target = "row[1]"; hide = false; mirror = x; turn = 1; }
    override { target = "row[1].mark"; mask = kiln.seal; material = red; } }
  frame again { from = rest; }
  clip wave { ticks_per_second = 12; loop = loop;
    steps = [(rest,2),(blink,1),(reach,3),(again,1)]; events = [(1,go),(1,hit)]; }
  export resource red : material { ramp = [#300010,#ee2233,#ff9977,#ffeed0]; }`;
const animate = (src: string) => build('icon', src, { kiln: motif });
const wave = animate(motion);
assert.ok(wave.ok, JSON.stringify(!wave.ok && wave.diagnostics));
const animated = wave.products[0]!;
assert.deepEqual(
  animated.frames.map((f) => f.id),
  ['rest', 'blink', 'reach'],
);
assert.deepEqual(
  animated.frames.map((f) => f.sockets['row[1]:tip']),
  [{ x: 17.5, y: 10.5 }, undefined, { x: 18.5, y: 10.5 }],
);
assert.deepEqual(animated.frames[2]?.bounds, [10, 9, 19, 12]);
assert.deepEqual(animated.clips.wave?.frames.at(-1), { frame: 'rest', duration: 1 });
assert.deepEqual(animated.clips.wave?.events, [
  { offset: 1, name: 'go' },
  { offset: 1, name: 'hit' },
]);
const timed = animate(motion.replace('12;', '24;'));
assert.ok(timed.ok && timed.products[0]!.receipt.productHash !== animated.receipt.productHash);
for (const [a, b] of [
  ['row[1]', 'row[2]'],
  ['from = blink', 'from = reach'],
  ['reach,3', 'lost,3'],
  ['rest,2', 'rest,0'],
  ['1,hit', '7,hit'],
  ['1,hit', '0,hit'],
  ['reach,3', 'reach,3.5'],
] as const)
  assert.ok(!animate(motion.replace(a, b)).ok, a);

assert.ok(
  !build('icon', motion, { kiln: motif.replace('patch face {', 'patch face { tone = 4;') }).ok,
);
const turn = animate(motion.replace('from = rest;', 'override { target = "row[1]"; turn = 1; }'));
assert.ok(turn.ok);
const twins = turn.products[0]!.frames;
assert.equal(twins.length, 4);
assert.deepEqual(twins[3]!.png, twins[0]!.png);
assert.deepEqual(twins[3]!.sockets['row[1]:tip'], { x: 16.5, y: 11.5 });
