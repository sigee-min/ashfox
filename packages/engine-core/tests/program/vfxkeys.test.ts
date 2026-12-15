import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { VfxInputError } from '../../src/project/vfx/contract';
import { declarationSchemas } from '../../src/project/program/syntax/schemas';
import { parseVfxSource } from '../../src/project/vfx/source';
import { compileVfxRecipe } from '../../src/vfx/compile';

const base = `ashfox 1
vfx keys_fx {
  duration = 0.6s; fps = 30; loop = once;
  palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  element arc : slash_arc { time = 0s..0.4s; blend = additive; radius = 6u..14u; tip_taper = 0.5; texture slash_streak { seed = 3; } scale = 0.7 -> 1.1 ease_in_out; alpha = 1 -> 0; }
  element bolt : beam { from = (0u, 20u, 0u); to = (0u, 0u, 0u); width = 2u; style = lightning; jagged = 1.5; forks = 2; fork_depth = 2; }
  emitter dust : voxel_burst { count = 12; shape = box(4u, 1u, 6u); particle = puff; vortex { strength = 4; radial_pull = 2; } }
  emitter halo : voxel_burst { count = 8; shape = ring(5u, 3u); color_over_life = core -> edge; }
}`;

const recipe = parseVfxSource(base, 'keys_fx.ashfox').recipe!;
const [arc, bolt] = recipe.elements;
const [dust, halo] = recipe.emitters;
assert.equal(arc!.primitive.kind === 'slash_arc' && arc!.primitive.tipTaper, 0.5);
assert.equal(arc!.scaleCurve[1]!.easing, 'ease_in_out');
assert.equal(bolt!.primitive.kind === 'beam' && bolt!.primitive.forkDepth, 2);
assert.deepEqual(dust!.shapeParams, { size: [4, 1, 6] });
assert.equal(dust!.vortex?.radialPull, 2);
assert.deepEqual(halo!.shapeParams, { radius: 5, innerRadius: 3 });

for (const field of ['time = 0s..0.4s;', 'count = 12;']) {
  const source = base.replace(field, 'at = 0s..400ms;');
  assert.throws(
    () => parseVfxSource(source, 'keys_fx.ashfox'),
    (error: unknown) => {
      assert.ok(error instanceof VfxInputError);
      assert.equal(error.diagnostics.length, 1);
      const fix = error.diagnostics[0]!.fix;
      assert.ok(fix);
      const { start, end } = fix.span;
      assert.equal(source.slice(start.offset, end.offset), 'at');
      assert.equal(fix.replacement, 'time');
      const repaired = source.slice(0, start.offset) + fix.replacement + source.slice(end.offset);
      assert.ok(parseVfxSource(repaired, 'keys_fx.ashfox').recipe);
      return true;
    },
  );
}
for (const fields of ['time = 0s..0.4s; at = 0s..0.4s;', 'at = 1u..2u;']) {
  assert.throws(
    () => parseVfxSource(base.replace('time = 0s..0.4s;', fields), 'keys_fx.ashfox'),
    (error: unknown) => error instanceof VfxInputError && error.diagnostics.every((d) => !d.fix),
  );
}

const rejects = (from: string, to: string, actual: string): void => {
  assert.ok(base.includes(from), `fixture contains ${from}`);
  assert.throws(
    () => parseVfxSource(base.replace(from, to), 'keys_fx.ashfox'),
    (err: unknown) =>
      err instanceof VfxInputError &&
      err.detail.code === 'vfx.syntax' &&
      err.detail.actual.split(' ')[0] === actual,
    `${to} must be rejected`,
  );
};

