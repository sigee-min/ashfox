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
  'limb { from = (7b, -2b, 7b); to = (7b, trunk_h, 7b); radius = 1; end_radius = 0; block = bark; }';
const BOUGH =
  'limb { from = (7b, 4b, 7b); to = (11b, 8b, 7b); mid = (10b, 5b, 7b); radius = 0; block = bark; }';
const CROWN =
  'canopy { at = (7b, crown_y, 7b); radii = (crown_r, 3, crown_r); block = leaves; density = 85; hollow = 40; }';
const TREE_SRC = treeSource(`${TRUNK}\n  ${BOUGH}\n  ${CROWN}`);
const unitsOf = (src: string, file = FILE): Map<string, StructureSourceUnit> =>
  new Map([[file, parseStructureSource(src, file)]]);
const compile = (src: string): StructureProduct =>
  compileStructureUnits(std, FILE, unitsOf(src), {}, relPosix);
const voxelDigest = (p: StructureProduct): string => {
  assert.ok(p.grid.voxels instanceof Int32Array);
  return createHash('sha256')
    .update(Buffer.from(p.grid.voxels.buffer))
    .update(p.grid.states.map(literal).join('|'))
    .digest('hex');
};
const stateAt = (p: StructureProduct, x: number, y: number, z: number): string => {
  const [w, , d] = p.grid.size;
  const v = p.grid.voxels[(y * d + z) * w + x]!;
  return v > 0 ? literal(p.grid.states[v]!) : 'minecraft:air';
};
const gateOf = (p: StructureProduct, id: string) => p.audit.hardGates.find((g) => g.id === id)!;
// 1. role = tree + origin_y + limb + canopy compile, pass the tree profile, deterministically.
const product = compile(TREE_SRC);
assert.equal(product.audit.profile, 'tree');
assert.equal(product.audit.passed, true, JSON.stringify(product.audit.hardGates));
assert.equal(product.grid.originY, -2);
assert.deepEqual(product.grid.size, [15, 20, 15], 'origin_y extends the grid below ground');
assert.equal(stateAt(product, 7, 0, 7), 'minecraft:oak_log[axis=y]', 'trunk reaches grid floor');
for (const id of ['max_blank_exterior_wall', 'weatherproof_enclosure', 'roof_watertight']) {
  assert.equal(gateOf(product, id), undefined, `tree profile skips building gate ${id}`);
}
assert.equal(voxelDigest(compile(TREE_SRC)), voxelDigest(product), 'double compile is identical');
// 2. limb: symmetric integer trunk cross-section around its axis, tapering toward `to`.
const trunkOnly = compile(treeSource(TRUNK, 'origin_y = -2;', BARK));
assert.equal(trunkOnly.audit.profile, 'structure', 'non-tree roles keep the building profile');
for (let y = 0; y < 12; y += 1) {
  const ring = [
    [8, 7],
    [6, 7],
    [7, 8],
    [7, 6],
  ].map(([x, z]) => stateAt(trunkOnly, x!, y, z!));
  assert.ok(
    ring.every((s) => s === ring[0]),
    `trunk ring at y=${y} is 4-fold symmetric`,
  );
}
assert.notEqual(stateAt(trunkOnly, 8, 0, 7), 'minecraft:air', 'radius 1 at the base');
assert.equal(stateAt(trunkOnly, 8, 10, 7), 'minecraft:air', 'tapers to radius 0 at the top');
assert.notEqual(stateAt(trunkOnly, 7, 10, 7), 'minecraft:air');
// 3. canopy never overwrites bark: a canopy engulfing the trunk keeps every bark voxel.
const engulfed = compile(
  treeSource(
    `${TRUNK}\n  canopy { at = (7b, 5b, 7b); radii = (5, 6, 5); block = leaves; density = 100; }`,
  ),
);
const barkCount = (p: StructureProduct): number =>
  [...p.grid.voxels].filter(
    (v) => v > 0 && literal(p.grid.states[v]!).startsWith('minecraft:oak_log'),
  ).length;
