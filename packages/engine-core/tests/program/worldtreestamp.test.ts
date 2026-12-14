import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { treeSource, naturalSource } from '../support/stamps';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { NATURAL_PROP_META } from '../../src/compiler/world/naturalCatalog';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  TREE_PALETTE_ASSET,
  TREE_SPECIES_IDS,
  TREE_SCALE_TIERS,
  TREE_SPECIES_META,
  classifyTreeAsset,
  pickTreePaletteSpecies,
  resolveTreeAsset,
  treeCrownRadiusM,
} from '../../src/compiler/world/treeCatalog';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { scatterPropRadius } from '../../src/compiler/world/landUse';
import type { WorldSourceUnit } from '../../src/project/world/contract';
const clearanceInputs = (source: WorldSourceUnit) =>
  source.pois.map((p) => ({
    name: p.name,
    asset: p.asset,
    scale: p.scale,
    position: p.at,
    facingDeg: p.facingDeg,
  }));
import { assertTreePoiClearance } from '../../src/compiler/world/treeImports';
import { isBlockStampedAsset } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { treeChunkMarginM } from '../../src/compiler/world/worldTreePlan';
import { planTreeStamp } from '../../src/compiler/world/treeStamp';
import { WORLD_BIOME_IDS } from '../../src/project/world/contract';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { loadStdLibsCached } from '../support/showcasecache';
import { loadTestTreeCatalog } from '../support/trees';
import { ALL_TREE_IMPORTS, compileTestWorld } from '../support/world';
import { compileWithStdLook } from '../support/look';
// 1. TreeSpeciesMeta asset registry: species ids resolve; the retired village aliases do not.
for (const id of TREE_SPECIES_IDS) {
  const meta = TREE_SPECIES_META[id];
  assert.equal(resolveTreeAsset(id), id, `${id} resolves`);
  assert.equal(resolveTreeAsset(`std/${id}`), id, 'pkg prefix');
  assert.equal(treeCrownRadiusM(id), meta.maxSpreadM / 2, `${id} crown radius = spread / 2`);
  assert.equal(scatterPropRadius(id), meta.maxSpreadM / 2, `${id} scatter clearance from meta`);
}
const RETIRED_ALIASES = [
  'apple_tree',
  'birch_tree',
  'grand_linden_tree',
  'grand_oak_tree',
  'oak_tree',
  'pear_tree',
  'pine_tree',
];
for (const alias of RETIRED_ALIASES) {
  assert.equal(resolveTreeAsset(alias), null, `retired village alias ${alias} is not a species`);
  assert.deepEqual(classifyTreeAsset(alias), { kind: 'unknown_tree', id: alias });
  assert.ok(!isBlockStampedAsset(alias), `retired village alias ${alias} stamps nothing`);
}
for (const retired of ['palm_tree', 'dead_tree', 'spruce_tree', 'maple_tree', 'unknown_species']) {
  assert.equal(resolveTreeAsset(retired), null, `${retired} is not a catalog tree`);
}
assert.equal(resolveTreeAsset(TREE_PALETTE_ASSET), null, 'the palette is not one species');
assert.equal(treeCrownRadiusM('granite_boulder'), null);
assert.equal(scatterPropRadius('granite_boulder'), 1.5);
assert.equal(
  treeCrownRadiusM(TREE_PALETTE_ASSET),
  Math.max(...TREE_SPECIES_IDS.map((id) => TREE_SPECIES_META[id].maxSpreadM)) / 2,
  'a palette reserves the widest catalog crown',
);
assert.ok(isBlockStampedAsset('english_oak') && isBlockStampedAsset(TREE_PALETTE_ASSET));
assert.ok(!isBlockStampedAsset('palm_tree'), 'retired procedural tree ids are no longer stamped');
// 2. Biome palette: seeded, weight-proportional, and empty for unhosted biomes or no species.
for (const biome of WORLD_BIOME_IDS) {
  for (const u of [0, 0.25, 0.5, 0.999999]) {
    assert.equal(pickTreePaletteSpecies(biome, [], u, false), null, `empty palette in ${biome}`);
  }
}
assert.equal(pickTreePaletteSpecies('ocean_floor', [...TREE_SPECIES_IDS], 0.5, false), null);
assert.equal(pickTreePaletteSpecies('savanna', ['english_oak', 'scots_pine'], 0.3, false), null);
const forest = ['english_oak', 'scots_pine'] as const;
const counts: Record<string, number> = { english_oak: 0, scots_pine: 0 };
for (let i = 0; i < 300; i += 1) {
  counts[pickTreePaletteSpecies('temperate_forest', forest, i / 300, false)!]! += 1;
}
assert.deepEqual(counts, { english_oak: 200, scots_pine: 100 }, 'weights 1 : 0.5 split exactly');
assert.equal(
  pickTreePaletteSpecies('temperate_forest', forest, -1, false),
  'english_oak',
  'u clamps low',
);
assert.equal(
  pickTreePaletteSpecies('temperate_forest', forest, 7, false),
  'scots_pine',
  'u clamps high',
);
assert.equal(pickTreePaletteSpecies('temperate_forest', forest, 0, true), null);
for (const u of [0, 0.5, 0.99]) {
  assert.equal(
    pickTreePaletteSpecies('temperate_forest', [...forest, 'blossom_maple'], u, true),
    'blossom_maple',
  );
}
// 3. Compiled catalog: designs match TreeSpeciesMeta.variants and every variant stands on its root.
const catalog = loadTestTreeCatalog();
for (const id of TREE_SPECIES_IDS) {
  const variants = catalog[id]!;
  assert.deepEqual(
    variants.map((v) => v.design),
    [...TREE_SPECIES_META[id].variants],
  );
  for (const v of variants) {
    assert.ok(v.trunk.length >= 3, `${id}.${v.design} stands on ground-row bark`);
    assert.ok(v.heightM > 0 && v.heightM <= TREE_SPECIES_META[id].maxHeightM + 1, `${id} height`);
    assert.ok(
      v.cells.some((_, i) => i % 4 === 1 && v.cells[i]! < 0),
      `${id} buries roots`,
    );
  }
}
// 4. Both stamping catalogs enforce identity, dependency closure and declaration order.