rejects('tip_taper = 0.5;', 'bevel_height = 0.4;', 'bevel_height');
rejects('alpha = 1 -> 0;', 'color_over_life = core -> mid;', 'color_over_life');
rejects('blend = additive;', 'blend = additiv;', 'additiv');
rejects('loop = once;', 'loop = forever;', 'forever');
rejects('fps = 30;', 'fps = 30; fps = 24;', 'fps');
rejects('duration = 0.6s;', 'duration = 0.6s; lifetime = 1s;', 'lifetime');
rejects('texture slash_streak', 'texture slash_streek', 'slash_streek');
rejects('element bolt : beam', 'element bolt : bem', 'bem');
rejects('style = lightning;', 'style = zigzag;', 'zigzag');
rejects('emitter dust : voxel_burst', 'emitter dust : spark_shower', 'spark_shower');
rejects('particle = puff;', 'particle = puf;', 'puf');
rejects('shape = box(4u, 1u, 6u);', 'shape = box(4u, 1u);', '2');
rejects('shape = box(4u, 1u, 6u);', 'shape = cube(4u);', 'cube');
rejects('radial_pull = 2;', 'pull = 2;', 'pull');
rejects('ease_in_out;', 'bounce;', 'bounce');
rejects('core = #fff7d6;', 'core = #fff7d6cc;', '#fff7d6cc');
rejects('count = 12;', 'count = 12; turbulence = noise(1, 2);', 'noise');
rejects('core -> edge;', 'core -> mid ease_out -> edge;', 'ease_out');

const lib = `ashfox 1
module lib {
  export design Hot : vfx_palette { core = #ff2200cc; mid = #ff8a24; edge = #b8250e; smoke = #22242c; }
  export element arc : slash_arc { time = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }
  export element halo : ring { time = 0.05s..0.42s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; }
  export recipe burst {
    duration = 0.6s; fps = 30; loop = once;
    element ring : ring { time = 0.05s..0.42s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; }
    element arc : slash_arc { time = 0.05s..0.38s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }
  }
}`;
const pal = 'palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }';
const compileWith = (body: string, moduleSource = lib) =>
  compileDirectoryVfx(
    new Map([
      ['module/lib.ashfox', { path: 'module/lib.ashfox', source: moduleSource }],
      [
        'vfx/fx.ashfox',
        {
          path: 'vfx/fx.ashfox',
          source: `ashfox 1\nvfx fx {\n  import "../module/lib.ashfox" as lib;\n  ${body}\n}`,
        },
      ],
    ]),
    'vfx/fx.ashfox',
  );
const rejectsDir = (body: string, code: string, actual: RegExp): void => {
  assert.throws(
    () => compileWith(body),
    (err: unknown) =>
      err instanceof VfxInputError && err.detail.code === code && actual.test(err.detail.actual),
    `${body} must be rejected`,
  );
};
const okEl = `duration = 0.6s; fps = 30; loop = once; ${pal} element h : lib.halo { }`;
assert.equal(
  compileWith(`${okEl} element a : lib.arc { radius = 5u..12u; }`).recipe.elements.length,
  2,
);
assert.equal(compileWith(`${pal} use lib.burst { duration = 1s; }`).recipe.durationSeconds, 1);
assert.throws(
  () =>
    parseVfxSource(
      `ashfox 1
module lib {
  export recipe burst {
    fps 30;
  }
}`,
      'module/lib.ashfox',
    ),
  (err: unknown) =>
    err instanceof VfxInputError &&
    err.detail.code === 'vfx.syntax' &&
    err.detail.file === 'module/lib.ashfox' &&
    err.detail.expected === 'property assignment' &&
    err.detail.span?.start.line === 4 &&
    err.detail.span.start.column === 5,
  'an unused exported recipe must reject a missing equals sign',
);
const layered = lib.replace(
  'export recipe burst {',
  'export recipe defaults { duration = 0.7s; } export recipe burst {',
);
const combined = compileWith(`${pal} use lib.defaults(); use lib.burst();`, layered).recipe;
assert.equal(combined.durationSeconds, 0.7);
assert.equal(combined.elements.length, 2);

// Overrides are checked before merging, like direct blocks: no silent last-wins.
rejectsDir(
  `${okEl} element a : lib.arc { radius = 1u..2u; radius = 3u..4u; }`,
  'vfx.syntax',
  /^radius/,
);
rejectsDir(
  `${okEl} element a : lib.arc { texture slash_streak { seed = 1; } texture slash_streak { seed = 2; } }`,
  'vfx.syntax',
  /^texture/,
);
rejectsDir(`${pal} use lib.burst { duration = 1s; duration = 2s; }`, 'vfx.syntax', /^duration/);
for (const [header, typo, expected] of [
  ['texture slash_streak', 'texture slash_streek', 'texture kind'],
  ['dissolve directional_wipe', 'dissolve directional_wip', 'dissolve mode'],
] as const) {
  const body = `${okEl} element a : lib.arc { ${header} { seed = 1; } }`;
  const invalid = lib.replace(header, typo);
  const prefix = invalid.slice(0, invalid.indexOf(typo)).split('\n');
  assert.equal(compileWith(body).recipe.elements.length, 2);
  assert.throws(
    () => compileWith(body, invalid),
    (err: unknown) =>
      err instanceof VfxInputError &&
      err.detail.code === 'vfx.syntax' &&
      err.detail.file === 'module/lib.ashfox' &&
      err.detail.expected === expected &&
      err.detail.span?.start.line === prefix.length &&
      err.detail.span.start.column === prefix[prefix.length - 1]!.length + 1,
    `a replacement must not hide ${typo}`,
  );
}