assert.equal(barkCount(engulfed), barkCount(trunkOnly), 'canopy only fills air');
assert.equal(stateAt(engulfed, 7, 5, 7), 'minecraft:oak_log[axis=y]');
// 4. droop curtains hang below the crown rim; hollow carves interior negative space.
const weeping = compile(
  treeSource(
    `${TRUNK}\n  canopy { at = (7b, 11b, 7b); radii = (6, 3, 6); block = leaves; droop = 5; }`,
  ),
);
const lowestLeafY = (p: StructureProduct): number => {
  const [w, h, d] = p.grid.size;
  for (let y = 0; y < h; y += 1) {
    for (let i = y * w * d; i < (y + 1) * w * d; i += 1) {
      const v = p.grid.voxels[i]!;
      if (v > 0 && literal(p.grid.states[v]!).endsWith('_leaves')) return y;
    }
  }
  return h;
};
assert.ok(lowestLeafY(weeping) < 13 - 3, 'droop curtains hang below the ellipsoid underside');
const solid = compile(
  treeSource(`${TRUNK}\n  canopy { at = (7b, 9b, 7b); radii = (5, 4, 5); block = leaves; }`),
);
const hollow = compile(
  treeSource(
    `${TRUNK}\n  canopy { at = (7b, 9b, 7b); radii = (5, 4, 5); block = leaves; hollow = 70; }`,
  ),
);
const leafCount = (p: StructureProduct): number =>
  [...p.grid.voxels].filter((v) => v > 0 && literal(p.grid.states[v]!).endsWith('_leaves')).length;
assert.ok(leafCount(hollow) < leafCount(solid), 'hollow pockets remove interior leaves');
// 5. designs: every own variant compiles into a distinct deterministic grid.
const variants = compileStructureDesignVariants(std, FILE, unitsOf(TREE_SRC), {}, relPosix);
assert.deepEqual([...variants.keys()], ['young', 'mature']);
const young = variants.get('young')!;
const mature = variants.get('mature')!;
assert.ok(young.audit.passed && mature.audit.passed);
assert.notEqual(voxelDigest(young), voxelDigest(mature));
assert.ok(leafCount(mature) > leafCount(young), 'derived crown_y and crown_r follow the design');
const again = compileStructureDesignVariants(std, FILE, unitsOf(TREE_SRC), {}, relPosix);
assert.equal(voxelDigest(again.get('mature')!), voxelDigest(mature));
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
// 6. tree audit fails closed when ungrounded, trunkless, canopy-less or off-catalog.
const floating = compile(
  treeSource(
    `limb { from = (7b, 2b, 7b); to = (7b, 9b, 7b); radius = 1; block = bark; }\n  ${CROWN}`,
  ),
);
assert.equal(floating.audit.passed, false);
assert.equal(gateOf(floating, 'tree_grounded').passed, false);
assert.equal(gateOf(floating, 'tree_connected').passed, false);
const bare = compile(treeSource(TRUNK, undefined, BARK));
assert.equal(gateOf(bare, 'tree_canopy').passed, false);
const leavesOnly = compile(
  treeSource(CROWN.replace('crown_y', '3b'), undefined, 'leaves = oak_leaves;'),
);
assert.equal(gateOf(leavesOnly, 'tree_trunk_mass').passed, false);
const stone = compile(
  treeSource(`${TRUNK}\n  ${CROWN}\n  set { at = (0b, 0b, 0b); block = stone; }`),
);
assert.equal(gateOf(stone, 'tree_species_states').passed, false);
const snag = compile(treeSource(TRUNK, undefined, 'bark = deadwood_log;'));
assert.equal(gateOf(snag, 'tree_canopy').passed, true, 'all-deadwood snags may be leafless');
// Distinct grounded trunks are one organism only if their occupied topology joins.
// The 19-cell fixture joins its two trunks through a canopy, including a 3-axis diagonal.
type TreeCell = readonly [number, number, number, 'bark' | 'leaves'];
const joinedTrunks: readonly TreeCell[] = [
  ...Array.from({ length: 5 }, (_, y): TreeCell => [4, y, 4, 'bark']),
  ...Array.from({ length: 4 }, (_, y): TreeCell => [8, y, 8, 'bark']),
  [4, 5, 4, 'leaves'],
  [5, 5, 5, 'leaves'],
  [6, 5, 6, 'leaves'],
  [7, 5, 7, 'leaves'],
  [8, 4, 8, 'leaves'],
  [4, 6, 4, 'leaves'],
  [3, 5, 4, 'leaves'],
  [4, 5, 3, 'leaves'],
  [8, 5, 9, 'leaves'],
  [9, 4, 8, 'leaves'],
];
const compileCells = (cells: readonly TreeCell[], originY = -2, palette = BOTH): StructureProduct =>
  compile(
    treeSource(
      cells
        .map(([x, y, z, block]) => `set { at = (${x}b, ${y}b, ${z}b); block = ${block}; }`)
        .join('\n') || 'carve { from = (0b, 0b, 0b); to = (0b, 0b, 0b); }',
      `traits { tags = [tree]; } origin_y = ${originY};`,
      palette,
    ),
  );