const ENTRY = 'assets/worlds/probe.ashfox';
const files = new Map<string, string>();
for (const [spec, source] of loadStdLibsCached()) files.set(`library/${spec}.ashfox`, source);
const resolveImport = (line: string) =>
  resolveWorldStructures(
    testStructureCatalog,
    parseWorldSource(
      `ashfox 1\nworld probe {\n  ${line}\n  terrain { size = 64u; chunk_size = 64u; }\n}\n`,
      ENTRY,
    ),
    ENTRY,
    (p) => files.get(p),
  );
for (const [id, role, name, rel, meta] of [
  [
    'english_oak',
    'tree',
    'catalog species',
    'structures/trees/english_oak.ashfox',
    TREE_SPECIES_META.english_oak,
  ],
  [
    'deadfall',
    'prop',
    'natural family',
    'structures/nature/deadfall.ashfox',
    NATURAL_PROP_META.deadfall,
  ],
] as const) {
  assert.equal(rel, path.posix.join('structures', meta.structureRef + '.ashfox'));
  const source = role === 'tree' ? treeSource(id) : naturalSource(id);
  const line = `import "../${rel}" as ${id};`;
  files.set(`assets/${rel}`, source);
  const ok = resolveImport(line);
  assert.equal(ok.structures.size, 0);
  const variants = id === 'english_oak' ? ok.trees[id] : ok.naturalProps[id];
  assert.deepEqual(
    variants?.map((v) => v.design),
    meta.variants,
  );
  const rejects = (input: string, expected: string, actual: string, file = ENTRY) => {
    files.set(`assets/${rel}`, input);
    assert.throws(
      () => resolveImport(line),
      (err: unknown) => {
        assert.ok(err instanceof WorldInputError);
        assert.equal(err.detail.code, 'world.import');
        assert.equal(err.detail.file, file);
        assert.equal(err.detail.expected, expected);
        assert.equal(err.detail.actual, actual);
        return true;
      },
    );
  };
  const identity = `stamp ${role} structure whose id and import alias name the same ${name}`;
  const header = `structure ${id} {`;
  rejects(source.replace(header, 'structure other {'), identity, `${id} -> other (tags ${role})`);
  rejects(
    source.replace(`traits { tags = [${role}]; }`, 'traits { tags = [chapel]; }'),
    identity,
    `${id} -> ${id} (tags chapel)`,
  );
  rejects(
    source.replace(header, `${header} import "./missing.ashfox" as missing;`),
    'structure dependency',
    './missing.ashfox',
    `assets/${rel}`,
  );
  const [first, second, ...rest] = meta.variants;
  const reordered = source
    .replace(`export design ${first} `, 'export design tmp ')
    .replace(`export design ${second} `, `export design ${first} `)
    .replace('export design tmp ', `export design ${second} `);
  const designs = `${id} designs ${meta.variants.join(', ')}`;
  rejects(reordered, designs, [second, first, ...rest].join(', '));
  rejects(
    source.replace(/}\s*$/, 'export design extra {} }'),
    designs,
    [...meta.variants, 'extra'].join(', '),
  );
  files.set(`assets/${rel}`, source);
}
assert.throws(
  () => resolveImport('import "../structures/trees/english_oak.ashfox" as big_oak;'),
  /consumed by a settlement building/,
  'a tree import must use its species id as the alias',
);