const inheritEmitter = (body: string, override: string) =>
  compileWith(
    `${okEl} emitter sparks : lib.dust { ${override} }`,
    lib.replace(
      'export recipe burst',
      `export emitter dust : voxel_burst { ${body} } export recipe burst`,
    ),
  ).recipe.emitters[0]!;

const replaceDust = 'count = 24; vortex { strength = 3; }';
const dustBody = 'count = 8; vortex { strength = 1; }';
const replaced = inheritEmitter(dustBody, replaceDust);
assert.equal(replaced.count, 24);
assert.equal(replaced.vortex?.strength, 3);
assert.equal(inheritEmitter(dustBody, '').count, 8);

for (const [body, override, file, actual] of [
  [`${dustBody} count = 12;`, replaceDust, 'module/lib.ashfox', 'count'],
  [`${dustBody} vortex { strength = 2; }`, replaceDust, 'module/lib.ashfox', 'vortex'],
  [`${dustBody} use lib.arc();`, replaceDust, 'module/lib.ashfox', 'bare'],
  [dustBody, 'use lib.arc();', 'vfx/fx.ashfox', 'bare'],
  ['vortex { strength = 1; strength = 2; }', replaceDust, 'module/lib.ashfox', 'strength'],
] as const) {
  assert.throws(
    () => inheritEmitter(body, override),
    (err: unknown) =>
      err instanceof VfxInputError &&
      err.detail.code === 'vfx.syntax' &&
      err.detail.file === file &&
      err.detail.actual.split(' ')[0] === actual,
    `expected ${actual} in ${file}`,
  );
}

assert.throws(
  () =>
    compileWith(
      `${okEl} element a : lib.arc { radius = 4u..8u; }`,
      lib.replace('radius = 6u..14u;', 'radius = 6u..14u; radius = 2u..4u;'),
    ),
  (err: unknown) =>
    err instanceof VfxInputError &&
    err.detail.file === 'module/lib.ashfox' &&
    err.detail.expected === 'unique key',
);

// A design palette with #rrggbbaa names the bad colour, not a missing palette.
rejectsDir(
  'duration = 0.6s; fps = 30; loop = once; palette = lib.Hot; element a : lib.arc { } element h : lib.halo { }',
  'vfx.palette',
  /#ff2200cc/,
);

assert.throws(
  () => compileVfxRecipe({ ...recipe, palette: { ...recipe.palette, core: '#fff7d6cc' } }),
  /opaque 6-digit #rrggbb/,
);

const docs = readFileSync(join(__dirname, '../../../../docs/language/vfx.md'), 'utf8');
for (const [table, schema] of Object.entries(declarationSchemas.vfx)) {
  for (const key of Object.keys(schema.fields)) {
    // A key must open a code span (`key`, `key = ...`) or sit in a `{ a; key; }` list, not prose.
    assert.ok(
      new RegExp(`\`${key}[\`;= ]|[{;] ${key} ?[;=]`).test(docs),
      `docs/language/vfx.md names ${table}.${key}`,
    );
  }
}
for (const stale of ['bevel_height', 'jagged_amp', 'width = start', 'color_over_life`.']) {
  assert.ok(!docs.includes(stale), `docs/language/vfx.md must not name ${stale}`);
}

