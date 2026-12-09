import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  decodePngBytesRgba,
  exportStructureGltfResolved,
  parseStructureSource,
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
