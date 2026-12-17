import { registerTest } from '../support/pending';
import { literal } from '../support/blocks';

import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { leafPixels } from '../support/recipes';
import { testStructureCatalog as std } from '../support/look';
import './treeops/growth';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  decodeStructureNbt,
  decodePngBytesRgba,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureProduct,
  type StructureSourceUnit,
} from '../../src/index';
import { compileDirectoryWorkspace } from '../support/camera';
import { testStructureSource } from '../support/structuresource';
const validator = require('gltf-validator');
const relPosix = (_owner: string, spec: string): string => spec;
const FILE = 'trees/oak_test.ashfox';
const BOTH = 'bark = oak_log; leaves = oak_leaves;';
const BARK = 'bark = oak_log;';
const treeSource = (
  body: string,
  header = 'traits { tags = [tree]; } origin_y = -2;',
  palette = BOTH,
): string => `ashfox 1
structure oak_test {
  ${header}
  seed = 7;
  density = 1;
  size = (15b, 18b, 15b);
  params { trunk_h = 8; crown_r = 4; crown_y = trunk_h + 1; }
  export design young { trunk_h: int = 5; crown_r: int = 3; }
  export design mature { trunk_h: int = 9; crown_r: int = 5; }
  palette { ${palette} }
  ${body}
}`;
const TRUNK =
  'limb { from = (7b, -2b, 7b); to = (7b, trunk_h, 7b); radius = 0.56; end_radius = 0.24; block = bark; }';
const BOUGH =
  'limb { from = (7b, 4b, 7b); to = (11b, 8b, 7b); mid = (10b, 5b, 7b); radius = 0.22; end_radius = 0.08; block = bark; }';
const TWIG =
  'limb { from = (10b, 5b, 7b); to = (11.5b, 9.5b, 8.2b); radius = 0.08; end_radius = 0.032; block = bark; }';
const CROWN =
  'canopy { at = (7b, crown_y, 7b); radii = (crown_r, 3, crown_r); block = leaves; density = 85; hollow = 40; }';
const TREE_SRC = treeSource(`${TRUNK}\n  ${BOUGH}\n  ${TWIG}\n  ${CROWN}`);
const unitsOf = (src: string, file = FILE): Map<string, StructureSourceUnit> =>
  new Map([[file, parseStructureSource(src, file)]]);
const compile = (src: string): StructureProduct =>
  compileStructureUnits(std, FILE, unitsOf(src), {}, relPosix);
const treeDigest = (p: StructureProduct): string => {
  assert.ok(p.grid.voxels instanceof Int32Array);
  return createHash('sha256')
    .update(Buffer.from(p.grid.voxels.buffer))
    .update(p.grid.states.map(literal).join('|'))
    .update(JSON.stringify(p.grid.treeHierarchy ?? null))
    .digest('hex');
};
const stateAt = (p: StructureProduct, x: number, y: number, z: number): string => {
  const [w, , d] = p.grid.size;
  const v = p.grid.voxels[(y * d + z) * w + x]!;
  return v > 0 ? literal(p.grid.states[v]!) : 'minecraft:air';
};
const gateOf = (p: StructureProduct, id: string) => p.audit.hardGates.find((g) => g.id === id)!;
const statureOf = (p: StructureProduct) =>
  p.audit.pillars.flatMap((pillar) => pillar.metrics).find((metric) => metric.id === 'stature')!;

// 1. role = tree + origin_y + tapered limb + canopy compile into one TreeHierarchy, deterministically.
const product = compile(TREE_SRC);
assert.equal(product.audit.profile, 'tree');
assert.equal(product.audit.passed, true, JSON.stringify(product.audit.hardGates));
assert.equal(product.grid.originY, -2);
assert.deepEqual(product.grid.size, [15, 20, 15], 'origin_y extends the grid below ground');
assert.ok(product.grid.treeHierarchy, 'tree compiles continuous TreeHierarchy');
assert.equal(
  product.grid.voxels.some((v) => v > 0),
  false,
  'live tree hierarchy does not stamp solid blocks into grid.voxels',
);
for (const id of ['max_blank_exterior_wall', 'weatherproof_enclosure', 'roof_watertight']) {
  assert.equal(gateOf(product, id), undefined, `tree profile skips building gate ${id}`);
}
assert.equal(treeDigest(compile(TREE_SRC)), treeDigest(product), 'double compile is identical');

