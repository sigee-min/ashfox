import assert from 'node:assert/strict';
import { parseStructureSource, parseVfxSource, parseWorldSource, WorldInputError } from '../../src';
import { parseHooksSource } from '../../src/hooks/parse';
import { validateAssetDeclarations } from '../../src/project/directory/declarations';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseSpriteSource } from '../../src/project/sprite/source';

const failWorldSyntax = (err: unknown): boolean =>
  err instanceof WorldInputError && err.detail.code === 'world.syntax';
const wrapWorld = (body: string, extraImports = '') =>
  `ashfox 1\nworld hardcut_probe { ${extraImports} terrain { size = 128u; chunk_size = 64u; seed = 3; } region core { landform = continent; at = (0, 0); radius = 60; elevation = 32; climate = temperate; } ${body} }`;
const HALL_IMPORT = 'import "./hall.ashfox" as hall;';

// 1. World legacy scalars, top-level/settlement place, root elevation & legacy buildings headers rejected.
for (const [body, imp] of [
  ['landform = basin;', ''],
  ['climate = tundra;', ''],
  ['elevation = 40;', ''],
  ['place lantern as gate_lantern { at = (4, 4); facing = east; }', ''],
  [
    'settlement s { at = (0, 0); radius = 12; place hall as a { offset = (0, 0, 0); } }',
    HALL_IMPORT,
  ],
  ['settlement s { at = (0, 0); radius = 12; elevation = 24; }', ''],
  ...[
    'place hall;',
    'place hall main;',
    'place hall as main;',
    'place hall {}',
    'hall main;',
    'hall main { facing = east; }',
  ].map((b) => [`settlement s { at = (0, 0); buildings { ${b} } }`, HALL_IMPORT] as const),
] as const) {
  assert.throws(() => parseWorldSource(wrapWorld(body, imp), 'w.ashfox'), failWorldSyntax, body);
}
assert.equal(
  parseWorldSource(
    wrapWorld('settlement s { at = (0, 0); radius = 12; flatten { blend = 8; elevation = 24; } }'),
    'w.ashfox',
  ).settlements[0]!.flatten.elevation,
  24,
);
assert.deepEqual(
  parseWorldSource(
    wrapWorld(
      'settlement s { at = (0, 0); buildings { hall; hall as east_hall; hall { facing = east; } use offset_hall : hall { offset = (12, 0, 0); facing = west; } } }',
      HALL_IMPORT,
    ),
    'w.ashfox',
  ).settlements[0]!.buildings.map((b) => [b.structure, b.alias, b.facingDeg]),
  [
    ['hall', 'hall', undefined],
    ['hall', 'east_hall', undefined],
    ['hall', 'hall_2', 90],
    ['hall', 'offset_hall', 270],
  ],
);
assert.deepEqual(
  parseWorldSource(
    wrapWorld(
      'settlement s { at = (0, 0); buildings { use a : hall { at = (0, 0); } } }',
      HALL_IMPORT,
    ),
    'w.ashfox',
  ).settlements[0]!.village,
  { plan: 'plaza_ring', center: 'well' },
);

// 2. Consolidated outputs across model, world, sprite, vfx.
const mBlock = parseAssetSource(
  'ashfox 1\nmodel marker { outputs { glb; java_block namespace = "demo" path = "props/marker"; } settings { density = 16; forward = north; profile = prop; } }',
  'marker.ashfox',
);
assert.ok(mBlock.diagnostics.length === 0 && mBlock.unit?.kind === 'asset');
assert.deepEqual(
  validateAssetDeclarations('model', mBlock.unit.outputs, [], 'marker.ashfox').outputs,
  [{ format: 'glb' }, { format: 'java_block', namespace: 'demo', modelPath: 'props/marker' }],
);
assert.throws(
  () =>
    validateAssetDeclarations(
      'model',
      [{ format: 'glb', attributes: { encoding: 'optimized' } }],
      [],
      'marker.ashfox',
    ),
  /Unknown output attribute "encoding"/u,
);
const mList = parseAssetSource(
  'ashfox 1\nmodel marker { outputs = [glb, bedrock]; settings { density = 16; forward = north; profile = prop; } }',
  'marker.ashfox',
);
assert.ok(mList.diagnostics.length === 0 && mList.unit?.kind === 'asset');
assert.deepEqual(
  mList.unit.outputs.map((o) => o.format),
  ['glb', 'bedrock'],
);
assert.deepEqual(
  parseWorldSource(wrapWorld('outputs = [glb];'), 'w.ashfox').outputs.map((o) => o.format),
  ['glb'],
);
assert.deepEqual(parseWorldSource(wrapWorld('outputs { glb; }'), 'w.ashfox').outputs, [
  { format: 'glb', attributes: {} },
]);
assert.deepEqual(
  parseSpriteSource(
    'ashfox 1\nsprite icon { outputs = [png]; profile = item; canvas = (16px, 16px); }',
    'icon.ashfox',
  ).outputs,
  [{ format: 'png', attributes: {} }],
);
assert.deepEqual(
  parseVfxSource(
    'ashfox 1\nvfx spark { outputs = [glb]; duration = 0.5s; fps = 30; loop = once; palette P { core = #ffffff; mid = #ffaa00; edge = #882200; smoke = #222222; } element r : ring { time = 0s..0.4s; blend = additive; radius = 1u..4u; segments = 12; } }',
    'spark.ashfox',
  ).outputs,
  [{ format: 'glb', attributes: {} }],
);

