import assert from 'node:assert/strict';
import { parseHooksSource } from '../../src/hooks/parse';
import { parseStructureSource, parseVfxSource, parseWorldSource, WorldInputError } from '../../src';
import { validateAssetDeclarations } from '../../src/project/directory/declarations';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseSpriteSource } from '../../src/project/sprite/source';

const failWorldSyntax = (err: unknown): boolean =>
  err instanceof WorldInputError && err.detail.code === 'world.syntax';

const wrapWorld = (body: string, extraImports = ''): string => `ashfox 1
world hardcut_probe {
  ${extraImports}
  terrain { size = 128u; chunk_size = 64u; seed = 3; }
  region core { landform = continent; at = (0, 0); radius = 60; elevation = 32; climate = temperate; }
  ${body}
}`;

const HALL_IMPORT = 'import "./hall.ashfox" as hall;';

// 1. World top-level legacy scalars (landform, climate, elevation) are rejected.
for (const legacyLine of ['landform = basin;', 'climate = tundra;', 'elevation = 40;']) {
  assert.throws(
    () => parseWorldSource(wrapWorld(legacyLine), 'w.ashfox'),
    failWorldSyntax,
    `legacy top-level "${legacyLine}" must fail`,
  );
}

// 2. World top-level legacy `place` statement is rejected (use `poi`).
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld('place lantern as gate_lantern { at = (4, 4); facing = east; }'),
      'w.ashfox',
    ),
  failWorldSyntax,
  'legacy top-level place must fail',
);

// 3. World settlement legacy `place` and duplicate root `elevation` are rejected.
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld(
        'settlement s { at = (0, 0); radius = 12; place hall as a { offset = (0, 0, 0); } }',
        HALL_IMPORT,
      ),
      'w.ashfox',
    ),
  failWorldSyntax,
  'legacy settlement place must fail',
);
assert.throws(
  () =>
    parseWorldSource(
      wrapWorld('settlement s { at = (0, 0); radius = 12; elevation = 24; }'),
      'w.ashfox',
    ),
  failWorldSyntax,
  'duplicate root settlement elevation must fail',
);
const validFlatten = parseWorldSource(
  wrapWorld('settlement s { at = (0, 0); radius = 12; flatten { blend = 8; elevation = 24; } }'),
  'w.ashfox',
);
assert.equal(validFlatten.settlements[0]!.flatten.elevation, 24);

// 4. World `buildings { ... }` rejects all 6 legacy headers and accepts only canonical syntax.
for (const badEntry of [
  'place hall;',
  'place hall main;',
  'place hall as main;',
  'place hall {}',
  'hall main;',
  'hall main { facing = east; }',
]) {
  assert.throws(
    () =>
      parseWorldSource(
        wrapWorld(`settlement s { at = (0, 0); buildings { ${badEntry} } }`, HALL_IMPORT),
        'w.ashfox',
      ),
    failWorldSyntax,
    `legacy buildings entry "${badEntry}" must fail`,
  );
}

const canonicalBuildings = parseWorldSource(
  wrapWorld(
    `settlement s {
      at = (0, 0);
      buildings {
        hall;
        hall as east_hall;
        hall { facing = east; }
        use offset_hall : hall { offset = (12, 0, 0); facing = west; }
      }
    }`,
    HALL_IMPORT,
  ),
  'w.ashfox',
);
assert.deepEqual(
  canonicalBuildings.settlements[0]!.buildings.map((b) => [b.structure, b.alias, b.facingDeg]),
  [
    ['hall', 'hall', undefined],
    ['hall', 'east_hall', undefined],
    ['hall', 'hall_2', 90],
    ['hall', 'offset_hall', 270],
  ],
);

// Explicit-only `buildings { ... }` preserves canonical village defaults (`plaza_ring` / `well`).
const explicitOnlyBuildings = parseWorldSource(
  wrapWorld(
    'settlement s { at = (0, 0); buildings { use a : hall { at = (0, 0); } } }',
    HALL_IMPORT,
  ),
  'w.ashfox',
);
assert.deepEqual(explicitOnlyBuildings.settlements[0]!.village, {
  plan: 'plaza_ring',
  center: 'well',
});

// 5. Consolidated `outputs` declarations across all domains (preserving java_block attributes).
const modelBlockOutputs = parseAssetSource(
  `ashfox 1
model marker {
  outputs {
    glb;
    java_block namespace = "demo" path = "props/marker";
  }
  settings { density = 16; forward = north; profile = prop; }
}`,
  'marker.ashfox',
);
assert.equal(modelBlockOutputs.diagnostics.length, 0);
assert.equal(modelBlockOutputs.unit?.kind, 'asset');
const validatedModelBlock = validateAssetDeclarations(
  'model',
  modelBlockOutputs.unit.outputs,
  [],
  'marker.ashfox',
);
assert.deepEqual(validatedModelBlock.outputs, [
  { format: 'glb' },
  { format: 'java_block', namespace: 'demo', modelPath: 'props/marker' },
]);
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

