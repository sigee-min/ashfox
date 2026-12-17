import { testGrowth, speciesIds, speciesProfiles, familyProfiles } from '../support/fixtures';
import { testStructureCatalog, compileWithStdLook } from '../support/look';
import assert from 'node:assert/strict';
import { treeSource, naturalSource } from '../support/stamps';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  classifyTreeAsset,
  resolveTreeAsset,
  treeCrownRadiusM,
} from '../../src/compiler/world/flora';
import { TREE_SCALE_TIERS } from '../../src/compiler/world/contract';
const TREE_PALETTE_ASSET = 'wild_tree';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { scatterPropRadius } from '../../src/compiler/world/walkability';
import type { WorldSourceUnit } from '../../src/project/world/contract';
import { assertTreePoiClearance } from '../../src/compiler/world/village/dressing';
import { isBlockStampedAsset } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { treeChunkMarginM } from '../../src/compiler/world/flora';
import { worldBlockHash } from '../../src/math/blockHash';
import { planTreeStamp } from '../../src/compiler/world/flora';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { loadStdLibsCached } from '../support/showcasecache';
import { loadTestTreeCatalog } from '../support/trees';
import { ALL_TREE_IMPORTS, compileTestWorld } from '../support/world';

const clearanceInputs = (source: WorldSourceUnit) =>
  source.pois.map((p) => ({
    name: p.name,
    asset: p.asset,
    scale: p.scale,
    position: p.at,
    facingDeg: p.facingDeg,
  }));