const assertConnectivity = (cells: readonly TreeCell[], percent: number, passed: boolean): void => {
  const p = compileCells(cells);
  assert.equal(p.audit.metrics.blockCount, cells.length);
  assert.equal(gateOf(p, 'tree_grounded').passed, true);
  const connectivity = gateOf(p, 'tree_connected');
  assert.equal(connectivity.passed, passed, connectivity.message);
  assert.equal(
    connectivity.message,
    `${percent}% of voxels belong to the largest grounded component.`,
  );
  assert.equal(p.audit.passed, passed, JSON.stringify(p.audit.hardGates));
};
// Removing just the bridge leaves two individually grounded organisms (10 and 8 cells).
assertConnectivity(
  joinedTrunks.filter(([x]) => x !== 6),
  56,
  false,
);
assertConnectivity(joinedTrunks, 100, true);
// The tiny separate ground-contact component is visited first; the largest must win.
const groundOutlier: TreeCell = [0, 0, 0, 'bark'];
const floatingOutlier: TreeCell = [0, 10, 0, 'leaves'];
for (const outlier of [groundOutlier, floatingOutlier]) {
  assertConnectivity([outlier, ...joinedTrunks], 95, true); // 19/20: inclusive tolerance
  assertConnectivity([outlier, ...joinedTrunks.slice(0, -1)], 95, false); // 18/19: rounds to 95%
}
// A large floating component cannot qualify even when a separate bark voxel touches ground.
assertConnectivity(
  [groundOutlier, ...joinedTrunks.map(([x, y, z, block]): TreeCell => [x, y + 4, z, block])],
  5,
  false,
);
// Stature counts occupied height from authored ground, not the buried grid floor.
const statureOf = (p: StructureProduct) =>
  p.audit.pillars.flatMap((pillar) => pillar.metrics).find((metric) => metric.id === 'stature')!;
const shortTrunk: TreeCell = [4, 0, 4, 'bark'];
const shortCells: readonly TreeCell[] = [shortTrunk, [4, 1, 4, 'leaves']];
for (const originY of [0, -1, -12, -78]) {
  const shortTree = compileCells(shortCells, originY);
  assert.equal(statureOf(shortTree).value, 2);
  assert.equal(statureOf(shortTree).score, 5);
  assert.equal(gateOf(shortTree, 'tree_grounded').passed, true);
  assert.equal(gateOf(shortTree, 'tree_connected').passed, true);
  assert.equal(statureOf(compileCells([shortTrunk], originY, BARK)).value, 1);
  assert.equal(statureOf(compileCells([], originY, '')).value, 0);
  if (originY < 0) {
    const rooted = compileCells([[4, -1, 4, 'bark'], ...shortCells], originY);
    assert.deepEqual(statureOf(rooted), statureOf(shortTree));
    assert.equal(gateOf(rooted, 'tree_connected').passed, true);
    assert.equal(statureOf(compileCells([[4, -1, 4, 'bark']], originY, BARK)).value, 0);
  }
}
// 7. Parser closed sets: bad attributes, positive origin_y and bad canopy ranges fail.
assert.throws(
  () => parseStructureSource(treeSource(TRUNK, 'origin_y = 2;', BARK), FILE),
  /origin_y/,
);
assert.throws(
  () =>
    parseStructureSource(
      treeSource(
        'limb { from = (0b, 0b, 0b); to = (0b, 1b, 0b); radius = 0; block = bark; twist = 1; }',
      ),
      FILE,
    ),
  /twist/,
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
  voxelDigest(importedVariants.get('same')!),
  voxelDigest(importedBase),
  'a design restating the base params compiles exactly like the base entry',
);
const importedYoung = importedVariants.get('young')!;
assert.ok(leafCount(importedYoung) < leafCount(importedBase), 'imported crown_r = 3 applies');
assert.equal(stateAt(importedYoung, 7, 7, 7), 'minecraft:oak_log[axis=y]', 'trunk_h = 5 applies');
assert.ok(!stateAt(importedYoung, 7, 8, 7).startsWith('minecraft:oak_log'), 'trunk stops');
// 10. Limb coordinates are bounded before rasterization: a huge span fails promptly.
const hugeStart = Date.now();
assert.throws(
  () =>
    compile(
      treeSource(
        `limb { from = (7b, -2b, 7b); to = (7b, 900000000b, 7b); mid = (900000000b, 5b, 7b); radius = 0; block = bark; }`,
      ),
    ),
  /out-of-bounds|outside grid/,
);
assert.ok(Date.now() - hugeStart < 2000, 'out-of-bounds limb rejects before path allocation');
// 11. Curved limbs pass through the authored midpoint, deterministically.
const ARC =
  'limb { from = (2b, 2b, 5b); to = (8b, 2b, 5b); mid = (5b, 8b, 5b); radius = 0; block = bark; }';