const modelListOutputs = parseAssetSource(
  `ashfox 1
model marker {
  outputs = [glb, bedrock];
  settings { density = 16; forward = north; profile = prop; }
}`,
  'marker.ashfox',
);
assert.equal(modelListOutputs.diagnostics.length, 0);
assert.equal(modelListOutputs.unit?.kind, 'asset');
assert.deepEqual(
  modelListOutputs.unit.outputs.map((o) => o.format),
  ['glb', 'bedrock'],
);

assert.deepEqual(
  parseWorldSource(wrapWorld('outputs = [glb];'), 'w.ashfox').outputs.map((o) => o.format),
  ['glb'],
);
assert.deepEqual(parseWorldSource(wrapWorld('outputs { glb; }'), 'w.ashfox').outputs, [
  { format: 'glb', attributes: {} },
]);

const spriteOut = parseSpriteSource(
  `ashfox 1
sprite icon {
  outputs = [png];
  profile = item;
  canvas = (16px, 16px);
}`,
  'icon.ashfox',
);
assert.deepEqual(spriteOut.outputs, [{ format: 'png', attributes: {} }]);

const vfxOut = parseVfxSource(
  `ashfox 1
vfx spark {
  outputs = [glb];
  duration = 0.5s;
  fps = 30;
  loop = once;
  palette P { core = #ffffff; mid = #ffaa00; edge = #882200; smoke = #222222; }
  element r : ring { at = 0s..0.4s; blend = additive; radius = 1u..4u; segments = 12; }
}`,
  'spark.ashfox',
);
assert.deepEqual(vfxOut.outputs, [{ format: 'glb', attributes: {} }]);

// 6. Structure legacy `glass_color` alias is rejected; `stained_glass_color` is accepted.
const structWithGlass = (key: string): string => `ashfox 1
structure chapel {
  size = (9b, 7b, 9b);
  palette { wall = stone_bricks; glass = glass_pane; }
  floor ground {
    y = 0b;
    height = 5b;
    room nave { from = (1b, 1b); size = (7b, 7b); kind = hall; floor = wall; wall = wall; ceiling = wall; }
    facade nave.south {
      window { at = center; width = 1b; height = 2b; glass = glass; ${key} = "#4488cc"; }
    }
  }
}`;
assert.throws(
  () => parseStructureSource(structWithGlass('glass_color'), 'chapel.ashfox'),
  /glass_color|stained_glass_color/,
  'legacy glass_color alias must be rejected',
);
const validStained = parseStructureSource(structWithGlass('stained_glass_color'), 'chapel.ashfox');
assert.equal(validStained.kind, 'structure');

// 7. Structure interior legacy `dna = { ... };` map assignment is rejected; `dna { ... }` block is accepted.
const structWithDna = (dnaLine: string): string => `ashfox 1
structure hall {
  size = (9b, 6b, 9b);
  palette { wall = oak_planks; }
  floor f {
    y = 0b;
    height = 4b;
    room main {
      from = (1b, 1b);
      size = (7b, 7b);
      floor = wall;
      wall = wall;
      interior {
        ${dnaLine}
      }
    }
  }
}`;
assert.throws(
  () => parseStructureSource(structWithDna('dna = { arch = rustic; };'), 'hall.ashfox'),
  /interior block|dna/,
  'legacy dna = { ... } map assignment must be rejected',
);
const validDna = parseStructureSource(structWithDna('dna { arch = rustic; }'), 'hall.ashfox');
const firstFloor = validDna.ops[0];
assert.equal(firstFloor?.op, 'floor');
assert.equal(firstFloor?.ops[0]?.op, 'room');
assert.equal(firstFloor?.ops[0]?.interior?.room, 'main');

// 8. Compound top-level kind and compound_place op are rejected (#29, #30).
assert.throws(
  () =>
    parseStructureSource(
      'ashfox 1\ncompound hamlet {\n  size = (10b, 6b, 10b);\n  palette { w = stone_bricks; }\n  set { at = (0b, 0b, 0b); block = w; }\n}',
      'hamlet.ashfox',
    ),
  /structure|module/,
);
assert.equal(
  parseHooksSource(
    'ashfox 1\ncompound hamlet {\n  anchor a : std.entry { at = (0, 0, 0); }\n}',
    'h.ashfox',
  ).ok,
  false,
);
assert.throws(
  () =>
    parseStructureSource(
      'ashfox 1\nstructure hamlet {\n  import "./hut.ashfox" as hut;\n  size = (10b, 6b, 10b);\n  compound_place hut { at = (0b, 0b, 0b); rotate = 0; }\n}',
      'hamlet.ashfox',
    ),
  /compound_place/,
);

