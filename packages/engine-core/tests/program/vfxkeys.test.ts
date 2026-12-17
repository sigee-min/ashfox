import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { declarationSchemas } from '../../src/project/program/syntax/schemas';
import { VfxInputError } from '../../src/project/vfx/contract';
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
assert.deepEqual(
  [dust!.shapeParams, dust!.vortex?.radialPull, halo!.shapeParams],
  [{ size: [4, 1, 6] }, 2, { radius: 5, innerRadius: 3 }],
);

for (const field of ['time = 0s..0.4s;', 'count = 12;']) {
  const source = base.replace(field, 'at = 0s..400ms;');
  assert.throws(
    () => parseVfxSource(source, 'keys_fx.ashfox'),
    (error: unknown) => {
      assert.ok(error instanceof VfxInputError && error.diagnostics.length === 1);
      const fix = error.diagnostics[0]!.fix;
      assert.ok(
        fix &&
          source.slice(fix.span.start.offset, fix.span.end.offset) === 'at' &&
          fix.replacement === 'time',
      );
      assert.ok(
        parseVfxSource(
          source.slice(0, fix.span.start.offset) +
            fix.replacement +
            source.slice(fix.span.end.offset),
          'keys_fx.ashfox',
        ).recipe,
      );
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

for (const [from, to, actual] of [
  ['tip_taper = 0.5;', 'bevel_height = 0.4;', 'bevel_height'],
  ['alpha = 1 -> 0;', 'color_over_life = core -> mid;', 'color_over_life'],
  ['blend = additive;', 'blend = additiv;', 'additiv'],
  ['loop = once;', 'loop = forever;', 'forever'],
  ['fps = 30;', 'fps = 30; fps = 24;', 'fps'],
  ['duration = 0.6s;', 'duration = 0.6s; lifetime = 1s;', 'lifetime'],
  ['texture slash_streak', 'texture slash_streek', 'slash_streek'],
  ['element bolt : beam', 'element bolt : bem', 'bem'],
  ['style = lightning;', 'style = zigzag;', 'zigzag'],
  ['emitter dust : voxel_burst', 'emitter dust : spark_shower', 'spark_shower'],
  ['particle = puff;', 'particle = puf;', 'puf'],
  ['shape = box(4u, 1u, 6u);', 'shape = box(4u, 1u);', '2'],
  ['shape = box(4u, 1u, 6u);', 'shape = cube(4u);', 'cube'],
  ['radial_pull = 2;', 'pull = 2;', 'pull'],
  ['ease_in_out;', 'bounce;', 'bounce'],
  ['core = #fff7d6;', 'core = #fff7d6cc;', '#fff7d6cc'],
  ['count = 12;', 'count = 12; turbulence = noise(1, 2);', 'noise'],
  ['core -> edge;', 'core -> mid ease_out -> edge;', 'ease_out'],
] as const) {
  assert.ok(base.includes(from));
  assert.throws(
    () => parseVfxSource(base.replace(from, to), 'keys_fx.ashfox'),
    (err: unknown) =>
      err instanceof VfxInputError &&
      err.detail.code === 'vfx.syntax' &&
      err.detail.actual.split(' ')[0] === actual,
  );
}

const SLASH =
  'time = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0;';
const HALO =
  'time = 0.05s..0.42s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0;';
const lib = `ashfox 1\nmodule lib {\n  export design Hot : vfx_palette { core = #ff2200cc; mid = #ff8a24; edge = #b8250e; smoke = #22242c; }\n  export element arc : slash_arc { ${SLASH} }\n  export element halo : ring { ${HALO} }\n  export recipe burst { duration = 0.6s; fps = 30; loop = once; element ring : ring { ${HALO} } element arc : slash_arc { ${SLASH.replace('0.45s', '0.38s')} } }\n}`;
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
const okEl = `duration = 0.6s; fps = 30; loop = once; ${pal} element h : lib.halo { }`;

assert.equal(
  compileWith(`${okEl} element a : lib.arc { radius = 5u..12u; }`).recipe.elements.length,
  2,
);
assert.equal(compileWith(`${pal} use lib.burst { duration = 1s; }`).recipe.durationSeconds, 1);
assert.throws(
  () =>
    parseVfxSource(
      'ashfox 1\nmodule lib {\n  export recipe burst {\n    fps 30;\n  }\n}',
      'module/lib.ashfox',
    ),
  (err: unknown) =>
    err instanceof VfxInputError &&
    err.detail.code === 'vfx.syntax' &&
    err.detail.file === 'module/lib.ashfox' &&
    err.detail.expected === 'property assignment' &&
    err.detail.span?.start.line === 4 &&
    err.detail.span.start.column === 5,
);
const combined = compileWith(
  `${pal} use lib.defaults(); use lib.burst();`,
  lib.replace(
    'export recipe burst {',
    'export recipe defaults { duration = 0.7s; } export recipe burst {',
  ),
).recipe;
assert.deepEqual([combined.durationSeconds, combined.elements.length], [0.7, 2]);

for (const [body, code, actual] of [
  [`${okEl} element a : lib.arc { radius = 1u..2u; radius = 3u..4u; }`, 'vfx.syntax', /^radius/],
  [
    `${okEl} element a : lib.arc { texture slash_streak { seed = 1; } texture slash_streak { seed = 2; } }`,
    'vfx.syntax',
    /^texture/,
  ],
  [`${pal} use lib.burst { duration = 1s; duration = 2s; }`, 'vfx.syntax', /^duration/],
  [
    'duration = 0.6s; fps = 30; loop = once; palette = lib.Hot; element a : lib.arc { } element h : lib.halo { }',
    'vfx.palette',
    /#ff2200cc/,
  ],
  [
    'duration = 0.6s; fps = 30; loop = once; element a : lib.arc { } element h : lib.halo { }',
    'vfx.palette',
    /missing/,
  ],
] as const) {
  assert.throws(
    () => compileWith(body),
    (err: unknown) =>
      err instanceof VfxInputError && err.detail.code === code && actual.test(err.detail.actual),
  );
}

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
const [replaceDust, dustBody] = [
  'count = 24; vortex { strength = 3; }',
  'count = 8; vortex { strength = 1; }',
];
const replaced = inheritEmitter(dustBody, replaceDust);
assert.deepEqual(
  [replaced.count, replaced.vortex?.strength, inheritEmitter(dustBody, '').count],
  [24, 3, 8],
);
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
assert.throws(
  () =>
    compileVfxRecipe({
      ...recipe,
      palette: { ...recipe.palette, core: '#fff7d6cc' },
    }),
  /opaque 6-digit #rrggbb/,
);

const docs = readFileSync(join(__dirname, '../../../../docs/language/vfx.md'), 'utf8');
for (const [table, schema] of Object.entries(declarationSchemas.vfx)) {
  for (const key of Object.keys(schema.fields)) {
    assert.ok(
      new RegExp(`\`${key}[\`;= ]|[{;] ${key} ?[;=]`).test(docs),
      `docs/language/vfx.md names ${table}.${key}`,
    );
  }
}
for (const stale of ['bevel_height', 'jagged_amp', 'width = start', 'color_over_life`.'])
  assert.ok(!docs.includes(stale));

// Fail-closed palette resolution & local export design palette.
for (const [palLine, code] of [
  ['palette = UnknownSolar;', 'vfx.palette'],
  ['', 'vfx.palette'],
  ['palette { core = #ffffff; mid = #ff8800; }', 'vfx.syntax'],
] as const) {
  assert.throws(
    () =>
      parseVfxSource(
        `ashfox 1\nvfx bad_pal { duration = 0.6s; fps = 30; loop = once; ${palLine} element arc : slash_arc { time = 0s..0.4s; radius = 6u..14u; } }`,
        'bad_pal.ashfox',
      ),
    (err: unknown) => err instanceof VfxInputError && err.detail.code === code,
  );
}
const singleVfx = (path: string, source: string) =>
  compileDirectoryVfx(new Map([[path, { path, source }]]), path);
const localDesignVfx = singleVfx(
  'vfx/local_design.ashfox',
  `ashfox 1\nvfx local_design { export design Hot { core: color = #fff7d6; mid: color = #ff8a24; edge: color = #b8250e; smoke: color = #3d2824; } duration = 0.6s; fps = 30; loop = once; palette = Hot; element arc : slash_arc { ${SLASH} } element halo : ring { ${HALO} } }`,
);
assert.deepEqual(
  [localDesignVfx.recipe.palette.core, localDesignVfx.recipe.palette.smoke],
  ['#fff7d6', '#3d2824'],
);
assert.throws(
  () =>
    singleVfx(
      'vfx/bad.ashfox',
      'ashfox 1\nvfx bad { export design NotPal { x: number = 1; } duration = 0.6s; fps = 30; loop = once; palette = NotPal; element arc : slash_arc { time = 0.05s..0.4s; radius = 6u..14u; } }',
    ),
  (err: unknown) => err instanceof VfxInputError && err.detail.code === 'vfx.palette',
);

// Duplicate params, prototype keys and duplicate exported declarations.
const palBody = 'core = #fff7d6; mid = #ff8a24; edge = #b8250e; smoke = #3d2824;';
for (const [src, expected, actual, line] of [
  [
    'ashfox 1\nmodule m {\n  params {\n    radius = 6u;\n    radius = 8u;\n  }\n}',
    'unique key',
    'radius',
    5,
  ],
  [
    'ashfox 1\nmodule m {\n  params {\n    radius = 6u;\n  }\n  params {\n    radius = 8u;\n  }\n}',
    'unique key',
    'radius',
    7,
  ],
  [
    'ashfox 1\nmodule m {\n  params { constructor = 1; }\n  params { constructor = 2; }\n}',
    'unique key',
    'constructor',
    4,
  ],
  [
    `ashfox 1\nmodule m {\n  export resource fire : palette { ${palBody} }\n  export resource fire : palette { ${palBody} }\n}`,
    'unique palette name',
    'fire',
    4,
  ],
  [
    `ashfox 1\nmodule m {\n  export resource fire : palette { ${palBody} }\n  export resource fire : palette { core = Theme.core; mid = #ff9900; edge = #990000; smoke = #222222; }\n}`,
    'unique palette name',
    'fire',
    4,
  ],
  [
    'ashfox 1\nmodule m {\n  export resource fire : palette {\n    core = Theme.core;\n    core = Theme.mid;\n    mid = #ff9900; edge = #990000; smoke = #222222;\n  }\n}',
    'unique key',
    'core',
    5,
  ],
  [
    'ashfox 1\nmodule m {\n  export element slash : slash_arc { time = 0s..0.4s; radius = 6u..14u; }\n  export element slash : ring { time = 0s..0.4s; radius = 2u..8u; }\n}',
    'unique exported element name',
    'slash',
    4,
  ],
  [
    'ashfox 1\nmodule m {\n  export emitter sparks : voxel_burst { count = 8; }\n  export emitter sparks : voxel_burst { count = 16; }\n}',
    'unique exported emitter name',
    'sparks',
    4,
  ],
  [
    'ashfox 1\nmodule m {\n  export recipe burst { duration = 0.5s; }\n  export recipe burst { duration = 0.8s; }\n}',
    'unique exported recipe name',
    'burst',
    4,
  ],
  ...(
    [
      ['duration', '0.6s', '1s'],
      ['palette', 'fire', 'frost'],
      ['fps', '30', '30'],
      ['loop', 'once', 'loop'],
    ] as const
  ).map(
    ([key, a, b]) =>
      [
        `ashfox 1\nmodule bad {\n  export recipe burst {\n    ${key} = ${a};\n    element ring : ring { radius = 2u..8u; }\n    ${key} = ${b};\n  }\n}`,
        'unique key',
        key,
        6,
      ] as const,
  ),
] as const) {
  assert.throws(
    () => parseVfxSource(src, 'dup_vfx.ashfox'),
    (err: unknown) =>
      err instanceof VfxInputError &&
      err.detail.code === 'vfx.syntax' &&
      err.detail.expected === expected &&
      err.detail.actual.split(' ')[0] === actual &&
      err.detail.span?.start.line === line,
  );
}

const validUnit = parseVfxSource(
  `ashfox 1\nmodule distinct_vfx {\n  params { radius = 6u; constructor = 1; }\n  params { speed = 4; }\n  export resource shared : palette { ${palBody} }\n  export resource frost : palette { ${palBody} }\n  export element shared : slash_arc { time = 0s..0.4s; radius = 6u..14u; }\n  export element ring_fx : ring { time = 0s..0.4s; radius = 2u..8u; }\n  export emitter shared : voxel_burst { count = 8; }\n  export emitter dust : voxel_burst { count = 12; }\n  export recipe shared { duration = 0.5s; }\n  export recipe secondary { duration = 0.8s; }\n}`,
  'distinct_vfx.ashfox',
);
assert.deepEqual(
  [
    validUnit.params,
    validUnit.palettes,
    validUnit.elementBlocks,
    validUnit.emitterBlocks,
    validUnit.recipeBlocks,
  ].map((o) => Object.keys(o).sort()),
  [
    ['constructor', 'radius', 'speed'],
    ['frost', 'shared'],
    ['ring_fx', 'shared'],
    ['dust', 'shared'],
    ['secondary', 'shared'],
  ],
);

const loopClip = (window: string, alpha: string) =>
  compileWith(
    `duration = 0.6s; fps = 30; loop = loop; ${pal}\n    element h : lib.halo { time = 0.1s..0.5s; alpha = 0 -> 1 -> 0; }\n    element a : lib.arc { time = ${window}; scale = 1 -> 1; alpha = ${alpha}; }`,
  );
for (const w of ['0.05s..0.4s', '0.2s..0.55s']) assert.doesNotThrow(() => loopClip(w, '1 -> 0'));
for (const w of ['0s..0.4s', '0.2s..0.6s']) {
  assert.throws(
    () => loopClip(w, '1 -> 1'),
    (e: unknown) => e instanceof VfxInputError && e.detail.code === 'vfx.audit',
  );
}
assert.doesNotThrow(() => loopClip('0s..0.6s', '1 -> 1'));

console.log('vfx key schema tests ok');