for (const id of speciesIds) {
  const meta = speciesProfiles[id]!;
  assert.equal(resolveTreeAsset(testGrowth, id), id, `${id} resolves`);
  assert.equal(resolveTreeAsset(testGrowth, `std/${id}`), id, 'pkg prefix');
  assert.equal(treeCrownRadiusM(testGrowth, id), meta.maxSpreadM / 2, `${id} crown radius`);
  assert.equal(
    scatterPropRadius(testGrowth, id),
    meta.maxSpreadM / 2,
    `${id} scatter clearance from meta`,
  );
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
  assert.equal(
    resolveTreeAsset(testGrowth, alias),
    null,
    `retired village alias ${alias} is not a species`,
  );
  assert.deepEqual(classifyTreeAsset(testGrowth, alias), { kind: 'unknown_tree', id: alias });
  assert.ok(
    !isBlockStampedAsset(testGrowth, alias),
    `retired village alias ${alias} stamps nothing`,
  );
}
for (const retired of ['palm_tree', 'dead_tree', 'spruce_tree', 'maple_tree', 'unknown_species']) {
  assert.equal(resolveTreeAsset(testGrowth, retired), null, `${retired} is not a catalog tree`);
}
assert.equal(
  resolveTreeAsset(testGrowth, TREE_PALETTE_ASSET),
  null,
  'the palette is not one species',
);
assert.equal(treeCrownRadiusM(testGrowth, 'granite_boulder'), null);
assert.equal(scatterPropRadius(testGrowth, 'granite_boulder'), 1.5);
assert.equal(
  treeCrownRadiusM(testGrowth, TREE_PALETTE_ASSET),
  Math.max(...speciesIds.map((id) => speciesProfiles[id]!.maxSpreadM)) / 2,
  'a palette reserves the widest catalog crown',
);
assert.ok(
  isBlockStampedAsset(testGrowth, 'english_oak') &&
    isBlockStampedAsset(testGrowth, TREE_PALETTE_ASSET),
);
assert.ok(
  !isBlockStampedAsset(testGrowth, 'palm_tree'),
  'retired procedural tree ids are no longer stamped',
);
// 3. Compiled catalog: designs match TreeSpeciesMeta.variants and every variant stands on its root.
const catalog = loadTestTreeCatalog();
for (const id of speciesIds) {
  const variants = catalog[id]!;
  assert.deepEqual(
    variants.map((v) => v.design),
    [...speciesProfiles[id]!.variants],
  );
  for (const v of variants) {
    assert.ok(v.trunk.length >= 3, `${id}.${v.design} stands on ground-row bark`);
    assert.ok(v.heightM > 0 && v.heightM <= speciesProfiles[id]!.maxHeightM + 1, `${id} height`);
    assert.equal(v.cells.length, 0, `${id}.${v.design} emits zero live voxel cells`);
    assert.ok(v.hierarchy, `${id}.${v.design} carries TreeHierarchy`);
    assert.ok((v.bounds?.[1] ?? 0) < 0, `${id}.${v.design} buries roots`);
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
    speciesProfiles.english_oak!,
  ],
  [
    'deadfall',
    'prop',
    'natural family',
    'structures/nature/deadfall.ashfox',
    familyProfiles.deadfall!,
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
  const rejects = (
    input: string,
    expected: string,
    actual: string,
    file = ENTRY,
    declaration = line,
  ) => {
    files.set(`assets/${rel}`, input);
    assert.throws(
      () => resolveImport(declaration),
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
  const tagText = role === 'tree' ? 'tree,forest,oak' : role;
  if (role === 'tree')
    rejects(
      source,
      identity,
      `big_oak -> ${id} (tags ${tagText})`,
      ENTRY,
      line.replace('as ' + id, 'as big_oak'),
    );
  const header = `structure ${id} {`;
  rejects(
    source.replace(header, 'structure other {'),
    identity,
    `${id} -> other (tags ${tagText})`,
  );
  rejects(
    source.replace(/traits\s*\{\s*tags\s*=\s*\[[^\]]+\];\s*\}/, 'traits { tags = [chapel]; }'),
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
  const source = PALETTE_SRC.replace('density = 0.3', 'density = 0.12').replace(
    'asset = wild_tree;',
    `asset = ${asset}; scale = (${scale}, ${scale});`,
  );
  return compileTestWorld(parseWorldSource(source, 'scale_probe.ashfox')).scatters;
};
const orchard = scaleProbe('orchard_tree', 2);
assert.ok(orchard.length > 1);
assert.ok(orchard.every((s) => s.scale === 1));
for (const [name, scale] of [
  ['quartz_marker', 0.5],
  ['reed_bundle', 3],
] as const) {
  assert.equal(scatterPropRadius(testGrowth, name), 1.5);
  const probes = scaleProbe(name, scale);
  assert.ok(probes.length > 1 && probes.every((s) => s.scale === scale && s.asset === name));
  assert.deepEqual(
    probes,
    scaleProbe(name, scale),
    'reselection depends on scaled coverage and stays deterministic',
  );
  if (scale < 1) assert.deepEqual(probes[0], { ...orchard[0], asset: name, scale });
}
const paletteProd = compileTestWorld(parseWorldSource(PALETTE_SRC, 'palette_probe.ashfox'));
assert.ok(paletteProd.scatters.length >= 10, 'palette places trees');
for (const s of paletteProd.scatters) {
  const speciesId = resolveTreeAsset(testGrowth, s.asset);
  assert.ok(speciesId, `${s.asset} is a concrete species id`);
  assert.ok((speciesProfiles[speciesId]!.biomeWeights[s.biome] ?? 0) > 0, 'biome hosts it');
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
  assert.ok(Math.hypot(s.position[0], s.position[2]) > 12 + treeCrownRadiusM(testGrowth, s.asset)!);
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
        { ...clearForest.heightfield, growth: testGrowth, fixtures: clearForest.fixtures },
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
  const terrain = {
    ...clearForest.heightfield,
    growth: testGrowth,
    fixtures: clearForest.fixtures,
  };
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

// 6. Placement plan: seeded per (worldSeed, bx, bz, seed_offset); covers every transform and variant.
const planProd: Pick<WorldProduct, 'growth' | 'trees' | 'source'> = paletteProd;
assert.equal(planTreeStamp(planProd, 'unknown_species', 3, 4), null, 'unknown species id');
assert.equal(planTreeStamp(planProd, 'granite_boulder', 3, 4), null, 'non-tree asset');
assert.equal(planTreeStamp(bare, 'english_oak', 3, 4), null, 'species missing from the catalog');
assert.deepEqual(
  planTreeStamp(planProd, 'english_oak', 3, 4),
  planTreeStamp(again, 'english_oak', 3, 4),
);
// Effective salts captured before the standard records migrated to direct offsets.
for (const [id, salt] of Object.entries({
  english_oak: 131,
  norway_spruce: 8050,
  scots_pine: 15969,
  silver_birch: 23888,
  weeping_willow: 31807,
  alpine_snag: 39726,
  orchard_tree: 47645,
  blossom_maple: 55564,
  savanna_cypress: 63483,
  urban_street_tree: 71402,
})) {
  const meta = planProd.growth.species[id]!;
  assert.equal(meta.salt, salt, id);
  const variants = planProd.trees![id]!;
  const yaws = new Set<number>();
  const scales = new Set<number>();
  const [minS, maxS] =
    meta.tier === 'street' ? [0.96, 1.04] : meta.tier === 'courtyard' ? [0.94, 1.08] : [0.84, 1.16];
  for (let x = -64; x < 64; x++) {
    const hash = worldBlockHash(x, 0, 3, 91 + salt);
    const plan = planTreeStamp(planProd, id, x, 3)!;
    assert.equal(plan.variant, variants[hash % variants.length]);
    assert.ok(plan.yawRad >= 0 && plan.yawRad < Math.PI * 2, `${id} continuous yaw in [0, 2π)`);
    assert.ok(plan.scale >= minS - 1e-6 && plan.scale <= maxS + 1e-6, `${id} bounded tier scale`);
    assert.equal(plan.mirrorX, Boolean(hash & 4096));
    assert.equal(plan.yEmbed, meta.tier === 'forest' && ((hash >>> 13) & 3) === 0 ? -1 : 0);
    yaws.add(Math.round(plan.yawRad * 100));
    scales.add(Math.round(plan.scale * 1000));
  }
  assert.ok(yaws.size > 40, `${id} varies yaw continuously beyond 4 cardinal steps (${yaws.size})`);
  assert.ok(scales.size > 20, `${id} varies scale continuously (${scales.size})`);
}
for (const [id, salt] of Object.entries({
  natural_boulder: 977,
  deadfall: 8884,
  shrub_hedge: 16791,
})) {
  assert.equal(familyProfiles[id]!.salt, salt, id);
}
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
    if (other.variant !== plan.variant || Math.abs(other.yawRad - plan.yawRad) > 1e-3)
      reseedDiffers += 1;
    assert.equal(planTreeStamp(planProd, 'grand_oak_tree', bx, bz), null, 'no alias pin stamps');
  }
}
assert.equal(combos.size, 16, 'continuous yaw quadrants x X-mirror x root embed all occur');
assert.deepEqual([...designs].sort(), [...speciesProfiles.english_oak!.variants].sort());
assert.ok(reseedDiffers > 500, 'the world seed drives the plan');
for (const id of ['urban_street_tree', 'orchard_tree', 'blossom_maple'] as const) {
  const tier = TREE_SCALE_TIERS[speciesProfiles[id]!.tier];
  const seen = new Set<string>();
  for (let bx = -12; bx < 12; bx += 1) {
    const plan = planTreeStamp(planProd, id, bx, 3)!;
    seen.add(plan.variant.design);
    assert.equal(plan.yEmbed, 0, `${id} never sinks a scaled crown`);
    assert.ok(plan.variant.heightM >= tier.minHeightM && plan.variant.heightM <= tier.maxHeightM);
  }
  assert.equal(seen.size, speciesProfiles[id]!.variants.length);
}

// 7. Cross-chunk index margin follows the widest scaled compiled crown.
const widest = Math.max(...speciesIds.flatMap((id) => catalog[id]!.map((v) => v.maxRadius)));
assert.equal(treeChunkMarginM(paletteProd), Math.max(8, Math.ceil(widest * 1.16) + 2));
assert.equal(treeChunkMarginM(bare), 8, 'catalog-less worlds keep the natural-prop floor');

console.log(
  'worldtreestamp: TreeSpeciesMeta assets, biome palettes, plans and import gates verified',
);
