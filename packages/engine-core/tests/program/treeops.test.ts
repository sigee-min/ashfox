import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  compileDirectoryWorkspace,
  compileStructureDesignVariants,
  compileStructureUnits,
  decodeStructureNbt,
  decodePngBytesRgba,
  exportStructureGltfResolved,
  parseStructureSource,
  StructureInputError,
  type StructureProduct,
  type StructureSourceUnit,
} from '../../src/index';
import { rasterizeLeafSpeciesTile } from '../../src/textures/procedural/leafBlockAtlas';
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator');

const relPosix = (_owner: string, spec: string): string => spec;
const FILE = 'trees/oak_test.ashfox';

const BOTH = 'bark = "minecraft:oak_log"; leaves = "minecraft:oak_leaves";';
const BARK = 'bark = "minecraft:oak_log";';

const treeSource = (
  body: string,
  header = 'role = tree; origin_y = -2;',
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
  'canopy { center = (7b, crown_y, 7b); radii = (crown_r, 3, crown_r); block = leaves; density = 85; hollow = 40; }';
const TREE_SRC = treeSource(`${TRUNK}\n  ${BOUGH}\n  ${CROWN}`);

const unitsOf = (src: string, file = FILE): Map<string, StructureSourceUnit> =>
  new Map([[file, parseStructureSource(src, file)]]);

const compile = (src: string): StructureProduct =>
  compileStructureUnits(FILE, unitsOf(src), {}, relPosix);

const voxelDigest = (p: StructureProduct): string =>
  createHash('sha256')
    .update(Buffer.from(p.grid.voxels.buffer))
    .update(p.grid.states.join('|'))
    .digest('hex');

const stateAt = (p: StructureProduct, x: number, y: number, z: number): string => {
  const [w, , d] = p.grid.size;
  const v = p.grid.voxels[(y * d + z) * w + x]!;
  return v > 0 ? p.grid.states[v]! : 'minecraft:air';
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
    `${TRUNK}\n  canopy { center = (7b, 5b, 7b); radii = (5, 6, 5); block = leaves; density = 100; }`,
  ),
);
const barkCount = (p: StructureProduct): number =>
  [...p.grid.voxels].filter((v) => v > 0 && p.grid.states[v]!.startsWith('minecraft:oak_log'))
    .length;
assert.equal(barkCount(engulfed), barkCount(trunkOnly), 'canopy only fills air');
assert.equal(stateAt(engulfed, 7, 5, 7), 'minecraft:oak_log[axis=y]');

// 4. droop curtains hang below the crown rim; hollow carves interior negative space.
const weeping = compile(
  treeSource(
    `${TRUNK}\n  canopy { center = (7b, 11b, 7b); radii = (6, 3, 6); block = leaves; droop = 5; }`,
  ),
);
const lowestLeafY = (p: StructureProduct): number => {
  const [w, h, d] = p.grid.size;
  for (let y = 0; y < h; y += 1) {
    for (let i = y * w * d; i < (y + 1) * w * d; i += 1) {
      const v = p.grid.voxels[i]!;
      if (v > 0 && p.grid.states[v]!.endsWith('_leaves')) return y;
    }
  }
  return h;
};
assert.ok(lowestLeafY(weeping) < 13 - 3, 'droop curtains hang below the ellipsoid underside');
const solid = compile(
  treeSource(`${TRUNK}\n  canopy { center = (7b, 9b, 7b); radii = (5, 4, 5); block = leaves; }`),
);
const hollow = compile(
  treeSource(
    `${TRUNK}\n  canopy { center = (7b, 9b, 7b); radii = (5, 4, 5); block = leaves; hollow = 70; }`,
  ),
);
const leafCount = (p: StructureProduct): number =>
  [...p.grid.voxels].filter((v) => v > 0 && p.grid.states[v]!.endsWith('_leaves')).length;
assert.ok(leafCount(hollow) < leafCount(solid), 'hollow pockets remove interior leaves');