// 2. limb: continuous tapering centerline around its axis, tapering smoothly toward `to`.
const trunkOnly = compile(treeSource(TRUNK, 'origin_y = -2;', BARK));
assert.equal(trunkOnly.audit.profile, 'structure', 'non-tree roles keep the building profile');
const trunkLimb = trunkOnly.grid.treeHierarchy!.limbs[0]!;
assert.ok(trunkLimb.samples.length >= 4, 'trunk samples continuous centerline');
const aboveCollar = trunkLimb.samples.filter((s) => s.pos[1] >= 0.5);
for (let i = 1; i < aboveCollar.length; i += 1) {
  assert.ok(
    aboveCollar[i]!.radius < aboveCollar[i - 1]!.radius,
    `trunk sample ${i} above collar tapers strictly`,
  );
}
assert.ok(
  trunkLimb.samples[0]!.radius > trunkLimb.samples.at(-1)!.radius,
  'trunk tapers base to tip',
);
assert.ok(Math.abs(trunkLimb.samples.at(-1)!.radius - 0.24) < 1e-4, 'tip radius preserved');

// 3. Authored non-tree blocks survive in grid.voxels alongside tree hierarchy without overwrite.
const withPlinth = compile(
  treeSource(
    `${TRUNK}\n  ${BOUGH}\n  ${TWIG}\n  ${CROWN}\n  set { at = (2b, 0b, 2b); block = stone; }`,
  ),
);
assert.equal(stateAt(withPlinth, 2, 2, 2), 'minecraft:stone', 'non-tree block preserved in voxels');
assert.equal(
  gateOf(withPlinth, 'tree_species_states').passed,
  false,
  'tree profile flags off-catalog stone',
);

// 4. droop curtains & hollow metadata survive in TreeHierarchy and affect NBT rasterization.
const weeping = compile(
  treeSource(
    `${TRUNK}\n  ${BOUGH}\n  canopy { at = (7b, 11b, 7b); radii = (5, 3, 5); block = leaves; droop = 5; }`,
  ),
);
assert.equal(weeping.grid.treeHierarchy!.lobes[0]!.droopM, 5, 'droopM stored on CrownLobe');
const solid = compile(
  treeSource(
    `${TRUNK}\n  ${BOUGH}\n  canopy { at = (7b, 9b, 7b); radii = (5, 4, 5); block = leaves; }`,
  ),
);
const hollow = compile(
  treeSource(
    `${TRUNK}\n  ${BOUGH}\n  canopy { at = (7b, 9b, 7b); radii = (5, 4, 5); block = leaves; hollow = 70; }`,
  ),
);
const nbtCoreLeafCount = (p: StructureProduct): number => {
  const nbt = decodeStructureNbt(exportStructureNbt(p));
  const [w, , d] = p.grid.size;
  const lobe = p.grid.treeHierarchy!.lobes[0]!;
  const [cx, cy, cz] = [
    lobe.center[0] + w * 0.5 - 0.5,
    lobe.center[1] - (p.grid.originY ?? 0),
    lobe.center[2] + d * 0.5 - 0.5,
  ];
  const [rx, ry, rz] = lobe.extent;
  return nbt.blocks.filter((b) => {
    if (!nbt.palette[b.state]!.Name.endsWith('_leaves')) return false;
    const dx = (b.pos[0] - cx) / rx;
    const dy = (b.pos[1] - cy) / ry;
    const dz = (b.pos[2] - cz) / rz;
    return dx * dx + dy * dy + dz * dz <= 0.56;
  }).length;
};
const solidCore = nbtCoreLeafCount(solid);
const hollowCore = nbtCoreLeafCount(hollow);
const carvedShare = (solidCore - hollowCore) / solidCore;
assert.ok(
  Math.abs(carvedShare - 0.7) < 0.08,
  `expected hollow=70 to carve ~70% of core leaves, got ${(carvedShare * 100).toFixed(1)}% (${hollowCore}/${solidCore})`,
);