const arc = compile(treeSource(ARC, undefined, BARK));
assert.ok(
  stateAt(arc, 5, 10, 5).startsWith('minecraft:oak_log'),
  'authored midpoint (5, 8, 5) is occupied (origin_y = -2)',
);
assert.ok(stateAt(arc, 2, 4, 5).startsWith('minecraft:oak_log'));
assert.ok(stateAt(arc, 8, 4, 5).startsWith('minecraft:oak_log'));
assert.equal(voxelDigest(compile(treeSource(ARC, undefined, BARK))), voxelDigest(arc));

// 12. Ground contact is the authored y = 0 plane, not the buried grid floor.
const buried = compile(
  treeSource(
    `limb { from = (7b, -12b, 7b); to = (7b, trunk_h, 7b); radius = 1; end_radius = 0; block = bark; }\n  ${CROWN}`,
    'traits { tags = [tree]; } origin_y = -12;',
  ),
);
assert.equal(buried.audit.passed, true, JSON.stringify(buried.audit.hardGates));
assert.equal(gateOf(buried, 'tree_grounded').passed, true, 'buried roots cross authored y = 0');
const underground = compile(
  treeSource(
    'limb { from = (7b, -12b, 7b); to = (7b, -5b, 7b); radius = 1; block = bark; }\n  ' +
      'canopy { at = (7b, -3b, 7b); radii = (3, 2, 3); block = leaves; }',
    'traits { tags = [tree]; } origin_y = -12;',
  ),
);
assert.equal(underground.audit.passed, false);
assert.equal(gateOf(underground, 'tree_grounded').passed, false, 'underground-only tree fails');
assert.equal(gateOf(underground, 'tree_connected').passed, false);
assert.equal(statureOf(underground).value, 0);

// 13. Default Java NBT maps Ashfox-only species states onto vanilla registry ids.
const willow = compile(
  treeSource(`${TRUNK}\n  ${CROWN}`, undefined, 'bark = willow_log; leaves = willow_leaves;'),
);
const nbtNames = decodeStructureNbt(exportStructureNbt(willow)).palette.map((e) => e.Name);
assert.ok(nbtNames.includes('minecraft:mangrove_log'), nbtNames.join());
assert.ok(nbtNames.includes('minecraft:mangrove_leaves'), nbtNames.join());
assert.ok(!nbtNames.some((n) => n.includes('willow')), 'no Ashfox-only ids in Java NBT');
const willowLog = decodeStructureNbt(exportStructureNbt(willow)).palette.find(
  (e) => e.Name === 'minecraft:mangrove_log',
);
assert.equal(willowLog?.Properties?.axis, 'y', 'block state properties survive the mapping');
assert.ok(
  willow.grid.states.map(literal).includes('minecraft:willow_log[axis=y]'),
  'grid keeps the species',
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
assert.equal(voxelDigest(treeProduct.variants.young!), voxelDigest(young));
assert.equal(voxelDigest(treeProduct.variants.mature!), voxelDigest(mature));
assert.notEqual(
  voxelDigest(treeProduct.variants.young!),
  voxelDigest(treeProduct.variants.mature!),
);
assert.equal(voxelDigest(treeProduct.structure), voxelDigest(product), 'base product unchanged');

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
