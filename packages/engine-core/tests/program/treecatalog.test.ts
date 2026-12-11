import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  decodeStructureNbt,
  exportStructureGltfResolved,
  type StructureProduct,
} from '../../src/index';
import { evaluateGlbPerformance } from '../../src/audit/model/performance';
import { assertSourceBudget } from '../../src/compiler/directory/checks';
import { TREE_BARK_BLOCKS } from '../../src/compiler/structure/tiles/treeBlocks';
import {
  TREE_SPECIES_IDS,
  TREE_SCALE_TIERS,
  TREE_SPECIES_META,
  type TreeSpeciesId,
} from '../../src/compiler/world/treeCatalog';
import { WORLD_BIOME_IDS } from '../../src/project/world/contract';
import { LEAF_SPECIES_IDS } from '../../src/textures/procedural/leafBlockAtlas';
import {
  loadShowcaseWorkspaceCached,
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
} from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator');

const barkBlocks = new Set(TREE_BARK_BLOCKS.map((b) => b.name));

assert.equal(TREE_SPECIES_IDS.length, 10);
assert.deepEqual(Object.keys(TREE_SPECIES_META), [...TREE_SPECIES_IDS], 'sealed id order');
assert.ok(Object.isFrozen(TREE_SPECIES_META));

for (const id of TREE_SPECIES_IDS) {
  const meta = TREE_SPECIES_META[id];
  assert.ok(Object.isFrozen(meta), `${id} is sealed`);
  assert.equal(meta.speciesId, id);
  const tier = TREE_SCALE_TIERS[meta.tier];
  assert.ok(meta.minHeightM >= tier.minHeightM && meta.maxHeightM <= tier.maxHeightM, id);
  assert.ok(meta.minSpreadM >= tier.minSpreadM && meta.maxSpreadM <= tier.maxSpreadM, id);
  assert.ok(
    meta.minTrunkSectionM2 >= tier.minTrunkSectionM2 &&
      meta.maxTrunkSectionM2 <= tier.maxTrunkSectionM2,
    id,
  );
  assert.ok(meta.minClearanceM >= tier.minClearanceM, id);
  assert.equal(meta.structureRef, `trees/${id}`);
  assert.ok(meta.variants.length >= 2, `${id} declares growth/season variants`);
  assert.equal(new Set(meta.variants).size, meta.variants.length, `${id} variants are unique`);
  assert.ok(meta.minHeightM > 0 && meta.minHeightM < meta.maxHeightM, `${id} height bounds`);
  assert.ok(meta.maxHeightM <= 60, `${id} stays within real-world tree heights`);
  assert.ok(meta.minSpreadM > 0 && meta.minSpreadM < meta.maxSpreadM, `${id} spread bounds`);
  assert.ok(
    meta.minTrunkSectionM2 >= 1 && meta.minTrunkSectionM2 <= meta.maxTrunkSectionM2,
    `${id} trunk section bounds`,
  );
  assert.ok(meta.maxTrunkSectionM2 < meta.minSpreadM ** 2, `${id} trunk < crown`);
  assert.ok(meta.minClearanceM >= 0 && meta.minClearanceM < meta.minHeightM, `${id} clearance`);
  assert.ok(barkBlocks.has(meta.barkBlock), `${id} bark block is in the structure catalog`);
  if (meta.defaultLeafSpecies === null) {
    assert.equal(meta.barkBlock, 'minecraft:deadwood_log', 'only deadwood snags are leafless');
  } else {
    assert.ok(LEAF_SPECIES_IDS.includes(meta.defaultLeafSpecies), `${id} leaf tile`);
  }
  const weights = Object.entries(meta.biomeWeights);
  assert.ok(weights.length > 0, `${id} has biome defaults`);
  for (const [biome, weight] of weights) {
    assert.ok((WORLD_BIOME_IDS as readonly string[]).includes(biome), `${id} biome ${biome}`);
    assert.ok(weight! > 0 && weight! <= 1, `${id} ${biome} weight in (0, 1]`);
  }
}

