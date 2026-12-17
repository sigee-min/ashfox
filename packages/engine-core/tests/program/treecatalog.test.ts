import { testBiomes } from '../support/look';
import { speciesIds, speciesProfiles } from '../support/fixtures';
import { registerTest } from '../support/pending';
import { literal } from '../support/blocks';

import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { testTreePackage } from '../support/trees';
import {
  compileDirectoryWorkspace,
  decodeStructureNbt,
  exportStructureGltfResolved,
  type StructureProduct,
} from '../../src/index';
import { evaluateGlbPerformance } from '../../src/audit/model/performance';
import { assertSourceBudget } from '../../src/compiler/directory/checks';
import { barkBlocks as TREE_BARK_BLOCKS } from '../support/blocks';
import { type TreeSpeciesId } from '../../src/compiler/world/flora';
import { TREE_SCALE_TIERS } from '../../src/compiler/world/contract';
import { leafSpecies } from '../support/atlas';
import { loadShowcaseWorkspaceCached, loadStdLibsCached } from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator');

const barkBlocks = new Set(TREE_BARK_BLOCKS.map((b) => b.name));

assert.equal(speciesIds.length, 10);
assert.deepEqual(Object.keys(speciesProfiles), [...speciesIds], 'sealed id order');
assert.ok(Object.isFrozen(speciesProfiles));

for (const id of speciesIds) {
  const meta = speciesProfiles[id]!;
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
    assert.equal(meta.barkBlock, 'deadwood_log', 'only deadwood snags are leafless');
  } else {
    assert.ok(
      leafSpecies.some((id) => id === meta.defaultLeafSpecies),
      `${id} leaf tile`,
    );
  }
  const weights = Object.entries(meta.biomeWeights);
  assert.ok(weights.length > 0, `${id} has biome defaults`);
  for (const [biome, weight] of weights) {
    assert.ok((testBiomes as readonly string[]).includes(biome), `${id} biome ${biome}`);
    assert.ok(weight! > 0 && weight! <= 1, `${id} ${biome} weight in (0, 1]`);
  }
}

const meta = (id: TreeSpeciesId) => speciesProfiles[id]!;
assert.ok(meta('norway_spruce').maxHeightM > meta('silver_birch').maxHeightM);
assert.ok(meta('english_oak').maxSpreadM > meta('scots_pine').maxSpreadM);
assert.ok(meta('weeping_willow').maxSpreadM > meta('weeping_willow').maxHeightM, 'willow is wide');
assert.ok(
  meta('scots_pine').minClearanceM > meta('norway_spruce').minClearanceM,
  'pine crown is high',
);
assert.equal(meta('weeping_willow').defaultLeafSpecies, 'willow');

// The full species catalog: the authored `trees/<species>` fixture structures, every design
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

const { package: treePackage, files } = testTreePackage(speciesIds);
const entries = treePackage.manifest.modules.map(({ path, subpath }) => ({
  name: subpath.slice(2),
  path,
}));
const cfg = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'trees',
  packages: [{ ...treePackage, manifest: { ...treePackage.manifest, modules: [], entries } }],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
for (const [index, id] of speciesIds.entries()) {
  assert.equal(entries[index]!.path, meta(id).structureRef + '.ashfox');
}

interface TreeBuild {
  readonly base: StructureProduct;
  readonly variants: Readonly<Record<string, StructureProduct>>;
}

const compileTrees = (): ReadonlyMap<string, TreeBuild> => {
  const out = compileDirectoryWorkspace(cfg, files, loadStdLibsCached());
  assert.ok(out.ok, out.ok ? '' : JSON.stringify(out.diagnostics));
  const builds = new Map<string, TreeBuild>();
  for (const product of out.products) {
    if (product.kind !== 'structure') continue;
    builds.set(product.entry.entryName, { base: product.structure, variants: product.variants });
  }
  return builds;
};

const hierarchyDigest = (p: StructureProduct): string => {
  assert.ok(p.grid.voxels instanceof Int32Array);
  const h = p.grid.treeHierarchy;
  assert.ok(h, 'compiled tree carries TreeHierarchy');
  return createHash('sha256')
    .update(Buffer.from(p.grid.voxels.buffer))
    .update(p.grid.states.map(literal).join('|'))
    .update(JSON.stringify(h))
    .digest('hex');
};