// 5. designs: every own variant compiles into a distinct deterministic hierarchy.
const variants = compileStructureDesignVariants(std, FILE, unitsOf(TREE_SRC), {}, relPosix);
assert.deepEqual([...variants.keys()], ['young', 'mature']);
const young = variants.get('young')!;
const mature = variants.get('mature')!;
assert.ok(young.audit.passed && mature.audit.passed);
assert.notEqual(treeDigest(young), treeDigest(mature));
assert.ok(
  mature.grid.treeHierarchy!.lobes[0]!.extent[0] > young.grid.treeHierarchy!.lobes[0]!.extent[0],
  'derived crown_y and crown_r follow the design',
);
const again = compileStructureDesignVariants(std, FILE, unitsOf(TREE_SRC), {}, relPosix);
assert.equal(treeDigest(again.get('mature')!), treeDigest(mature));
assert.throws(
  () =>
    compileStructureDesignVariants(
      std,
      FILE,
      unitsOf(TREE_SRC.replace('crown_r: int = 3;', 'crown_q: int = 3;')),
      {},
      relPosix,
    ),
  /crown_q/,
);

// 6. tree audit fails closed on negative cases that used to score perfectly, and accepts valid leafless snags.
// 6a. Box-only square chimney (no tapered limb hierarchy) MUST fail.
const boxChimney = compile(
  treeSource(`box { from = (6b, 0b, 6b); to = (8b, 8b, 8b); block = bark; }\n  ${CROWN}`),
);
assert.equal(boxChimney.audit.passed, false, 'box-only square chimney rejected');
assert.equal(gateOf(boxChimney, 'tree_taper').passed, false);

// 6b. Constant-radius untapered pole MUST fail.
const untapered = compile(
  treeSource(
    `limb { from = (7b, -2b, 7b); to = (7b, 8b, 7b); radius = 0.55; end_radius = 0.55; block = bark; }\n  ${CROWN}`,
  ),
);
assert.equal(untapered.audit.passed, false, 'untapered constant-radius trunk rejected');
assert.equal(gateOf(untapered, 'tree_taper').passed, false);

// 6c. Ungrounded tree (starts above ground) MUST fail.
const floating = compile(
  treeSource(
    `limb { from = (7b, 2b, 7b); to = (7b, 9b, 7b); radius = 0.5; end_radius = 0.2; block = bark; }\n  ${CROWN}`,
  ),
);
assert.equal(floating.audit.passed, false);
assert.equal(gateOf(floating, 'tree_grounded').passed, false);

// 6d. Detached limb & floating unattached crown MUST fail `tree_connected`.
const detachedLimb = compile(
  treeSource(
    `${TRUNK}\n  limb { from = (13b, 6b, 13b); to = (14b, 8b, 13b); radius = 0.14; end_radius = 0.06; block = bark; }\n  ${CROWN}`,
  ),
);
assert.equal(detachedLimb.audit.passed, false);
assert.equal(gateOf(detachedLimb, 'tree_connected').passed, false);

const floatingCrown = compile(
  treeSource(
    `limb { from = (7b, -2b, 7b); to = (7b, 4b, 7b); radius = 0.45; end_radius = 0.2; block = bark; }\n  canopy { at = (7b, 12b, 7b); radii = (2, 1.5, 2); block = leaves; density = 85; }`,
  ),
);
assert.equal(floatingCrown.audit.passed, false);
assert.equal(gateOf(floatingCrown, 'tree_connected').passed, false);

// 6e. Bare living tree fails `tree_canopy`; trunkless leaves fail `tree_trunk_mass`.
const bare = compile(treeSource(`${TRUNK}\n  ${BOUGH}`, undefined, BARK));
assert.equal(gateOf(bare, 'tree_canopy').passed, false);
const leavesOnly = compile(
  treeSource(CROWN.replace('crown_y', '3b'), undefined, 'leaves = oak_leaves;'),
);
assert.equal(gateOf(leavesOnly, 'tree_trunk_mass').passed, false);