const meta = (id: TreeSpeciesId) => TREE_SPECIES_META[id];
assert.ok(meta('norway_spruce').maxHeightM > meta('silver_birch').maxHeightM);
assert.ok(meta('english_oak').maxSpreadM > meta('scots_pine').maxSpreadM);
assert.ok(meta('weeping_willow').maxSpreadM > meta('weeping_willow').maxHeightM, 'willow is wide');
assert.ok(
  meta('scots_pine').minClearanceM > meta('norway_spruce').minClearanceM,
  'pine crown is high',
);
assert.equal(meta('weeping_willow').defaultLeafSpecies, 'willow');

// The full species catalog: the authored `trees/<species>` showcase structures, every design
// variant measured against its TreeSpeciesMeta row (the only scale authority).
const BARE_VARIANTS: ReadonlySet<string> = new Set([
  'alpine_snag.lightning_snag',
  'alpine_snag.leaning_deadwood',
]);
const BREAST_HEIGHT = 3;
const LEAF_BARK_RATIO = [0.8, 8] as const;
const MIN_CROWN_OPENNESS = 0.08;
const MIN_VARIANT_DISTANCE = 0.3;
/** Canonical `tree` performance kind LOD1/LOD0 triangle ratio of an exported GLB. */
const TREE_MAX_LOD1_RATIO = 0.6;
/** Species whose every delivered design (not only the base params) meets the tree LOD1 ratio. */
const LOD1_GATED_SPECIES: ReadonlySet<TreeSpeciesId> = new Set([
  'orchard_tree',
  'blossom_maple',
  'savanna_cypress',
  'urban_street_tree',
]);
/** Species whose designs switch bark/leaf forms; gated-off forms must leave no cell behind. */
const FORM_SWITCHING_SPECIES: ReadonlySet<TreeSpeciesId> = new Set([
  'blossom_maple',
  'savanna_cypress',
  'urban_street_tree',
]);
const TREE_PIT_BLOCKS = Math.floor(TREE_SCALE_TIERS.street.pitWidthM);

interface WorkspacePackage {
  readonly name: string;
  readonly root: string;
  readonly manifest: { readonly entries: readonly { name: string; path: string }[] };
}
interface ShowcaseWorkspace {
  readonly packages: readonly WorkspacePackage[];
  readonly exports: readonly {
    entry: { packageName: string; entryName: string };
    format: string;
  }[];
  readonly include: readonly string[];
  readonly ignore: readonly string[];
}

// Species live in the structures package at `assets/structures/<structureRef>.ashfox`.
const SHOWCASE = path.resolve(__dirname, '../../../../showcase');
const showcase = JSON.parse(
  fs.readFileSync(path.join(SHOWCASE, '.ashfoxworkspace'), 'utf8'),
) as ShowcaseWorkspace;
const structures = showcase.packages.find((p) => p.name === 'structures');
assert.ok(structures, 'showcase registers the structures package');
const treeEntries = structures.manifest.entries.filter((e) => e.path.startsWith('trees/'));
assert.deepEqual(
  treeEntries.map((e) => e.name),
  [...TREE_SPECIES_IDS],
);
for (const [i, id] of TREE_SPECIES_IDS.entries()) {
  assert.equal(`${meta(id).structureRef}.ashfox`, treeEntries[i]!.path, `${id} structureRef`);
  const formats: string[] = showcase.exports
    .filter((e) => e.entry.packageName === structures.name && e.entry.entryName === id)
    .map((e) => e.format)
    .sort();
  assert.deepEqual(formats, ['glb', 'java_structure'], `${id} exports GLB and Java structure`);
}

interface TreeBuild {
  readonly base: StructureProduct;
  readonly variants: Readonly<Record<string, StructureProduct>>;
}

const treeSlice = loadSlicedShowcaseWorkspace({ structures: TREE_SPECIES_IDS });

const compileTrees = (): ReadonlyMap<string, TreeBuild> => {
  const out = compileDirectoryWorkspace(treeSlice.cfg, treeSlice.files, loadStdLibsCached());
  assert.ok(out.ok, out.ok ? '' : JSON.stringify(out.diagnostics));
  const builds = new Map<string, TreeBuild>();
  for (const product of out.products) {
    if (product.kind !== 'structure') continue;
    builds.set(product.entry.entryName, { base: product.structure, variants: product.variants });
  }
  return builds;
};