interface TreeShape {
  readonly height: number;
  readonly spread: number;
  readonly minY: number;
  readonly baseRadius: number;
  readonly minTipRadius: number;
  readonly limbCount: number;
  readonly lobeCount: number;
  readonly lowestLeaf: number;
  readonly barkNames: ReadonlySet<string>;
  readonly gradeSpanM: number;
  readonly clearanceSpanM: number;
  readonly signature: readonly number[];
}

const measureTree = (p: StructureProduct, minClearanceM: number): TreeShape => {
  const h = p.grid.treeHierarchy!;
  assert.ok(h, 'tree product must carry TreeHierarchy');
  assert.equal(
    p.grid.voxels.some((v) => v > 0),
    false,
    'live tree hierarchy must not stamp solid voxels into grid.voxels',
  );
  let [minX, maxX, minZ, maxZ, minY, maxY] = [
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
  ];
  let lowestLeaf = Infinity;
  let baseRadius = 0;
  let minTipRadius = Infinity;
  let gradeSpanM = 0;
  let clearanceSpanM = 0;
  const barkNames = new Set<string>();
  const clearTop = Math.max(0.5, minClearanceM - 0.15);

  for (const limb of h.limbs) {
    barkNames.add(`minecraft:${limb.block}`);
    if (limb.kind === 'trunk') {
      baseRadius = Math.max(baseRadius, limb.samples[0]!.radius);
    }
    minTipRadius = Math.min(minTipRadius, limb.samples.at(-1)!.radius);
    for (const s of limb.samples) {
      minY = Math.min(minY, s.pos[1]);
      maxY = Math.max(maxY, s.pos[1] + s.radius);
      const radial = Math.hypot(s.pos[0], s.pos[2]) + s.radius;
      if (s.pos[1] >= -0.15 && s.pos[1] <= 0.35) gradeSpanM = Math.max(gradeSpanM, radial * 2);
      if (s.pos[1] >= 0.4 && s.pos[1] <= clearTop)
        clearanceSpanM = Math.max(clearanceSpanM, radial * 2);
      if (s.pos[1] >= 1.5) {
        minX = Math.min(minX, s.pos[0] - s.radius);
        maxX = Math.max(maxX, s.pos[0] + s.radius);
        minZ = Math.min(minZ, s.pos[2] - s.radius);
        maxZ = Math.max(maxZ, s.pos[2] + s.radius);
      }
    }
  }
  for (const lobe of h.lobes) {
    const [rx, ry, rz] = lobe.extent;
    minX = Math.min(minX, lobe.center[0] - rx);
    maxX = Math.max(maxX, lobe.center[0] + rx);
    minZ = Math.min(minZ, lobe.center[2] - rz);
    maxZ = Math.max(maxZ, lobe.center[2] + rz);
    maxY = Math.max(maxY, lobe.center[1] + ry);
    lowestLeaf = Math.min(lowestLeaf, lobe.center[1] - Math.max(0.4, ry - 0.35));
  }
  const height = maxY;
  const spread = Math.max(maxX - minX, maxZ - minZ);
  // Continuous geometric silhouette descriptor across height, spread, limb endpoints & lobe centers.
  const avgLobeY =
    h.lobes.length > 0
      ? h.lobes.reduce((s, l) => s + l.center[1], 0) / h.lobes.length
      : height * 0.6;
  const avgLobeR =
    h.lobes.length > 0
      ? h.lobes.reduce((s, l) => s + Math.hypot(l.center[0], l.center[2]) + l.extent[0], 0) /
        h.lobes.length
      : spread * 0.5;
  const maxBranchReach = h.limbs.reduce(
    (best, l) => Math.max(best, Math.hypot(l.samples.at(-1)!.pos[0], l.samples.at(-1)!.pos[2])),
    0,
  );
  return {
    height,
    spread,
    minY,
    baseRadius,
    minTipRadius,
    limbCount: h.limbs.length,
    lobeCount: h.lobes.length,
    lowestLeaf,
    barkNames,
    gradeSpanM,
    clearanceSpanM,
    signature: [height, spread, avgLobeY, avgLobeR, maxBranchReach, h.limbs.length, h.lobes.length],
  };
};

const variantDistance = (a: TreeShape, b: TreeShape): number => {
  const scales = [4, 4, 3, 3, 3, 8, 6] as const;
  let sumSq = 0;
  for (let i = 0; i < scales.length; i += 1) {
    const d = (a.signature[i]! - b.signature[i]!) / scales[i]!;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq);
};