// 6f. Valid leafless deadwood snag (tapered trunk + forked limb + twig, zero lobes) PASSES.
const snag = compile(
  treeSource(`${TRUNK}\n  ${BOUGH}\n  ${TWIG}`, undefined, 'bark = deadwood_log;'),
);
assert.equal(gateOf(snag, 'tree_canopy').passed, true, 'all-deadwood snags may be leafless');
assert.equal(
  snag.audit.passed,
  true,
  `valid leafless snag passes: ${JSON.stringify(snag.audit.hardGates)}`,
);

// 7. Parser & op closed sets: bad attributes, positive origin_y, zero/negative radii and bad canopy ranges fail.
assert.throws(
  () => parseStructureSource(treeSource(TRUNK, 'origin_y = 2;', BARK), FILE),
  /origin_y/,
);
assert.throws(
  () =>
    parseStructureSource(
      treeSource(
        'limb { from = (0b, 0b, 0b); to = (0b, 1b, 0b); radius = 0.2; block = bark; twist = 1; }',
      ),
      FILE,
    ),
  /twist/,
);
assert.throws(
  () =>
    compile(
      treeSource('limb { from = (7b, 0b, 7b); to = (7b, 4b, 7b); radius = 0; block = bark; }'),
    ),
  /radius/,
);
assert.throws(
  () =>
    compile(
      treeSource(
        'limb { from = (7b, 0b, 7b); to = (7b, 4b, 7b); radius = 0.4; end_radius = 0; block = bark; }',
      ),
    ),
  /end_radius/,
);
assert.throws(
  () =>
    compile(
      treeSource(
        `${TRUNK}\n  canopy { at = (7b, 9b, 7b); radii = (3, 3, 3); block = leaves; density = 0; }`,
      ),
    ),
  /density/,
);

// 9. Design variants resolve imported design fields (in params and designs) before overriding.
const RULES = './rules';
const rulesSrc = `ashfox 1
module rules {
  export design Tree { height: int = 6; radius: int = 3; }
}`;
const importedSrc = TREE_SRC.replace(
  'structure oak_test {',
  `structure oak_test {\n  import "${RULES}" as rules;`,
)
  .replace(
    'params { trunk_h = 8; crown_r = 4; crown_y = trunk_h + 1; }',
    'params { trunk_h = rules.Tree.height; crown_r = 4; crown_y = crown_r + 5; }',
  )
  .replace(
    'export design young { trunk_h: int = 5; crown_r: int = 3; }',
    'export design young { trunk_h: int = 5; crown_r: int = rules.Tree.radius; }',
  )
  .replace(
    'export design mature { trunk_h: int = 9; crown_r: int = 5; }',
    'export design same { crown_r: int = 4; }',
  );
const importedUnits = new Map([
  [FILE, parseStructureSource(importedSrc, FILE)],
  [RULES, parseStructureSource(rulesSrc, RULES)],
]);
const importedBase = compileStructureUnits(std, FILE, importedUnits, {}, relPosix);
const importedVariants = compileStructureDesignVariants(std, FILE, importedUnits, {}, relPosix);
assert.deepEqual([...importedVariants.keys()], ['young', 'same']);
assert.equal(
  treeDigest(importedVariants.get('same')!),
  treeDigest(importedBase),
  'a design restating the base params compiles exactly like the base entry',
);
const importedYoung = importedVariants.get('young')!;
assert.ok(
  importedYoung.grid.treeHierarchy!.lobes[0]!.extent[0] <
    importedBase.grid.treeHierarchy!.lobes[0]!.extent[0],
  'imported crown_r = 3 applies',
);
assert.ok(
  importedYoung.grid.treeHierarchy!.limbs[0]!.samples.at(-1)!.pos[1] <
    importedBase.grid.treeHierarchy!.limbs[0]!.samples.at(-1)!.pos[1],
  'trunk_h = 5 applies',
);