// 5. designs: every own variant compiles into a distinct deterministic grid.
const variants = compileStructureDesignVariants(FILE, unitsOf(TREE_SRC), {}, relPosix);
assert.deepEqual([...variants.keys()], ['young', 'mature']);
const young = variants.get('young')!;
const mature = variants.get('mature')!;
assert.ok(young.audit.passed && mature.audit.passed);
assert.notEqual(voxelDigest(young), voxelDigest(mature));
assert.ok(leafCount(mature) > leafCount(young), 'derived crown_y and crown_r follow the design');
const again = compileStructureDesignVariants(FILE, unitsOf(TREE_SRC), {}, relPosix);
assert.equal(voxelDigest(again.get('mature')!), voxelDigest(mature));
assert.throws(
  () =>
    compileStructureDesignVariants(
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
const bare = compile(treeSource(TRUNK, undefined, BARK));
assert.equal(gateOf(bare, 'tree_canopy').passed, false);
const leavesOnly = compile(
  treeSource(CROWN.replace('crown_y', '3b'), undefined, 'leaves = "minecraft:oak_leaves";'),
);
assert.equal(gateOf(leavesOnly, 'tree_trunk_mass').passed, false);
const stone = compile(
  treeSource(`${TRUNK}\n  ${CROWN}\n  set { at = (0b, 0b, 0b); block = "minecraft:stone"; }`),
);
assert.equal(gateOf(stone, 'tree_species_states').passed, false);
const snag = compile(treeSource(TRUNK, undefined, 'bark = "minecraft:deadwood_log";'));
assert.equal(gateOf(snag, 'tree_canopy').passed, true, 'all-deadwood snags may be leafless');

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
        `${TRUNK}\n  canopy { center = (7b, 9b, 7b); radii = (3, 3, 3); block = leaves; density = 0; }`,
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
const importedBase = compileStructureUnits(FILE, importedUnits, {}, relPosix);
const importedVariants = compileStructureDesignVariants(FILE, importedUnits, {}, relPosix);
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
    'role = tree; origin_y = -12;',
  ),
);
assert.equal(buried.audit.passed, true, JSON.stringify(buried.audit.hardGates));
assert.equal(gateOf(buried, 'tree_grounded').passed, true, 'buried roots cross authored y = 0');
const underground = compile(
  treeSource(
    'limb { from = (7b, -12b, 7b); to = (7b, -5b, 7b); radius = 1; block = bark; }\n  ' +
      'canopy { center = (7b, -3b, 7b); radii = (3, 2, 3); block = leaves; }',
    'role = tree; origin_y = -12;',
  ),
);
assert.equal(underground.audit.passed, false);
assert.equal(gateOf(underground, 'tree_grounded').passed, false, 'underground-only tree fails');
assert.equal(gateOf(underground, 'tree_connected').passed, false);

// 13. Default Java NBT maps Ashfox-only species states onto vanilla registry ids.
const willow = compile(
  treeSource(
    `${TRUNK}\n  ${CROWN}`,
    undefined,
    'bark = "minecraft:willow_log"; leaves = "minecraft:willow_leaves";',
  ),
);
const nbtNames = decodeStructureNbt(willow.nbt).palette.map((e) => e.Name);
assert.ok(nbtNames.includes('minecraft:mangrove_log'), nbtNames.join());
assert.ok(nbtNames.includes('minecraft:mangrove_leaves'), nbtNames.join());
assert.ok(!nbtNames.some((n) => n.includes('willow')), 'no Ashfox-only ids in Java NBT');
const willowLog = decodeStructureNbt(willow.nbt).palette.find(
  (e) => e.Name === 'minecraft:mangrove_log',
);
assert.equal(willowLog?.Properties?.axis, 'y', 'block state properties survive the mapping');
assert.ok(willow.grid.states.includes('minecraft:willow_log[axis=y]'), 'grid keeps the species');

// 14. Workspace compilation exposes design variants under stable design keys.
const workspaceConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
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