const voxelDigest = (p: StructureProduct): string => {
  assert.ok(p.grid.voxels instanceof Int32Array);
  return createHash('sha256')
    .update(Buffer.from(p.grid.voxels.buffer))
    .update(p.grid.states.join('|'))
    .digest('hex');
};

interface TreeShape {
  readonly height: number;
  readonly spread: number;
  /** Upright (`axis=y`) stem cross-section at breast height, above the root flare. */
  readonly section: number;
  readonly breastBark: number;
  readonly roots: number;
  readonly groundBark: number;
  readonly leaves: number;
  readonly bark: number;
  readonly lowestLeaf: number;
  /** Air share of every leaf column's vertical crown span: pockets and gaps between layers. */
  readonly openness: number;
  readonly size: readonly [number, number, number];
  readonly occupied: ReadonlySet<number>;
  /** Bark log block names the variant places (folded design forms must leave none behind). */
  readonly barkNames: ReadonlySet<string>;
  /** `(x, z)` columns of every voxel at or below the clearance row, roots included. */
  readonly pitColumns: ReadonlySet<number>;
  /** Voxels in rows `0..clearance` that are not the upright stem. */
  readonly clearanceIntrusions: number;
  /** Occupied `(x, z)` columns of each row `0..clearance`, ground row first. */
  readonly clearanceRows: readonly (readonly number[])[];
}

type Cell = 'air' | 'leaf' | 'bark' | 'stem';

const cellReader = (p: StructureProduct) => {
  const [w, , d] = p.grid.size;
  const oy = p.grid.originY ?? 0;
  return (x: number, y: number, z: number): Cell => {
    const v = p.grid.voxels[((y - oy) * d + z) * w + x]!;
    if (v <= 0) return 'air';
    const state = p.grid.states[v]!;
    if (state.split('[')[0]!.endsWith('_leaves')) return 'leaf';
    return state.includes('axis=y') ? 'stem' : 'bark';
  };
};

const crownOpenness = (p: StructureProduct, cell: (x: number, y: number, z: number) => Cell) => {
  const [w, h, d] = p.grid.size;
  const oy = p.grid.originY ?? 0;
  let air = 0;
  let span = 0;
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      const ys: number[] = [];
      for (let y = oy; y < h + oy; y += 1) if (cell(x, y, z) === 'leaf') ys.push(y);
      if (ys.length < 2) continue;
      for (let y = ys[0]!; y <= ys[ys.length - 1]!; y += 1) {
        span += 1;
        if (cell(x, y, z) === 'air') air += 1;
      }
    }
  }
  return span > 0 ? air / span : 0;
};

const measureTree = (p: StructureProduct, minClearanceM: number): TreeShape => {
  const [w, h, d] = p.grid.size;
  const oy = p.grid.originY ?? 0;
  const cell = cellReader(p);
  const clearRow = Math.ceil(minClearanceM) - 1;
  const occupied = new Set<number>();
  const barkNames = new Set<string>();
  const pitColumns = new Set<number>();
  let clearanceIntrusions = 0;
  const clearanceRows: number[][] = Array.from({ length: Math.max(0, clearRow + 1) }, () => []);
  const ext = { top: -1, x0: w, x1: -1, z0: d, z1: -1, lowestLeaf: Infinity };
  const count = { roots: 0, groundBark: 0, leaves: 0, bark: 0, section: 0, breastBark: 0 };
  for (let y = oy; y < h + oy; y += 1) {
    for (let z = 0; z < d; z += 1) {
      for (let x = 0; x < w; x += 1) {
        const c = cell(x, y, z);
        if (c === 'air') continue;
        occupied.add(((y - oy) * d + z) * w + x);
        ext.top = Math.max(ext.top, y);
        if (y < 0) count.roots += 1;
        if (c === 'leaf') {
          count.leaves += 1;
          ext.lowestLeaf = Math.min(ext.lowestLeaf, y);
        } else {
          count.bark += 1;
          barkNames.add(p.grid.states[p.grid.voxels[((y - oy) * d + z) * w + x]!]!.split('[')[0]!);
        }
        if (y <= clearRow) pitColumns.add(z * w + x);
        if (y >= 0 && y <= clearRow && c !== 'stem') clearanceIntrusions += 1;
        if (y >= 0 && y <= clearRow) clearanceRows[y]!.push(z * w + x);
        if (c !== 'leaf' && y === 0) count.groundBark += 1;
        if (c === 'stem' && y === BREAST_HEIGHT) count.section += 1;
        if (c !== 'leaf' && y === BREAST_HEIGHT) count.breastBark += 1;
        if (y < 3) continue;
        [ext.x0, ext.x1] = [Math.min(ext.x0, x), Math.max(ext.x1, x)];
        [ext.z0, ext.z1] = [Math.min(ext.z0, z), Math.max(ext.z1, z)];
      }
    }
  }
  return {
    ...count,
    height: ext.top + 1,
    spread: Math.max(ext.x1 - ext.x0 + 1, ext.z1 - ext.z0 + 1),
    lowestLeaf: ext.lowestLeaf,
    openness: crownOpenness(p, cell),
    size: [w, h, d],
    occupied,
    barkNames,
    pitColumns,
    clearanceIntrusions,
    clearanceRows,
  };
};