// 5. Scatter palettes: `wild_tree` draws only imported species hosted by the placement biome.
const PALETTE_SRC = `ashfox 1
world palette_probe {
${ALL_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 91; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region wood { landform = continent; at = (0, 0); radius = 120; elevation = 20; climate = temperate; blend = 0; }
  scatter wild { asset = wild_tree; biome = any; density = 0.3; min_spacing = 7; avoid = [settlements]; }
}`;
// Uncatalogued props keep their authored scale. Stamped trees consume the same random draw.
const scaleProbe = (asset: string, scale: number) => {
  const source = PALETTE_SRC.replace(
    'asset = wild_tree;',
    `asset = ${asset}; scale = (${scale}, ${scale});`,
  );
  return compileTestWorld(parseWorldSource(source, 'scale_probe.ashfox')).scatters;
};
const oak = scaleProbe('english_oak', 2);
assert.ok(oak.length > 1);
assert.ok(oak.every((s) => s.scale === 1));
for (const [name, scale] of [
  ['quartz_marker', 0.5],
  ['reed_bundle', 3],
] as const) {
  assert.equal(scatterPropRadius(name), 1.5);
  const probes = scaleProbe(name, scale);
  assert.ok(probes.length > 1 && probes.every((s) => s.scale === scale && s.asset === name));
  assert.deepEqual(
    probes,
    scaleProbe(name, scale),
    'reselection depends on scaled coverage and stays deterministic',
  );
  if (scale < 1) assert.deepEqual(probes[0], { ...oak[0], asset: name, scale });
}
const paletteProd = compileTestWorld(parseWorldSource(PALETTE_SRC, 'palette_probe.ashfox'));
assert.ok(paletteProd.scatters.length >= 10, 'palette places trees');
for (const s of paletteProd.scatters) {
  const speciesId = resolveTreeAsset(s.asset);
  assert.ok(speciesId, `${s.asset} is a concrete species id`);
  assert.ok((TREE_SPECIES_META[speciesId].biomeWeights[s.biome] ?? 0) > 0, 'biome hosts it');
}
assert.ok(new Set(paletteProd.scatters.map((s) => s.asset)).size >= 2, 'a multi-species palette');
const again = compileTestWorld(parseWorldSource(PALETTE_SRC, 'palette_probe.ashfox'));
assert.deepEqual(again.scatters, paletteProd.scatters, 'palette draws are stable across compiles');
assert.throws(
  () => compileWithStdLook(parseWorldSource(PALETTE_SRC, 'palette_probe.ashfox')),
  (err: unknown) => err instanceof WorldInputError && err.detail.code === 'world.import',
  'a palette with no compiled tree catalog is a diagnostic, never an empty placement',
);
const bare = { ...paletteProd, trees: undefined };
// A forest-capable rule must explicitly avoid settlements even when its world has none;
// both an omitted `avoid` clause and a clause lacking `settlements` fail closed.
for (const asset of ['english_oak', 'wild_tree']) {
  for (const [label, replacement, detailRe] of [
    ['omitted avoid', '', /omitted avoid clause/],
    ['empty avoid', 'avoid = [];', /missing settlements avoidance/],
    ['missing settlements', 'avoid = [water];', /missing settlements avoidance/],
  ] as const) {
    const badAvoid = PALETTE_SRC.replace('asset = wild_tree', `asset = ${asset}`).replace(
      'avoid = [settlements];',
      replacement,
    );
    assert.throws(
      () => compileTestWorld(parseWorldSource(badAvoid, 'forest.ashfox')),
      (err: unknown) =>
        err instanceof WorldInputError &&
        err.detail.code === 'world.import' &&
        /scatter wild forest tree asset .*avoid = \[settlements\]/.test(err.message) &&
        detailRe.test(err.message),
      `${asset} with ${label} must fail closed`,
    );
  }
}
// Non-forest rules (direct courtyard species or a courtyard-only palette) keep default avoidance.
const courtyardDirect = PALETTE_SRC.replace('asset = wild_tree', 'asset = orchard_tree').replace(
  'avoid = [settlements];',
  '',
);
assert.ok(
  compileTestWorld(parseWorldSource(courtyardDirect, 'orchard.ashfox')).scatters.length > 0,
);
const courtyardPalette = `ashfox 1
world courtyard_palette {
  import "../structures/trees/orchard_tree.ashfox" as orchard_tree;
  terrain { size = 128u; chunk_size = 64u; seed = 91; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region wood { landform = continent; at = (0, 0); radius = 120; elevation = 20; climate = temperate; blend = 0; }
  scatter wild { asset = wild_tree; biome = any; density = 0.3; min_spacing = 7; }
}`;
assert.ok(
  compileTestWorld(parseWorldSource(courtyardPalette, 'courtyard_palette.ashfox')).scatters.every(
    (s) => s.asset === 'orchard_tree',
  ),
);
const forestSite = PALETTE_SRC.replace('asset = wild_tree', 'asset = english_oak').replace(
  '  scatter wild',
  '  settlement grove { at = (0, 0); radius = 12; safe_zone = 12; }\n  scatter wild',
);
const fixedForest = (x: number): string =>
  forestSite.replace(
    '  scatter wild',
    `  poi old_oak { asset = english_oak; at = (${x + 0.5}, 2.5); }\n  scatter wild`,
  );