// `repeat` counts take param expressions down to 0: a 0/1 design flag gates a whole form, and
// the gated-off form neither writes cells (no air in the Java template) nor trips palette hygiene.
const gatedSource = (gate = 'sk', extraPalette = '') => `ashfox 1
structure gated_test {
  role = tree; origin_y = -2; seed = 7; density = 1;
  size = (9b, 10b, 9b);
  params { sk = 1; mk = 1 - sk; }
  export design oak_form {}
  export design birch_form { sk = 0; }
  palette { oak = "minecraft:oak_log"; oak_leaf = "minecraft:oak_leaves"; birch = "minecraft:birch_log"; birch_leaf = "minecraft:birch_leaves";${extraPalette} }
  repeat { axis = y; count = ${gate};
    limb { from = (4b, -2b, 4b); to = (4b, 6b, 4b); radius = 0; block = oak; }
    canopy { center = (4b, 6b, 4b); radii = (2, 2, 2); block = oak_leaf; density = 90; }
  }
  repeat { axis = y; count = mk;
    limb { from = (4b, -2b, 4b); to = (4b, 5b, 4b); radius = 0; block = birch; }
    canopy { center = (4b, 5b, 4b); radii = (3, 2, 3); block = birch_leaf; density = 90; }
  }
}`;
const gatedFile = 'trees/gated_test.ashfox';
const gated = compileStructureDesignVariants(
  gatedFile,
  unitsOf(gatedSource(), gatedFile),
  {},
  relPosix,
);
for (const [design, kept, gone] of [
  ['oak_form', 'minecraft:oak', 'minecraft:birch'],
  ['birch_form', 'minecraft:birch', 'minecraft:oak'],
] as const) {
  const p = gated.get(design)!;
  const placed = new Set([...p.grid.voxels].filter((v) => v > 0).map((v) => p.grid.states[v]!));
  assert.ok(
    [...placed].some((st) => st.startsWith(kept)),
    `${design} grows its own form`,
  );
  assert.ok(![...placed].some((st) => st.startsWith(gone)), `${design} emits no gated-off form`);
  assert.equal([...p.grid.voxels].filter((v) => v === 0).length, 0, `${design} writes no air`);
  const nbt = decodeStructureNbt(p.nbt);
  assert.ok(nbt.blocks.every((b) => nbt.palette[b.state]!.Name !== 'minecraft:air'));
  assert.equal(nbt.blocks.length, [...p.grid.voxels].filter((v) => v > 0).length);
}
// A zero count is a deterministic no-op: recompiling the gated-off design is byte-identical.
const regated = compileStructureDesignVariants(
  gatedFile,
  unitsOf(gatedSource(), gatedFile),
  {},
  relPosix,
);
for (const design of ['oak_form', 'birch_form']) {
  assert.deepEqual(regated.get(design)!.nbt, gated.get(design)!.nbt, `${design} is deterministic`);
}
const repeatErr = (source: string, kind: 'parse' | 'eval', expected: RegExp, what: string) =>
  assert.throws(
    () =>
      kind === 'parse'
        ? parseStructureSource(source, gatedFile)
        : compileStructureUnits(gatedFile, unitsOf(source, gatedFile), {}, relPosix),
    (e: unknown) =>
      e instanceof StructureInputError &&
      e.detail.file === gatedFile &&
      expected.test(`${e.detail.expected} ${e.detail.actual}`),
    what,
  );