// Fail-closed palette resolution: unknown paletteRef, missing palette, or incomplete palette block.
assert.throws(
  () =>
    parseVfxSource(
      `ashfox 1\nvfx typo_pal {\n  duration = 0.6s; fps = 30; loop = once; palette = UnknownSolar;\n  element arc : slash_arc { time = 0s..0.4s; radius = 6u..14u; }\n}`,
      'typo_pal.ashfox',
    ),
  (err: unknown) => err instanceof VfxInputError && err.detail.code === 'vfx.palette',
);
assert.throws(
  () =>
    parseVfxSource(
      `ashfox 1\nvfx no_pal {\n  duration = 0.6s; fps = 30; loop = once;\n  element arc : slash_arc { time = 0s..0.4s; radius = 6u..14u; }\n}`,
      'no_pal.ashfox',
    ),
  (err: unknown) => err instanceof VfxInputError && err.detail.code === 'vfx.palette',
);
assert.throws(
  () =>
    parseVfxSource(
      `ashfox 1\nvfx partial_pal {\n  duration = 0.6s; fps = 30; loop = once;\n  palette { core = #ffffff; mid = #ff8800; }\n  element arc : slash_arc { time = 0s..0.4s; radius = 6u..14u; }\n}`,
      'partial_pal.ashfox',
    ),
  (err: unknown) => err instanceof VfxInputError && err.detail.code === 'vfx.syntax',
);
rejectsDir(
  'duration = 0.6s; fps = 30; loop = once; element a : lib.arc { } element h : lib.halo { }',
  'vfx.palette',
  /missing/,
);
// Local `export design` palette with no imports resolves cleanly; non-palette design / unknown ref fail closed.
const localDesignVfx = compileDirectoryVfx(
  new Map([
    [
      'vfx/local_design.ashfox',
      {
        path: 'vfx/local_design.ashfox',
        source: `ashfox 1
vfx local_design {
  export design Hot {
    core: color = #fff7d6;
    mid: color = #ff8a24;
    edge: color = #b8250e;
    smoke: color = #3d2824;
  }
  duration = 0.6s; fps = 30; loop = once; palette = Hot;
  element arc : slash_arc { time = 0.05s..0.4s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }
  element halo : ring { time = 0.05s..0.42s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; }
}`,
      },
    ],
  ]),
  'vfx/local_design.ashfox',
);
assert.equal(localDesignVfx.recipe.palette.core, '#fff7d6');
assert.equal(localDesignVfx.recipe.palette.smoke, '#3d2824');
assert.throws(
  () =>
    compileDirectoryVfx(
      new Map([
        [
          'vfx/bad_design_pal.ashfox',
          {
            path: 'vfx/bad_design_pal.ashfox',
            source: `ashfox 1
vfx bad_design_pal {
  export design NotPal { x: number = 1; }
  duration = 0.6s; fps = 30; loop = once; palette = NotPal;
  element arc : slash_arc { time = 0.05s..0.4s; radius = 6u..14u; }
}`,
          },
        ],
      ]),
      'vfx/bad_design_pal.ashfox',
    ),
  (err: unknown) => err instanceof VfxInputError && err.detail.code === 'vfx.palette',
);

// Reject duplicate params (single block, across blocks, prototype keys) and duplicate exported names.
const rejectsVfxDup = (
  source: string,
  expected: string,
  actual: string,
  expectedLine: number,
): void => {
  assert.throws(
    () => parseVfxSource(source, 'dup_vfx.ashfox'),
    (err: unknown) =>
      err instanceof VfxInputError &&
      err.detail.code === 'vfx.syntax' &&
      err.detail.expected === expected &&
      err.detail.actual.split(' ')[0] === actual &&
      err.detail.span?.start.line === expectedLine,
    `expected ${expected} (${actual}) on line ${expectedLine}`,
  );
};

rejectsVfxDup(
  `ashfox 1
module dup_params_one {
  params {
    radius = 6u;
    radius = 8u;
  }
}`,
  'unique key',
  'radius',
  5,
);

rejectsVfxDup(
  `ashfox 1
module dup_params_multi {
  params {
    radius = 6u;
  }
  params {
    radius = 8u;
  }
}`,
  'unique key',
  'radius',
  7,
);

rejectsVfxDup(
  `ashfox 1
module dup_proto_param {
  params { constructor = 1; }
  params { constructor = 2; }
}`,
  'unique key',
  'constructor',
  4,
);