// 10. Limb coordinates are bounded before sampling: a huge span fails promptly.
const hugeStart = Date.now();
assert.throws(
  () =>
    compile(
      treeSource(
        `limb { from = (7b, -2b, 7b); to = (7b, 900000000b, 7b); mid = (900000000b, 5b, 7b); radius = 0.3; block = bark; }`,
      ),
    ),
  /out-of-bounds|outside grid/,
);
assert.ok(Date.now() - hugeStart < 2000, 'out-of-bounds limb rejects before path allocation');

// 11. Curved limbs pass through the authored midpoint, deterministically.
const ARC =
  'limb { from = (2b, 2b, 5b); to = (8b, 2b, 5b); mid = (5b, 8b, 5b); radius = 0.28; end_radius = 0.14; block = bark; }';
const arc = compile(treeSource(ARC, undefined, BARK));
const arcSamples = arc.grid.treeHierarchy!.limbs[0]!.samples;
assert.ok(
  arcSamples.some((s) => Math.abs(s.pos[1] - 8.5) < 0.6),
  'curved limb arches through authored midpoint height',
);
assert.equal(treeDigest(compile(treeSource(ARC, undefined, BARK))), treeDigest(arc));

// 12. Ground contact is the authored y = 0 plane, not the buried grid floor.
const buried = compile(
  treeSource(
    `limb { from = (7b, -12b, 7b); to = (7b, trunk_h, 7b); radius = 0.55; end_radius = 0.24; block = bark; }\n  ${BOUGH}\n  ${TWIG}\n  ${CROWN}`,
    'traits { tags = [tree]; } origin_y = -12;',
  ),
);
assert.equal(buried.audit.passed, true, JSON.stringify(buried.audit.hardGates));
assert.equal(gateOf(buried, 'tree_grounded').passed, true, 'buried roots cross authored y = 0');
const underground = compile(
  treeSource(
    'limb { from = (7b, -12b, 7b); to = (7b, -5b, 7b); radius = 0.5; end_radius = 0.25; block = bark; }\n  ' +
      'canopy { at = (7b, -3b, 7b); radii = (3, 2, 3); block = leaves; }',
    'traits { tags = [tree]; } origin_y = -12;',
  ),
);
assert.equal(underground.audit.passed, false);
assert.equal(gateOf(underground, 'tree_grounded').passed, false, 'underground-only tree fails');
assert.equal(statureOf(underground).value, 0);

// 13. Default Java NBT rasterizes TreeHierarchy and maps Ashfox-only species states onto vanilla ids.
const willow = compile(
  treeSource(
    `${TRUNK}\n  ${BOUGH}\n  ${CROWN}`,
    undefined,
    'bark = willow_log; leaves = willow_leaves;',
  ),
);
const willowNbt = decodeStructureNbt(exportStructureNbt(willow));
const nbtNames = willowNbt.palette.map((e) => e.Name);
assert.ok(nbtNames.includes('minecraft:mangrove_log'), nbtNames.join());
assert.ok(nbtNames.includes('minecraft:mangrove_leaves'), nbtNames.join());
assert.ok(!nbtNames.some((n) => n.includes('willow')), 'no Ashfox-only ids in Java NBT');
const willowLog = willowNbt.palette.find((e) => e.Name === 'minecraft:mangrove_log');
assert.equal(willowLog?.Properties?.axis, 'y', 'block state properties survive the mapping');
assert.ok(
  willow.grid.states.map(literal).includes('minecraft:willow_log[axis=y]'),
  'grid keeps the species',
);
assert.equal(
  willow.grid.voxels.some((v) => v > 0),
  false,
  'NBT rasterization never feeds blocks back into live grid.voxels',
);