// 9. Legacy structure `layer` op and standalone `interior` / `room = ...` are rejected (#31, #32).
assert.throws(
  () =>
    parseStructureSource(
      'ashfox 1\nstructure h {\n  size = (5b, 5b, 5b);\n  palette { w = stone_bricks; }\n  layer { y = 0b; origin = (0b, 0b); rows = ["w"]; map { w = w; } }\n}',
      'h.ashfox',
    ),
  /layer/,
);
assert.throws(
  () =>
    parseStructureSource(
      'ashfox 1\nstructure h {\n  size = (9b, 6b, 9b);\n  interior main { dna { arch = rustic; } }\n}',
      'h.ashfox',
    ),
  /interior/,
);
assert.throws(
  () =>
    parseStructureSource(
      structWithDna('room = "main";\n        dna { arch = rustic; }'),
      'h.ashfox',
    ),
  /interior block|assign/,
);

// 10. Duplicate interior strip_light authority in `lighting` is rejected; `architecture` is canonical (#33).
assert.throws(
  () =>
    parseStructureSource(
      structWithDna(
        'dna { arch = scifi; }\n        lighting { kind = strip_light; color = "#4ce8ff"; }',
      ),
      'h.ashfox',
    ),
  /contact_ao_strength|kind/,
);
const validStrip = parseStructureSource(
  structWithDna(
    'dna { arch = scifi; }\n        architecture { molding = strip_light; strip_light_color = "#4ce8ff"; }\n        lighting { contact_ao_strength = 0.4; }',
  ),
  'h.ashfox',
);
assert.equal(validStrip.kind, 'structure');

// 11. Dead surface `slot` and `surface contract` `atlas` sub-block are rejected (#34, #35).
const slotContract = parseAssetSource(
  'ashfox 1\nmodule m {\n  export resource S : surface_contract {\n    slot tint: unit;\n    material = opaque;\n  }\n}',
  'm.ashfox',
);
assert.ok(slotContract.diagnostics.length > 0, 'surface contract slot must be rejected');
const atlasContract = parseAssetSource(
  'ashfox 1\nmodule m {\n  export resource S : surface_contract {\n    atlas { width = 16px; height = 16px; }\n    material = opaque;\n  }\n}',
  'm.ashfox',
);
assert.ok(atlasContract.diagnostics.length > 0, 'surface contract atlas block must be rejected');

// 12. Only target blocks can override a hook.
const mcAssign = parseHooksSource(
  'ashfox 1\nstructure s {\n  target chest_a { minecraft = "minecraft:chest[facing=south]"; }\n}',
  's.ashfox',
  { allowHostStatements: true },
);
assert.equal(mcAssign.ok, true);
for (const legacyMc of [
  'mc_block chest_a = "minecraft:chest";',
  'anchor chest_a : std.entry { mc_block = "minecraft:chest"; }',
  'target chest_a { minecraft = 123; }',
  'target chest_a { minecraft = "minecraft:chest"; minecraft = "minecraft:stone"; }',
  'mc_block chest_a { state = "minecraft:chest"; }',
  'mc_block chest_a { block = "minecraft:chest"; }',
]) {
  const res = parseHooksSource(`ashfox 1\nstructure s {\n  ${legacyMc}\n}`, 's.ashfox', {
    allowHostStatements: true,
  });
  assert.equal(res.ok, false, `legacy "${legacyMc}" must be rejected`);
}

// 13. Top-level `damage_state` grammar in models is rejected (#38).
const dsRes = parseAssetSource(
  'ashfox 1\nmodel crate {\n  damage_state { state = damaged; }\n}',
  'crate.ashfox',
);
assert.ok(dsRes.diagnostics.length > 0, 'top-level damage_state block must be rejected');

// 14. Custom model palette `asset(alias)` requires explicit Minecraft fallback state (#45).
assert.throws(
  () =>
    parseStructureSource(
      'ashfox 1\nstructure s {\n  import "./prop.ashfox" as prop;\n  size = (5b, 5b, 5b);\n  palette { p = asset(prop); }\n  set { at = (1b, 1b, 1b); block = p; }\n}',
      's.ashfox',
    ),
  /explicit fallback blockstate/,
);

console.log('dsl hard-cut parser tests ok');