rejectsVfxDup(
  `ashfox 1
module dup_palette {
  export resource fire : palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  export resource fire : palette { core = #ffffff; mid = #ff9900; edge = #990000; smoke = #222222; }
}`,
  'unique palette name',
  'fire',
  4,
);

rejectsVfxDup(
  `ashfox 1
module dup_palette_mixed {
  export resource fire : palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  export resource fire : palette { core = Theme.core; mid = #ff9900; edge = #990000; smoke = #222222; }
}`,
  'unique palette name',
  'fire',
  4,
);

rejectsVfxDup(
  `ashfox 1
module dup_palette_key {
  export resource fire : palette {
    core = Theme.core;
    core = Theme.mid;
    mid = #ff9900; edge = #990000; smoke = #222222;
  }
}`,
  'unique key',
  'core',
  5,
);

rejectsVfxDup(
  `ashfox 1
module dup_element {
  export element slash : slash_arc { time = 0s..0.4s; radius = 6u..14u; }
  export element slash : ring { time = 0s..0.4s; radius = 2u..8u; }
}`,
  'unique exported element name',
  'slash',
  4,
);

rejectsVfxDup(
  `ashfox 1
module dup_emitter {
  export emitter sparks : voxel_burst { count = 8; }
  export emitter sparks : voxel_burst { count = 16; }
}`,
  'unique exported emitter name',
  'sparks',
  4,
);

rejectsVfxDup(
  `ashfox 1
module dup_recipe {
  export recipe burst { duration = 0.5s; }
  export recipe burst { duration = 0.8s; }
}`,
  'unique exported recipe name',
  'burst',
  4,
);

for (const [key, first, second] of [
  ['duration', '0.6s', '1s'],
  ['palette', 'fire', 'frost'],
  ['fps', '30', '30'],
  ['loop', 'once', 'loop'],
] as const) {
  rejectsVfxDup(
    `ashfox 1
module bad {
  export recipe burst {
    ${key} = ${first};
    element ring : ring { radius = 2u..8u; }
    ${key} = ${second};
  }
}`,
    'unique key',
    key,
    6,
  );
}

const validUnit = parseVfxSource(
  `ashfox 1
module distinct_vfx {
  params { radius = 6u; constructor = 1; }
  params { speed = 4; }
  export resource shared : palette { core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824; }
  export resource frost : palette { core = #ffffff; mid = #88ccff; edge = #2255aa; smoke = #223344; }
  export element shared : slash_arc { time = 0s..0.4s; radius = 6u..14u; }
  export element ring_fx : ring { time = 0s..0.4s; radius = 2u..8u; }
  export emitter shared : voxel_burst { count = 8; }
  export emitter dust : voxel_burst { count = 12; }
  export recipe shared { duration = 0.5s; }
  export recipe secondary { duration = 0.8s; }
}`,
  'distinct_vfx.ashfox',
);
assert.deepEqual(Object.keys(validUnit.params).sort(), ['constructor', 'radius', 'speed']);
assert.deepEqual(Object.keys(validUnit.palettes).sort(), ['frost', 'shared']);
assert.deepEqual(Object.keys(validUnit.elementBlocks).sort(), ['ring_fx', 'shared']);
assert.deepEqual(Object.keys(validUnit.emitterBlocks).sort(), ['dust', 'shared']);
assert.deepEqual(Object.keys(validUnit.recipeBlocks).sort(), ['secondary', 'shared']);

// The loop seam is at clip time 0 and duration, not at each element's local endpoints.
const loopClip = (window: string, alpha: string) =>
  compileWith(`duration = 0.6s; fps = 30; loop = loop; ${pal}
    element h : lib.halo { time = 0.1s..0.5s; alpha = 0 -> 1 -> 0; }
    element a : lib.arc { time = ${window}; scale = 1 -> 1; alpha = ${alpha}; }`);
for (const window of ['0.05s..0.4s', '0.2s..0.55s']) {
  assert.doesNotThrow(() => loopClip(window, '1 -> 0'));
}
for (const window of ['0s..0.4s', '0.2s..0.6s']) {
  assert.throws(
    () => loopClip(window, '1 -> 1'),
    (error: unknown) => error instanceof VfxInputError && error.detail.code === 'vfx.audit',
  );
}
assert.doesNotThrow(() => loopClip('0s..0.6s', '1 -> 1'));

console.log('vfx key schema tests ok');