// The snapped POI stem is outside the 12m settlement on both sites; its 8.5m crown
// crosses the boundary only on the near one. The same check gates generated scatter.
assert.throws(
  () => compileTestWorld(parseWorldSource(fixedForest(19), 'near.ashfox')),
  (err: unknown) =>
    err instanceof WorldInputError &&
    err.detail.code === 'world.layout' &&
    /poi old_oak forest tree crown outside settlements/.test(err.message),
);
const clearForest = compileTestWorld(parseWorldSource(fixedForest(24), 'clear.ashfox'));
assert.equal(clearForest.pois.find((p) => p.name === 'old_oak')?.asset, 'english_oak');
assert.ok(clearForest.scatters.length > 0, 'forest scatter outside settlements');
for (const s of clearForest.scatters) {
  assert.ok(Math.hypot(s.position[0], s.position[2]) > 12 + treeCrownRadiusM(s.asset)!);
}
const intrudingScatter = {
  ...clearForest,
  scatters: [{ ...clearForest.scatters[0]!, position: [19.5, 20, 0.5] as const }],
};
const gate = evaluateWorldAudit(intrudingScatter).hardGates.find(
  (g) => g.id === 'scatter_avoidance',
);
assert.equal(gate?.passed, false);
assert.match(gate!.message, /forest crown intersects settlement/);

// Complete land-use geometry edges (plaza +1.4m, lane +0.5m, building yard +4.5m, door +1.6m)
// must gate both fixed forest POIs and scatter-audit checks.
const edgeSettlement = {
  ...clearForest.settlements[0]!,
  at: [0, 0] as const,
  radius: 1,
  safeZone: 1,
  placements: [
    {
      settlement: 'grove',
      alias: 'cottage',
      structure: 'thatch_cottage',
      position: [0, 20, -30] as const,
      facingDeg: 0 as const,
      footprint: [4, 4] as const,
      padElevation: 20,
      maxClearanceDelta: 0,
      doorThreshold: [0, -35.5] as const,
    },
  ],
  village: {
    plan: 'plaza_ring' as const,
    center: 'well' as const,
    dressing: 'low' as const,
    plazaCenter: [30.5, -20.5] as const,
    plazaRadius: 3,
    plazaElevation: 20,
    mainAxisDeg: 0,
    lanes: [
      {
        id: 'outer_lane',
        points: [
          [25, 20, 0.5],
          [40, 20, 0.5],
        ] as const,
        width: 4,
      },
    ],
    props: [],
    exclusionMasks: [],
    plinths: [],
    retainingWalls: [],
  },
};
for (const [label, at] of [
  ['classified plaza (+1.4m)', [42.5, -20.5]],
  ['widened lane (+0.5m)', [35.5, 11.5]],
  ['building yard (+4.5m)', [14.5, -30.5]],
  ['door approach (+1.6m)', [0.5, -45.5]],
] as const) {
  const poiSrc = parseWorldSource(
    PALETTE_SRC.replace(
      '  scatter wild',
      `  poi edge_oak { asset = english_oak; at = (${at[0]}, ${at[1]}); }\n  scatter wild`,
    ),
    'edge_poi.ashfox',
  );
  const pois = clearanceInputs(poiSrc);
  assert.throws(
    () =>
      assertTreePoiClearance(
        poiSrc,
        pois,
        [edgeSettlement],
        [],
        clearForest.heightfield,
        'edge_poi.ashfox',
      ),
    (err: unknown) =>
      err instanceof WorldInputError &&
      err.detail.code === 'world.layout' &&
      /poi edge_oak forest tree crown outside settlements/.test(err.message),
    `POI rejected on ${label}`,
  );
  const edgeAudit = evaluateWorldAudit({
    ...clearForest,
    settlements: [edgeSettlement],
    scatters: [{ ...clearForest.scatters[0]!, position: [at[0], 20, at[1]] as const }],
  }).hardGates.find((g) => g.id === 'scatter_avoidance');
  assert.equal(edgeAudit?.passed, false, `scatter audit rejects ${label}`);
  assert.match(edgeAudit!.message, /forest crown intersects settlement/, label);
}