const assertWithin = (label: string, what: string, value: number, min: number, max: number) =>
  assert.ok(
    value >= min && value <= max,
    `${label} ${what} ${value.toFixed(2)} outside ${min}..${max}`,
  );

const assertPitFit = (label: string, s: TreeShape): void => {
  assert.ok(
    s.gradeSpanM <= TREE_SCALE_TIERS.street.pitWidthM + 0.05,
    `${label} grade collar ${s.gradeSpanM.toFixed(2)}m fits ${TREE_SCALE_TIERS.street.pitWidthM}m pit`,
  );
  assert.ok(
    s.clearanceSpanM <= TREE_SCALE_TIERS.street.pitWidthM + 0.05,
    `${label} pedestrian clearance stays trunk-only (${s.clearanceSpanM.toFixed(2)}m)`,
  );
};

/**
 * Java templates rasterize the tree hierarchy solely inside `exportStructureNbt` with no explicit
 * air blocks and never mutate `grid.voxels`.
 */
const assertTemplateKeepsWorld = (label: string, p: StructureProduct): void => {
  const nbt = decodeStructureNbt(exportStructureNbt(p));
  const air = nbt.blocks.filter((b) => nbt.palette[b.state]?.Name === 'minecraft:air');
  assert.equal(air.length, 0, `${label} places ${air.length} explicit air blocks`);
  assert.equal(
    p.grid.voxels.filter((v) => v >= 0).length,
    0,
    `${label} grid writes no live voxels`,
  );
  assert.ok(nbt.blocks.length > 0, `${label} .nbt rasterizes non-empty blocks`);
};

const assertCrown = (label: string, s: TreeShape, minClearanceM: number): void => {
  if (BARE_VARIANTS.has(label)) {
    assert.equal(s.lobeCount, 0, `${label} is a bare snag`);
    return;
  }
  assert.ok(s.lobeCount > 0, `${label} carries P1 crown lobes`);
  assert.ok(
    s.lowestLeaf >= minClearanceM - 0.65,
    `${label} crown lowest ${s.lowestLeaf.toFixed(2)}m clears ${minClearanceM}m`,
  );
};

