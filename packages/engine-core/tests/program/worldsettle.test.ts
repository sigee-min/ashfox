import assert from 'node:assert/strict';
import { validateEntryImports } from '../../src/project/world/validate';
import { livestockEntries, livestockImports } from '../support/livestock';
import { compileDirectoryWorkspace } from '../../src';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { rollWorldEncounter } from '../../src/sdk/encounterRoll';
import { generateRuntimeSdk } from '../../src/sdk';
import { testPropWorkspace } from '../support/propbundle';
import { loadStdLibsCached } from '../support/showcasecache';
import { VILLAGE_TREE_IMPORTS, compileTestWorld } from '../support/world';

// Regression (#R4-12/#R4-19/#R4-13/#R4-20/#R4-21): settlement footprints were hand-typed boxes
// never checked against the structure, rotated by facing, or tested for overlap; roads routed
// to the settlement centre through buildings; off-map coordinates compiled silently; and each
// runtime SDK rolled encounters with its own RNG and count rule.

const failsWith = (code: string, pointer?: string) => (error: unknown) => {
  if (!(error instanceof WorldInputError) || error.detail.code !== code) return false;
  if (pointer === undefined) return true;
  const loc = error.diagnostics[0]?.location;
  return loc !== undefined && `line:${loc.line}:${loc.column}` === pointer;
};

const world = (
  body: string,
  imports = 'import "../structures/hall.ashfox" as hall;',
  trees = VILLAGE_TREE_IMPORTS,
): string =>
  `ashfox 1
world settle_probe {
  ${imports}
${trees}
  terrain { size = 128u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 60; elevation = 30; climate = temperate; blend = 12; }
${body}
}`;

const bodyLine = world('').split('\n').length - 1;

// Imports are structure sources consumed by `buildings`; footprints are never authored.
assert.throws(
  () =>
    parseWorldSource(
      world(
        'settlement s { at = (0, 0); radius = 10; buildings { use a : hal { offset = (0, 0, 0); } } }',
      ),
      'w.ashfox',
    ),
  failsWith('world.import'),
  'a building naming no import fails',
);
assert.throws(
  () => {
    const unit = parseWorldSource(world('settlement s { at = (0, 0); radius = 10; }'), 'w.ashfox');
    // Only resolved records identify stamp imports. The unreferenced hall must still fail.
    validateEntryImports(unit.entryImports, unit, 'w.ashfox', new Set());
  },
  failsWith('world.import', 'line:3:3'),
  'an import no building consumes fails',
);
assert.throws(
  () =>
    parseWorldSource(
      world(
        'settlement s { at = (0, 0); radius = 10; buildings { use a : hall { offset = (0, 0, 0); footprint = (8, 8); } } }',
      ),
      'w.ashfox',
    ),
  failsWith('world.syntax'),
  'a hand-typed footprint is rejected',
);

// The footprint is the structure size, oriented by facing, and every consumer shares the test.
const hallUnit = parseWorldSource(
  world(
    'settlement s { at = (0, 0); radius = 10; buildings { use a : hall { offset = (0, 0, 0); facing = east; } } }',
  ),
  'w.ashfox',
);
const eastHall = compileTestWorld(hallUnit);
const hallGrid = eastHall.structures!.hall!.grid!;
assert.deepEqual(hallGrid.size, [12, 6, 4]);
assert.ok(hallGrid.voxels.some((v) => v > 0));
const repeat = compileTestWorld(hallUnit);
assert.deepEqual(repeat.structures!.hall!.grid!.voxels, hallGrid.voxels);
assert.deepEqual(repeat.settlements, eastHall.settlements);
assert.throws(
  () =>
    compileTestWorld({
      ...hallUnit,
      entryImports: hallUnit.entryImports.map((i) =>
        i.alias === 'hall' ? { ...i, path: '../structures/missing.ashfox' } : i,
      ),
    }),
  failsWith('world.import'),
);
const placed = eastHall.settlements[0]!.placements[0]!;
assert.deepEqual(placed.footprint, [12, 4]);
assert.equal(placed.structure, 'hall');
const [px, , pz] = placed.position;
// Facing east turns the 12 m local width onto world z.
assert.equal(isPointInPlacement(placed, px, pz + 5), true);
assert.equal(isPointInPlacement(placed, px + 5, pz), false);
assert.ok(
  eastHall.zones.every((z) => z.spawnPoints.every((p) => !isPointInPlacement(placed, p[0], p[2]))),
);

// Overlapping placements are a layout diagnostic, not shared walls.
assert.throws(
  () =>
    compileTestWorld(
      parseWorldSource(
        world(`settlement s {
    at = (0, 0); radius = 14;
    buildings {
      use a : hall { offset = (0, 0, 0); }
      use b : hall { offset = (6, 0, 1); }
    }
  }`),
        'w.ashfox',
      ),
    ),
  failsWith('world.layout', `line:${bodyLine + 4}:7`),
);