/** Occupancy of `s` under one of the 8 vertical-axis rotations/mirrors of its square grid. */
const symmetryImage = (s: TreeShape, turns: number, mirror: boolean): ReadonlySet<number> => {
  const [w, , d] = s.size;
  const out = new Set<number>();
  for (const key of s.occupied) {
    let [x, z] = [key % w, Math.floor(key / w) % d];
    const y = Math.floor(key / (w * d));
    if (mirror) x = w - 1 - x;
    for (let t = 0; t < turns; t += 1) [x, z] = [w - 1 - z, x];
    out.add((y * d + z) * w + x);
  }
  return out;
};

/** Smallest Jaccard distance between `a` and any rotation/mirror of `b`. */
const symmetryDistance = (a: TreeShape, b: TreeShape): number => {
  assert.equal(a.size[0], a.size[2], 'tree grids are square for symmetry checks');
  let best = 1;
  for (const mirror of [false, true]) {
    for (let turns = 0; turns < 4; turns += 1) {
      const image = symmetryImage(b, turns, mirror);
      let shared = 0;
      for (const key of a.occupied) if (image.has(key)) shared += 1;
      best = Math.min(best, 1 - shared / (a.occupied.size + image.size - shared));
    }
  }
  return best;
};

const assertWithin = (label: string, what: string, value: number, min: number, max: number) =>
  assert.ok(value >= min && value <= max, `${label} ${what} ${value} outside ${min}..${max}`);

/**
 * Street trees stand in a sidewalk tree pit: every row `0..clearance` holds exactly one upright
 * stem voxel in the ground stem's `(x, z)` column, and everything at or below the clearance
 * (buried roots included) fits a 1x1 pit.
 */
const assertPitFit = (label: string, s: TreeShape, w: number): void => {
  assert.equal(s.clearanceIntrusions, 0, `${label} keeps pedestrian clearance trunk-only`);
  assert.equal(s.groundBark, 1, `${label} meets the pavement as one 1x1 stem`);
  const [ground] = s.clearanceRows;
  assert.ok(s.clearanceRows.length >= 3, `${label} checks every clearance row`);
  for (const [y, row] of s.clearanceRows.entries()) {
    assert.deepEqual(row, ground, `${label} clearance row ${y} is the ground stem column only`);
  }
  const xs = [...s.pitColumns].map((k) => k % w);
  const zs = [...s.pitColumns].map((k) => Math.floor(k / w));
  const footprint = Math.max(
    Math.max(...xs) - Math.min(...xs) + 1,
    Math.max(...zs) - Math.min(...zs) + 1,
  );
  assert.ok(footprint <= TREE_PIT_BLOCKS, `${label} roots span ${footprint} > 1x1 tree pit`);
};

/**
 * Java templates place every listed block, air included: the decoded NBT must list exactly the
 * placed cells and no air, so gated-off forms leave pavement and terrain untouched.
 */
const assertTemplateKeepsWorld = (label: string, p: StructureProduct): void => {
  const nbt = decodeStructureNbt(p.nbt);
  const air = nbt.blocks.filter((b) => nbt.palette[b.state]?.Name === 'minecraft:air');
  assert.equal(air.length, 0, `${label} places ${air.length} explicit air blocks`);
  assert.equal(p.grid.voxels.filter((v) => v === 0).length, 0, `${label} grid writes no air`);
  const occupied = p.grid.voxels.filter((v) => v > 0).length;
  assert.equal(nbt.blocks.length, occupied, `${label} template lists only placed cells`);
};

