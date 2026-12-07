import assert from 'node:assert/strict';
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
        hall as offset_hall { offset = (12, 0, 0); facing = west; }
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
  wrapWorld('settlement s { at = (0, 0); buildings { hall as a { at = (0, 0); } } }', HALL_IMPORT),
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
    glb encoding = optimized;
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
  { format: 'glb', encoding: 'optimized' },
  { format: 'java_block', namespace: 'demo', modelPath: 'props/marker' },
]);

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
assert.deepEqual(
  parseWorldSource(wrapWorld('outputs { glb encoding = optimized; }'), 'w.ashfox').outputs,
  [{ format: 'glb', attributes: { encoding: 'optimized' } }],
);

const spriteOut = parseSpriteSource(
  `ashfox 1
sprite icon {
  outputs = [png];
  profile = item;
  canvas = (16px, 16px);
  palette {}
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
  palette { wall = "minecraft:stone_bricks"; glass = "minecraft:glass_pane"; }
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
  palette { wall = "minecraft:oak_planks"; }
  interior main {
    ${dnaLine}
  }
}`;
assert.throws(
  () => parseStructureSource(structWithDna('dna = { arch = rustic; };'), 'hall.ashfox'),
  /room assignment|dna/,
  'legacy dna = { ... } map assignment must be rejected',
);
const validDna = parseStructureSource(structWithDna('dna { arch = rustic; }'), 'hall.ashfox');
assert.equal(validDna.ops[0]?.op, 'interior');

console.log('dsl hard-cut parser tests ok');