for (const count of [8, 16]) {
  const terrain = clearForest.heightfield;
  const source = {
    ...clearForest.source,
    pois: Array.from({ length: count }, (_, i) => ({
      ...clearForest.source.pois[0]!,
      asset: 'urban_street_tree',
      name: 'tree_' + i,
      at: [(i - 8) * 6, 0, 0] as const,
      hasExplicitY: false,
    })),
  };
  const pois = clearanceInputs(source);
  let reads = 0;
  const measured = new Proxy(pois, {
    get(target, key, receiver) {
      if (/^\d+$/.test(String(key))) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  assertTreePoiClearance(source, measured, [], [], terrain, ENTRY);
  assert.equal(reads, count);
  const colliding = { ...source, pois: source.pois.map((p) => ({ ...p, at: source.pois[0]!.at })) };
  assert.throws(
    () => assertTreePoiClearance(colliding, clearanceInputs(colliding), [], [], terrain, ENTRY),
    /poi tree_0.*neighbouring tree crown/,
  );
}

// 6. Placement plan: seeded per (worldSeed, bx, bz, species); covers every transform and variant.
const planProd: Pick<WorldProduct, 'trees' | 'source'> = paletteProd;
assert.equal(planTreeStamp(planProd, 'unknown_species', 3, 4), null, 'unknown species id');
assert.equal(planTreeStamp(planProd, 'granite_boulder', 3, 4), null, 'non-tree asset');
assert.equal(planTreeStamp(bare, 'english_oak', 3, 4), null, 'species missing from the catalog');
assert.deepEqual(
  planTreeStamp(planProd, 'english_oak', 3, 4),
  planTreeStamp(again, 'english_oak', 3, 4),
);
const reseeded = {
  ...planProd,
  source: { ...planProd.source, terrain: { ...planProd.source.terrain, seed: 92 } },
};
const combos = new Set<string>();
const designs = new Set<string>();
let reseedDiffers = 0;
for (let bz = -12; bz < 12; bz += 1) {
  for (let bx = -12; bx < 12; bx += 1) {
    const plan = planTreeStamp(planProd, 'english_oak', bx, bz)!;
    combos.add(`${plan.rotSteps}:${plan.mirrorX}:${plan.yEmbed}`);
    designs.add(plan.variant.design);
    const other = planTreeStamp(reseeded, 'english_oak', bx, bz)!;
    if (other.variant !== plan.variant || other.rotSteps !== plan.rotSteps) reseedDiffers += 1;
    assert.equal(planTreeStamp(planProd, 'grand_oak_tree', bx, bz), null, 'no alias pin stamps');
  }
}
assert.equal(combos.size, 16, '4 rotations x X-mirror x root embed all occur');
assert.deepEqual([...designs].sort(), [...TREE_SPECIES_META.english_oak.variants].sort());
assert.ok(reseedDiffers > 400, 'the world seed drives the plan');
for (const id of ['urban_street_tree', 'orchard_tree', 'blossom_maple'] as const) {
  const tier = TREE_SCALE_TIERS[TREE_SPECIES_META[id].tier];
  const seen = new Set<string>();
  for (let bx = -12; bx < 12; bx += 1) {
    const plan = planTreeStamp(planProd, id, bx, 3)!;
    seen.add(plan.variant.design);
    assert.equal(plan.yEmbed, 0, `${id} never sinks a scaled crown`);
    assert.ok(plan.variant.heightM >= tier.minHeightM && plan.variant.heightM <= tier.maxHeightM);
  }
  assert.equal(seen.size, TREE_SPECIES_META[id].variants.length);
}

// 7. Cross-chunk index margin follows the widest compiled crown.
const widest = Math.max(...TREE_SPECIES_IDS.flatMap((id) => catalog[id]!.map((v) => v.maxRadius)));
assert.equal(treeChunkMarginM(paletteProd), Math.max(8, widest + 2));
assert.equal(treeChunkMarginM(bare), 8, 'catalog-less worlds keep the natural-prop floor');

console.log(
  'worldtreestamp: TreeSpeciesMeta assets, biome palettes, plans and import gates verified',
);