// Roads end at the settlement pad edge and never cross a structure footprint.
const roadWorld = compileTestWorld(
  parseWorldSource(
    world(`settlement town {
    at = (-30, 0); radius = 10; flatten { blend = 6; }
    buildings {
      use west : hall { offset = (0, 0, -3); }
      use east : hall { offset = (0, 0, 3); }
    }
  }
  road high { from = town; to = (40, 0); width = 4; max_slope = 0.4; surface = dirt; }`),
    'w.ashfox',
  ),
);
const town = roadWorld.settlements[0]!;
const road = roadWorld.roads[0]!;
const first = road.points[0]!;
assert.ok(
  town.gates?.some((g) => Math.hypot(first[0] - g.position[0], first[2] - g.position[2]) <= 1.5),
  'road starts at a settlement Gate Portal',
);
for (const p of road.points) {
  for (const b of town.placements) {
    assert.equal(isPointInPlacement(b, p[0], p[2]), false, `road point inside ${b.alias}`);
  }
}

// Every authored coordinate is bounds-checked with its own span.
assert.throws(
  () => parseWorldSource(world('poi lost { asset = crate; at = (300, 0); }', ''), 'w.ashfox'),
  failsWith('world.bounds', `line:${bodyLine}:1`),
);
assert.throws(
  () =>
    compileTestWorld(
      parseWorldSource(
        world(
          'settlement edge { at = (60, 0); radius = 6; buildings { use a : hall { offset = (2, 0, 0); facing = east; } } }',
        ),
        'w.ashfox',
      ),
    ),
  failsWith('world.bounds'),
  'a footprint corner past the map edge fails',
);
const inBounds = compileTestWorld(
  parseWorldSource(world('poi crate_a { asset = crate; at = (63.5, -63.5); }', ''), 'w.ashfox'),
);
const poiChunks = buildWorldGltfBundle(inBounds).chunks.filter((c) => c.meta.poiCount > 0);
assert.equal(poiChunks.length, 1, 'an in-bounds edge POI lands in exactly one chunk');

// Directory compile resolves the import to the structure's id and declared size.
const props = testPropWorkspace(livestockEntries.map((e) => e.name));
const wsCfg = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'settle_ws',
  packages: [
    ...props.packages,
    {
      name: 'settle_ws',
      root: 'assets/worlds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'settle_probe', path: 'settle_probe.ashfox' }],
        modules: [],
      },
    },
    {
      name: 'structures',
      root: 'assets/structures',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'long_hall', path: 'hall.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const compiled = compileDirectoryWorkspace(
  wsCfg,
  [
    ...props.files,
    {
      path: 'assets/structures/hall.ashfox',
      source:
        'ashfox 1\nstructure long_hall {\n  size = (12b, 6b, 4b);\n' +
        '  palette { stone = stone_bricks; }\n' +
        '  box { from = (0b, 0b, 0b); to = (11b, 0b, 3b); block = stone; }\n}\n',
    },

    {
      path: 'assets/worlds/settle_probe.ashfox',
      source: world(
        'settlement s { at = (0, 0); radius = 10; dressing = low; buildings { use a : hall { offset = (0, 0, 0); facing = west; } } }',
        undefined,
        livestockImports,
      ),
    },
  ],
  loadStdLibsCached(),
);
assert.equal(compiled.ok, true, JSON.stringify(compiled.ok ? '' : compiled.diagnostics));
if (compiled.ok) {
  const product = compiled.products.find((p) => p.kind === 'world');
  assert.ok(product && product.kind === 'world');
  assert.ok(product.world.models?.has('village_lantern'), 'publish models loaded during dressing');
  const p = product.world.settlements[0]!.placements[0]!;
  assert.equal(p.structure, 'long_hall', 'the runtime instantiates the compiled structure id');
  assert.deepEqual(p.footprint, [12, 4]);
}

// One encounter roll: deterministic, bounded, and the Godot/Unity helpers use the same stream.
const zone = {
  name: 'z',
  spawnPoints: [
    [0, 1, 0],
    [4, 1, 4],
    [8, 1, 8],
  ] as const,
  encounter: {
    maxActive: 3,
    entries: [
      { model: 'wolf', weight: 0.3, countMin: 1, countMax: 5, time: 'any' },
      { model: 'bear', weight: 0.7, countMin: 2, countMax: 2, time: 'night', crowd: 6 },
    ],
  },
};
for (let seed = -50; seed < 200; seed += 1) {
  const a = rollWorldEncounter(zone, seed, 'any');
  assert.deepEqual(a, rollWorldEncounter(zone, seed, 'any'));
  assert.ok(a && a.count >= 1 && a.count <= 3);
  if (a?.model === 'bear') assert.equal(a.count, 3, 'crowd overrides count, capped by maxActive');
}
assert.equal(
  rollWorldEncounter(zone, 1, 'day')?.model,
  'wolf',
  'time filter removes night entries',
);
const gd = generateRuntimeSdk('godot').find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
const cs = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
for (const text of [gd, cs]) {
  assert.match(text, /(?:2654435769|0x9E3779B9)/i);
  assert.match(text, /=\s*13\b/);
  assert.match(text, /=\s*17\b/);
  assert.match(text, /=\s*5\b/);
  assert.match(text, /<<\s*(?:13|ASHFOX_ENCOUNTER_XA|AshfoxSdkTuning\.EncounterXa)/);
  assert.doesNotMatch(text, /RandomNumberGenerator|System\.Random/);
}