const assertCrown = (label: string, s: TreeShape, minClearanceM: number): void => {
  if (BARE_VARIANTS.has(label)) {
    assert.equal(s.leaves, 0, `${label} is a bare snag`);
    return;
  }
  assert.ok(s.lowestLeaf >= minClearanceM, `${label} crown clears ${minClearanceM} m`);
  assertWithin(label, 'leaf/bark ratio', s.leaves / s.bark, ...LEAF_BARK_RATIO);
  assert.ok(s.openness >= MIN_CROWN_OPENNESS, `${label} crown openness ${s.openness}`);
};

const builds = compileTrees();
const rebuilt = compileTrees();
const shapes = new Map<string, TreeShape>();
for (const id of TREE_SPECIES_IDS) {
  const m = meta(id);
  const build = builds.get(id)!;
  assert.deepEqual(Object.keys(build.variants), [...m.variants], `${id} designs match meta`);
  assert.equal(
    voxelDigest(build.base),
    voxelDigest(build.variants[m.variants[0]!]!),
    `${id} base params are its ${m.variants[0]} design`,
  );
  for (const v of m.variants) {
    const label = `${id}.${v}`;
    const product = build.variants[v]!;
    assert.equal(voxelDigest(product), voxelDigest(rebuilt.get(id)!.variants[v]!), label);
    assert.equal(product.audit.profile, 'tree');
    assert.ok(product.audit.passed, `${label} ${JSON.stringify(product.audit.hardGates)}`);
    assert.equal(product.grid.originY, -2);
    const s = measureTree(product, m.minClearanceM);
    assertWithin(label, 'height', s.height, m.minHeightM, m.maxHeightM);
    assertWithin(label, 'spread', s.spread, m.minSpreadM, m.maxSpreadM);
    assertWithin(label, 'trunk section', s.section, m.minTrunkSectionM2, m.maxTrunkSectionM2);
    assert.ok(s.roots > 0, `${label} anchors roots below ground`);
    if (FORM_SWITCHING_SPECIES.has(id)) {
      assert.equal(s.barkNames.size, 1, `${label} bark ${[...s.barkNames].join(', ')}`);
    }
    if (m.tier !== 'forest')
      assert.equal(s.breastBark, 1, `${label} one bark block through breast height`);
    if (m.tier === 'street') assertPitFit(label, s, product.grid.size[0]);
    if (m.tier === 'courtyard') {
      assert.equal(s.groundBark, 1, `${label} one stem at grade`);
      assert.equal(s.clearanceIntrusions, 0, `${label} keeps clearance`);
      for (const row of s.clearanceRows) assert.deepEqual(row, s.clearanceRows[0]);
    }
    if (FORM_SWITCHING_SPECIES.has(id)) assertTemplateKeepsWorld(label, product);
    else if (m.tier === 'forest')
      assert.ok(s.groundBark > s.section, `${label} flares its root base at y = 0`);
    assertCrown(label, s, m.minClearanceM);
    shapes.set(label, s);
  }
  for (const [i, a] of m.variants.entries()) {
    for (const b of m.variants.slice(i + 1)) {
      const dist = symmetryDistance(shapes.get(`${id}.${a}`)!, shapes.get(`${id}.${b}`)!);
      assert.ok(dist >= MIN_VARIANT_DISTANCE, `${id} ${a}/${b} differ by only ${dist}`);
    }
  }
}
assert.equal(shapes.size, 38, 'ten species author 38 variants');

const shape = (label: string): TreeShape => shapes.get(label)!;
const tallest = (id: TreeSpeciesId): number =>
  Math.max(...meta(id).variants.map((v) => shape(`${id}.${v}`).height));