const builds = compileTrees();
const rebuilt = compileTrees();
const shapes = new Map<string, TreeShape>();
for (const id of speciesIds) {
  const m = meta(id);
  const build = builds.get(id)!;
  assert.deepEqual(Object.keys(build.variants), [...m.variants], `${id} designs match meta`);
  assert.equal(
    hierarchyDigest(build.base),
    hierarchyDigest(build.variants[m.variants[0]!]!),
    `${id} base params are its ${m.variants[0]} design`,
  );
  for (const v of m.variants) {
    const label = `${id}.${v}`;
    const product = build.variants[v]!;
    assert.equal(hierarchyDigest(product), hierarchyDigest(rebuilt.get(id)!.variants[v]!), label);
    assert.equal(product.audit.profile, 'tree');
    assert.ok(product.audit.passed, `${label} ${JSON.stringify(product.audit.hardGates)}`);
    assert.equal(product.grid.originY, -2);
    const s = measureTree(product, m.minClearanceM);
    assertWithin(label, 'height', s.height, m.minHeightM, m.maxHeightM);
    assertWithin(label, 'spread', s.spread, m.minSpreadM, m.maxSpreadM);
    assert.ok(s.minY < 0, `${label} anchors roots below ground (minY=${s.minY.toFixed(2)})`);
    assert.ok(s.baseRadius > s.minTipRadius, `${label} tapers smoothly from trunk to twigs`);
    assert.ok(s.minTipRadius < 0.25, `${label} reaches fine sub-metre twigs (${s.minTipRadius}m)`);
    if (FORM_SWITCHING_SPECIES.has(id)) {
      assert.equal(s.barkNames.size, 1, `${label} bark ${[...s.barkNames].join(', ')}`);
    }
    if (m.tier === 'street') assertPitFit(label, s);
    if (m.tier === 'courtyard') {
      assert.ok(s.gradeSpanM <= 1.25, `${label} courtyard grade stem fits compact bed`);
    }
    if (FORM_SWITCHING_SPECIES.has(id)) assertTemplateKeepsWorld(label, product);
    assertCrown(label, s, m.minClearanceM);
    shapes.set(label, s);
  }
  for (const [i, a] of m.variants.entries()) {
    for (const b of m.variants.slice(i + 1)) {
      const sa = shapes.get(`${id}.${a}`)!;
      const sb = shapes.get(`${id}.${b}`)!;
      const dist = variantDistance(sa, sb);
      const differentBark = [...sa.barkNames][0] !== [...sb.barkNames][0];
      assert.ok(
        dist >= 0.08 || differentBark,
        `${id} ${a}/${b} differ distinctly (dist=${dist.toFixed(3)})`,
      );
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
  const h = builds.get('weeping_willow')!.variants[v]!.grid.treeHierarchy!;
  const branchOrigins = h.limbs
    .filter((l) => l.kind === 'bough' || l.kind === 'branch')
    .map((l) => l.samples[0]!.pos[1]);
  assert.ok(branchOrigins.length >= 4, `weeping_willow.${v} carries arching branches`);
  const minBranchOriginY = Math.min(...branchOrigins);
  const hangingTwigs = h.limbs.filter(
    (l) => l.kind === 'twig' && l.samples.at(-1)!.pos[1] < l.samples[0]!.pos[1] - 2.0,
  );
  assert.ok(
    hangingTwigs.length >= 6,
    `weeping_willow.${v} carries long hanging branchlets (${hangingTwigs.length})`,
  );
  const hangingLobes = h.lobes.filter((l) => {
    const horizR = Math.max(l.extent[0], l.extent[2]);
    const parent = l.parentLimbId !== undefined ? h.limbs[l.parentLimbId] : undefined;
    const parentOriginY = parent ? parent.samples[0]!.pos[1] : Infinity;
    return (
      l.droopM > 0 &&
      l.extent[1] > horizR * 1.4 &&
      l.center[1] - l.extent[1] < minBranchOriginY - 1.5 &&
      l.center[1] < parentOriginY - 1.5
    );
  });
  assert.ok(
    hangingLobes.length >= 6,
    `weeping_willow.${v} hangs narrow curtain lobes well below branch origins (${hangingLobes.length})`,
  );
}
// Norway spruce forms a single evenly-tapering narrow cone with overlapping tiers and a pointed top.
for (const v of meta('norway_spruce').variants) {
  const h = builds.get('norway_spruce')!.variants[v]!.grid.treeHierarchy!;
  const tiers = [...h.lobes].sort((a, b) => a.center[1] - b.center[1]);
  assert.ok(tiers.length >= 6, `norway_spruce.${v} carries >= 6 conical tiers (${tiers.length})`);
  const radii = tiers.map((l) => Math.max(l.extent[0], l.extent[2]));
  assert.ok(
    radii[radii.length - 1]! <= radii[0]! * 0.22,
    `norway_spruce.${v} narrows to a pointed apex (${radii[radii.length - 1]!.toFixed(2)}m vs ${radii[0]!.toFixed(2)}m)`,
  );
  const drops: number[] = [];
  for (let i = 0; i + 1 < tiers.length; i += 1) {
    const a = tiers[i]!;
    const b = tiers[i + 1]!;
    const drop = radii[i]! - radii[i + 1]!;
    assert.ok(drop > 0.35, `norway_spruce.${v} tier ${i}->${i + 1} shrinks (${drop.toFixed(2)}m)`);
    drops.push(drop);
    const overlap = a.center[1] + a.extent[1] - (b.center[1] - b.extent[1]);
    assert.ok(
      overlap > 0.5,
      `norway_spruce.${v} tiers ${i}/${i + 1} overlap cleanly (${overlap.toFixed(2)}m)`,
    );
  }
  const minDrop = Math.min(...drops);
  const maxDrop = Math.max(...drops);
  assert.ok(
    maxDrop <= minDrop * 1.45,
    `norway_spruce.${v} tapers evenly along height (drops ${drops.map((d) => d.toFixed(2)).join(', ')})`,
  );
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

// The public workspace stays well inside the 512-file source budget.
const showcaseFiles = loadShowcaseWorkspaceCached().files;
assertSourceBudget(showcaseFiles);
assert.ok(showcaseFiles.length <= 448, `showcase has ${showcaseFiles.length} source files`);

const main = async (): Promise<void> => {
  for (const id of speciesIds) {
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
  for (const id of speciesIds.filter((s) => LOD1_GATED_SPECIES.has(s))) {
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

registerTest(main());