// 3. Structure legacy syntax hard cuts & canonical replacements.
const structWithGlass = (key: string) =>
  `ashfox 1\nstructure chapel { size = (9b, 7b, 9b); palette { wall = stone_bricks; glass = glass_pane; } floor ground { at = 0b; height = 5b; room nave { from = (1b, 1b); size = (7b, 7b); kind = hall; floor = wall; wall = wall; ceiling = wall; } facade nave.south { window { at = center; size = (1b, 2b); glass = glass; ${key} = "#4488cc"; } } } }`;
const structWithDna = (dna: string) =>
  `ashfox 1\nstructure hall { size = (9b, 6b, 9b); palette { wall = oak_planks; } floor f { at = 0b; height = 4b; room main { from = (1b, 1b); size = (7b, 7b); floor = wall; wall = wall; interior { ${dna} } } } }`;

for (const [src, rx] of [
  [structWithGlass('glass_color'), /glass_color|stained_glass_color/],
  [structWithDna('dna = { arch = rustic; };'), /interior block|dna/],
  [
    'ashfox 1\ncompound hamlet { size = (10b, 6b, 10b); palette { w = stone_bricks; } set { at = (0b, 0b, 0b); block = w; } }',
    /structure|module/,
  ],
  [
    'ashfox 1\nstructure hamlet { import "./hut.ashfox" as hut; size = (10b, 6b, 10b); compound_place hut { at = (0b, 0b, 0b); rotate = 0; } }',
    /compound_place/,
  ],
  [
    'ashfox 1\nstructure h { size = (5b, 5b, 5b); palette { w = stone_bricks; } layer { at = 0b; at = (0b, 0b); rows = ["w"]; map { w = w; } } }',
    /layer/,
  ],
  [
    'ashfox 1\nstructure h { size = (9b, 6b, 9b); interior main { dna { arch = rustic; } } }',
    /interior/,
  ],
  [structWithDna('room = "main"; dna { arch = rustic; }'), /interior block|assign/],
  [
    structWithDna('dna { arch = scifi; } lighting { kind = strip_light; color = "#4ce8ff"; }'),
    /contact_ao_strength|kind/,
  ],
  [
    'ashfox 1\nstructure s { import "./prop.ashfox" as prop; size = (5b, 5b, 5b); palette { p = asset(prop); } set { at = (1b, 1b, 1b); block = p; } }',
    /explicit fallback blockstate/,
  ],
] as const) {
  assert.throws(() => parseStructureSource(src, 'h.ashfox'), rx, src.slice(0, 60));
}
assert.equal(
  parseStructureSource(structWithGlass('stained_glass_color'), 'chapel.ashfox').kind,
  'structure',
);
const validDna = parseStructureSource(structWithDna('dna { arch = rustic; }'), 'hall.ashfox');
assert.ok(
  validDna.ops[0]?.op === 'floor' &&
    validDna.ops[0].ops[0]?.op === 'room' &&
    validDna.ops[0].ops[0].interior?.room === 'main',
);
assert.equal(
  parseStructureSource(
    structWithDna(
      'dna { arch = scifi; } architecture { molding = strip_light; strip_light_color = "#4ce8ff"; } lighting { contact_ao_strength = 0.4; }',
    ),
    'h.ashfox',
  ).kind,
  'structure',
);

// 4. Asset & hooks hard cuts (surface slot/atlas, damage_state, compound, mc_block).
for (const src of [
  'ashfox 1\nmodule m { export resource S : surface_contract { slot tint: unit; material = opaque; } }',
  'ashfox 1\nmodule m { export resource S : surface_contract { atlas { size = (16px, 16px); } material = opaque; } }',
  'ashfox 1\nmodel crate { damage_state { state = damaged; } }',
]) {
  assert.ok(parseAssetSource(src, 'm.ashfox').diagnostics.length > 0, src);
}
assert.equal(
  parseHooksSource(
    'ashfox 1\ncompound hamlet { anchor a : std.entry { at = (0, 0, 0); } }',
    'h.ashfox',
  ).ok,
  false,
);
assert.equal(
  parseHooksSource(
    'ashfox 1\nstructure s { target chest_a { minecraft = "minecraft:chest[facing=south]"; } }',
    's.ashfox',
    { allowHostStatements: true },
  ).ok,
  true,
);
for (const legacyMc of [
  'mc_block chest_a = "minecraft:chest";',
  'anchor chest_a : std.entry { mc_block = "minecraft:chest"; }',
  'target chest_a { minecraft = 123; }',
  'target chest_a { minecraft = "minecraft:chest"; minecraft = "minecraft:stone"; }',
  'mc_block chest_a { state = "minecraft:chest"; }',
  'mc_block chest_a { block = "minecraft:chest"; }',
]) {
  assert.equal(
    parseHooksSource(`ashfox 1\nstructure s { ${legacyMc} }`, 's.ashfox', {
      allowHostStatements: true,
    }).ok,
    false,
    legacyMc,
  );
}
console.log('dsl hard-cut parser tests ok');