assert.ok(tallest('norway_spruce') > tallest('silver_birch'), 'spruce outgrows birch');
assert.ok(shape('english_oak.grand_oak').height > shape('english_oak.mature').height);
assert.ok(shape('english_oak.grand_oak').spread > shape('english_oak.mature').spread);
for (const v of meta('weeping_willow').variants) {
  const s = shape(`weeping_willow.${v}`);
  assert.ok(s.spread > s.height, `weeping_willow.${v} spreads wider than it is tall`);
}
const barkOf = (label: string): string => [...shape(label).barkNames][0]!;
assert.equal(barkOf('blossom_maple.sakura_wide'), 'minecraft:cherry_log');
assert.equal(barkOf('blossom_maple.maple_park'), 'minecraft:oak_log');
assert.equal(barkOf('savanna_cypress.columnar_cypress'), 'minecraft:pine_log');
assert.equal(barkOf('savanna_cypress.harbor_palm'), 'minecraft:palm_log');
assert.equal(barkOf('urban_street_tree.ginkgo_gold'), 'minecraft:birch_log');
// Savanna silhouettes contrast: column cypress < harbor palm < umbrella acacia.
assert.ok(shape('savanna_cypress.columnar_cypress').spread <= 5, 'cypress stays columnar');
assert.ok(
  shape('savanna_cypress.columnar_cypress').spread < shape('savanna_cypress.harbor_palm').spread,
);
assert.ok(
  shape('savanna_cypress.harbor_palm').spread < shape('savanna_cypress.umbrella_acacia').spread,
);
assert.ok(shape('savanna_cypress.umbrella_acacia').spread >= 11, 'acacia umbrella is wide');
// Street crowns rise above 5.16 m streetlights and stay a sidewalk's width below facades.
for (const v of meta('urban_street_tree').variants) {
  const s = shape(`urban_street_tree.${v}`);
  assert.ok(s.height > 6, `urban_street_tree.${v} crown tops 5.16 m streetlights`);
}

// The catalog keeps the showcase workspace well inside the 512-file source budget.
const showcaseFiles = loadShowcaseWorkspaceCached().files;
assertSourceBudget(showcaseFiles);
assert.ok(showcaseFiles.length <= 448, `showcase has ${showcaseFiles.length} source files`);

const main = async (): Promise<void> => {
  for (const id of TREE_SPECIES_IDS) {
    const bundle = await exportStructureGltfResolved(
      builds.get(id)!.base,
      id,
      testStructureSource(id),
    );
    const glb = bundle.files.find((f) => f.path === `${id}.glb`);
    assert.ok(glb?.kind === 'binary', `${id} exports a GLB`);
    const report = await validator.validateBytes(glb.data, {
      externalResourceFunction: async () => {
        throw new Error('GLB must be self-contained');
      },
    });
    assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages));
    assert.equal(report.issues.numWarnings, 0, JSON.stringify(report.issues.messages));
  }
  // Measure each delivered design's exported GLB against the canonical tree LOD1 budget.
  const ratios: string[] = [];
  for (const id of TREE_SPECIES_IDS.filter((s) => LOD1_GATED_SPECIES.has(s))) {
    for (const v of meta(id).variants) {
      const label = `${id}.${v}`;
      const bundle = await exportStructureGltfResolved(
        builds.get(id)!.variants[v]!,
        label,
        testStructureSource(label),
      );
      const glb = bundle.files.find((f) => f.path === `${label}.glb`);
      assert.ok(glb?.kind === 'binary', `${label} exports a GLB`);
      const perf = evaluateGlbPerformance(glb.data, 'tree');
      assert.equal(perf.budget.maxLod1Ratio, TREE_MAX_LOD1_RATIO, `${label} canonical tree budget`);
      const { hasLod1, lod1Triangles, triangles } = perf.metrics;
      assert.ok(hasLod1 && triangles > 0, `${label} exports LOD0 and LOD1`);
      const ratio = lod1Triangles / triangles;
      ratios.push(`${label}=${ratio.toFixed(3)}`);
      assert.ok(ratio <= TREE_MAX_LOD1_RATIO, `${label} LOD1 ratio ${ratio.toFixed(3)}`);
    }
  }
  assert.equal(ratios.length, 15, 'every orchard, warm-biome and urban design is gated');
  console.log(`treecatalog: exported LOD1 ratios ${ratios.join(' ')}`);
  console.log('treecatalog: TreeSpeciesMeta SSOT and 38 species variants verified');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