// 14. Workspace compilation exposes design variants under stable design keys.
const workspaceConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'tree-variants',
  packages: [
    {
      name: 'trees',
      root: 'assets/structures',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'oak_test', path: 'oak_test.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'build' },
  exports: [],
});
const workspace = compileDirectoryWorkspace(workspaceConfig, [
  { path: 'assets/structures/oak_test.ashfox', source: TREE_SRC },
]);
assert.ok(workspace.ok, JSON.stringify(workspace));
const treeProduct = workspace.ok ? workspace.products.find((x) => x.kind === 'structure') : null;
assert.ok(treeProduct?.kind === 'structure');
assert.deepEqual(Object.keys(treeProduct.variants), ['young', 'mature']);
assert.equal(treeDigest(treeProduct.variants.young!), treeDigest(young));
assert.equal(treeDigest(treeProduct.variants.mature!), treeDigest(mature));
assert.notEqual(treeDigest(treeProduct.variants.young!), treeDigest(treeProduct.variants.mature!));
assert.equal(treeDigest(treeProduct.structure), treeDigest(product), 'base product unchanged');

// 8. Standalone cutout tree GLB: 0 validator issues, leaf pixels from leafBlockAtlas, stable bytes.
const exportGlb = async (p: StructureProduct): Promise<Uint8Array> => {
  const bundle = await exportStructureGltfResolved(p, 'oak_test', testStructureSource('oak_test'));
  const glb = bundle.files.find((f) => f.path === 'oak_test.glb');
  assert.ok(glb?.kind === 'binary');
  return glb.data;
};

const glbImages = (glb: Uint8Array) => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  const json = JSON.parse(Buffer.from(glb.subarray(20, 20 + jsonLen)).toString('utf8'));
  const binStart = 20 + jsonLen + 8;
  return { json, bin: glb.subarray(binStart) };
};

const main = async (): Promise<void> => {
  // The first meshopt-compressed export in a process differs from every later one (cross-process
  // stable); warm the encoder so the double-compile comparison below measures the tree pipeline.
  await exportGlb(compile(TREE_SRC));
  const glb = await exportGlb(product);
  const report = await validator.validateBytes(glb, {
    externalResourceFunction: async () => {
      throw new Error('GLB must be self-contained');
    },
  });
  assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages));
  assert.equal(report.issues.numWarnings, 0, JSON.stringify(report.issues.messages));
  assert.deepEqual(await exportGlb(compile(TREE_SRC)), glb, 'GLB bytes are deterministic');

  const { json, bin } = glbImages(glb);
  const cutout = (json.materials ?? []).find((m: { alphaMode?: string }) => m.alphaMode === 'MASK');
  assert.ok(cutout, 'leaves export as an alpha-mask cutout material');
  const texIndex = cutout.pbrMetallicRoughness.baseColorTexture.index;
  const image = json.images[json.textures[texIndex].source];
  const bv = json.bufferViews[image.bufferView];
  const png = decodePngBytesRgba(
    bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength),
  );
  assert.ok(png);
  const leafTile = leafPixels('oak');
  const leafColors = new Set<string>();
  for (let i = 0; i < leafTile.length; i += 4) {
    if (leafTile[i + 3] === 255)
      leafColors.add(`${leafTile[i]},${leafTile[i + 1]},${leafTile[i + 2]}`);
  }
  let opaque = 0;
  let solidWhite = 0;
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) {
      const off: number = (y * png.width + x) * 4;
      if (png.rgba[off + 3] === 0) continue;
      assert.equal(png.rgba[off + 3], 255, 'cutout leaf alpha stays binary');
      const inReservedSolidCell = x >= png.width - 128 && y >= png.height - 128;
      if (inReservedSolidCell) {
        assert.deepEqual(
          [png.rgba[off], png.rgba[off + 1], png.rgba[off + 2]],
          [255, 255, 255],
          'reserved LOD2 solid cell stays pure white',
        );
        solidWhite += 1;
      } else {
        assert.ok(leafColors.has(`${png.rgba[off]},${png.rgba[off + 1]},${png.rgba[off + 2]}`));
        opaque += 1;
      }
    }
  }
  assert.ok(opaque > 0, 'cutout atlas carries the oak leaf tile');
  assert.ok(solidWhite > 0, 'cutout atlas reserves the LOD2 solid-white cell');
  console.log('treeops: tree-tagged limb/canopy/designs, tree audit and cutout GLB verified');
};

registerTest(main());