// Literal counts 0 and 64 are the inclusive bounds; 65, -1 and 1.5 fail at parse time.
for (const literal of ['0', '64']) {
  assert.doesNotThrow(() => parseStructureSource(gatedSource(literal), gatedFile), literal);
}
for (const literal of ['65', '-1', '1.5']) {
  repeatErr(
    gatedSource(literal),
    'parse',
    new RegExp(`count 0\\.\\.64.*${literal.replace('.', '\\.')}/`),
    `literal repeat count ${literal} is rejected`,
  );
}
// Param counts are range-checked at evaluation; the error names the structure and the expression.
for (const [expr, got] of [
  ['mk - 1', '-1'],
  ['sk + 64', '65'],
] as const) {
  repeatErr(
    gatedSource(expr),
    'eval',
    new RegExp(
      `repeat count = \\(?${expr.replace('+', '\\+')}\\)? must be an integer in 0\\.\\.64, got ${got}`,
    ),
    `param repeat count ${expr} is range-checked`,
  );
}
// Gating only exempts keys the skipped ops reference; a never-referenced key still fails.
assert.throws(
  () =>
    compileStructureUnits(
      gatedFile,
      unitsOf(gatedSource('sk', ' stray = "minecraft:stone";'), gatedFile),
      {},
      relPosix,
    ),
  (e: unknown) =>
    e instanceof StructureInputError &&
    e.detail.code === 'structure.unused-palette' &&
    /"stray"/.test(String(e.detail.actual)),
  'never-referenced palette keys still fail hygiene',
);
// The same used-reference rule covers local prefabs: one placed only inside a gated-off repeat
// (and the prefab it places in turn) counts as used, while a prefab nothing places still fails.
const prefabGatedSource = (extraPrefab = '') => `ashfox 1
structure gated_test {
  role = tree; origin_y = -2; seed = 7; density = 1;
  size = (9b, 10b, 9b);
  params { sk = 1; mk = 1 - sk; }
  export design oak_form {}
  export design birch_form { sk = 0; }
  palette { oak = "minecraft:oak_log"; birch = "minecraft:birch_log"; birch_leaf = "minecraft:birch_leaves"; }
  prefab birch_crown { canopy { center = (4b, 5b, 4b); radii = (3, 2, 3); block = birch_leaf; density = 90; } }
  prefab birch_stem {
    limb { from = (4b, -2b, 4b); to = (4b, 5b, 4b); radius = 0; block = birch; }
    place birch_crown { at = (0b, 0b, 0b); rotate = 0; }
  }${extraPrefab}
  repeat { axis = y; count = sk;
    limb { from = (4b, -2b, 4b); to = (4b, 6b, 4b); radius = 0; block = oak; }
  }
  repeat { axis = y; count = mk; place birch_stem { at = (0b, 0b, 0b); rotate = 0; } }
}`;
const prefabGated = compileStructureDesignVariants(
  gatedFile,
  unitsOf(prefabGatedSource(), gatedFile),
  {},
  relPosix,
);
for (const [design, gone] of [
  ['oak_form', 'minecraft:birch'],
  ['birch_form', 'minecraft:oak'],
] as const) {
  const p = prefabGated.get(design)!;
  const placed = [...p.grid.voxels].filter((v) => v > 0).map((v) => p.grid.states[v]!);
  assert.ok(placed.length > 0, `${design} with a gated prefab compiles and grows`);
  assert.ok(!placed.some((st) => st.startsWith(gone)), `${design} skips its gated-off prefab`);
}
assert.throws(
  () =>
    compileStructureUnits(
      gatedFile,
      unitsOf(
        prefabGatedSource('\n  prefab stray_stump { set { at = (4b, 0b, 4b); block = oak; } }'),
        gatedFile,
      ),
      {},
      relPosix,
    ),
  (e: unknown) =>
    e instanceof StructureInputError &&
    e.detail.code === 'structure.unused-prefab' &&
    /"stray_stump"/.test(String(e.detail.actual)),
  'never-placed prefabs still fail unused-prefab hygiene',
);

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
  const leafTile = rasterizeLeafSpeciesTile('oak');
  const leafColors = new Set<string>();
  for (let i = 0; i < leafTile.length; i += 4) {
    if (leafTile[i + 3] === 255)
      leafColors.add(`${leafTile[i]},${leafTile[i + 1]},${leafTile[i + 2]}`);
  }
  let opaque = 0;
  for (let i = 0; i < png.rgba.length; i += 4) {
    if (png.rgba[i + 3] === 0) continue;
    assert.equal(png.rgba[i + 3], 255, 'cutout leaf alpha stays binary');
    assert.ok(leafColors.has(`${png.rgba[i]},${png.rgba[i + 1]},${png.rgba[i + 2]}`));
    opaque += 1;
  }
  assert.ok(opaque > 0, 'cutout atlas carries the oak leaf tile');
  console.log('treeops: role=tree limb/canopy/designs, tree audit and cutout GLB verified');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
