'use strict';
/**
 * Working project-only foliage override syntax (no std copy, new block, or leaf_blocks mutation):
 *
 *   ashfox 1
 *   module my_leaves {
 *     import "std/world/tree/species" as sp;
 *     export design crimson_tex : leaf_cluster {
 *       seed = 4242; shape = lobed; density = 0.85; leaf_scale = 0.95; relief = 0.014;
 *       twig_color = #443322; ramp = [#7a1828, #9e2438, #bf384d, #d95468];
 *       roughness = { base = 0.86; from_height = -0.28; }; translucency = 0.34;
 *     }
 *     export design crimson_crown : surface {
 *       tiles = [crimson_crown_tile]; finish = stone; relief_pattern = none; contact = foliage;
 *       texture = crimson_tex; material = foliage;
 *       flags = { foliage = true; wet = true; snow = true; };
 *     }
 *     export design street_ovr : tree_override {
 *       species = sp.urban_street_tree;
 *       leaves = crimson_crown; // optional height = (10, 10);
 *     }
 *   }
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { surfaceIndex } from '../../src/compiler/surface/surfaceLookup';
import { resolveSpeciesTrees } from '../../src/compiler/world/leafSelection';
import { resolveTreeStamp } from '../../src/compiler/world/treeStamp';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseGlbJson } from '../support/glb';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { loadStdLibsCached } from '../support/stdlibs';
import { testTreePackage } from '../support/trees';

const stdLibs = loadStdLibsCached();
const stdKeys = ['std/world/tree/species', 'std/world/leaf/canopy', 'std/world/surface/structure'];
const stdHash = () =>
  stdKeys.map((k) => crypto.createHash('sha256').update(stdLibs.get(k)!).digest('hex')).join(':');
const stdBefore = stdHash();

const pkg = (ids: string[]) => testTreePackage(ids).files.map((f) => [f.path, f.source] as const);
const treeFiles = pkg(['urban_street_tree', 'orchard_tree', 'blossom_maple', 'alpine_snag']);
const worldFiles = (extra: ReadonlyArray<readonly [string, string]>) => {
  const files = new Map(
    [...stdLibs].map(([s, src]) => {
      const p = virtualLibraryLogicalPath(s);
      return [p, { path: p, source: src }] as const;
    }),
  );
  for (const [p, src] of extra) files.set(p, { path: p, source: src });
  return files;
};

const crimsonTex = `export design crimson_tex : leaf_cluster {
  size = 32px; seed = 4242; shape = lobed; density = 0.85; leaf_scale = 0.95; relief = 0.014;
  twig_color = #443322; ramp = [#7a1828, #9e2438, #bf384d, #d95468];
  roughness = { base = 0.86; from_height = -0.28; }; translucency = 0.34;
}`;
const crimsonSurf = (
  foliage = true,
  tex = 'crimson_tex',
  id = 'crimson_crown',
  tiles = 'crimson_crown_tile',
  extra = '',
) =>
  `export design ${id} : surface { tiles = [${tiles}]; finish = stone; relief_pattern = none; contact = foliage; ${extra}texture = ${tex}; material = foliage; flags = { foliage = ${foliage}; wet = true; snow = true; }; }`;
const ovrMod = (body: string) =>
  `ashfox 1 module l_ovr { import "std/world/tree/species" as sp; import "std/world/tree/species" as sp2; ${body} }`;
const makeWorld = (imp = '', extraPoi = '') => `ashfox 1
world probe {
  import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;
  import "../structures/trees/orchard_tree.ashfox" as orchard_tree;
  import "../structures/trees/blossom_maple.ashfox" as blossom_maple;
  import "../structures/trees/alpine_snag.ashfox" as alpine_snag;
  ${imp}
  terrain { size = 64u; chunk_size = 64u; seed = 7; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 60; elevation = 12; climate = temperate; blend = 0; }
  poi st { asset = urban_street_tree; at = (0.5, 0.5); }
  poi oc { asset = orchard_tree; at = (12.5, 0.5); }
  poi bm { asset = blossom_maple; at = (-12.5, 0.5); }
  poi sn { asset = alpine_snag; at = (0.5, 12.5); }
  ${extraPoi}
}`;

const crimsonBody = `${crimsonTex} ${crimsonSurf()} export design s : tree_override { species = sp.urban_street_tree; leaves = crimson_crown; }`;
const baseFiles = worldFiles([
  ...treeFiles,
  ['assets/worlds/base.ashfox', makeWorld()],
  ['assets/module/l_ovr.ashfox', ovrMod(crimsonBody)],
  ['assets/worlds/ovr.ashfox', makeWorld('import "../module/l_ovr.ashfox" as l_ovr;')],
  [
    'assets/module/h_ovr.ashfox',
    ovrMod('export design h : tree_override { species = sp.urban_street_tree; height = (8, 8); }'),
  ],
  ['assets/worlds/h_only.ashfox', makeWorld('import "../module/h_ovr.ashfox" as h_ovr;')],
  [
    'assets/module/both_ovr.ashfox',
    ovrMod(
      `${crimsonTex} ${crimsonSurf()} export design b : tree_override { species = sp.urban_street_tree; height = (10, 10); leaves = crimson_crown; }`,
    ),
  ],
  ['assets/worlds/both.ashfox', makeWorld('import "../module/both_ovr.ashfox" as both_ovr;')],
  [
    'assets/module/snag_ovr.ashfox',
    ovrMod(
      `${crimsonTex} ${crimsonSurf()} export design sn : tree_override { species = sp.alpine_snag; leaves = crimson_crown; }`,
    ),
  ],
  ['assets/worlds/snag.ashfox', makeWorld('import "../module/snag_ovr.ashfox" as snag_ovr;')],
]);

const def = prepareDirectoryWorld(baseFiles, 'assets/worlds/base.ashfox', []).world;
const ovr = prepareDirectoryWorld(baseFiles, 'assets/worlds/ovr.ashfox', []).world;
const sib = prepareDirectoryWorld(baseFiles, 'assets/worlds/base.ashfox', []).world;
const hOnly = prepareDirectoryWorld(baseFiles, 'assets/worlds/h_only.ashfox', []).world;
const both = prepareDirectoryWorld(baseFiles, 'assets/worlds/both.ashfox', []).world;
const snag = prepareDirectoryWorld(baseFiles, 'assets/worlds/snag.ashfox', []).world;

// Default multi-color street & blossom palettes and explicit provenance.
assert.equal(def.growth.species.urban_street_tree!.leafOverride, null);
assert.equal(def.growth.species.urban_street_tree!.defaultLeafSpecies, 'linden_urban');
assert.deepEqual(
  def.trees!.urban_street_tree!.map((v) => v.palette.filter((p) => p.endsWith('_leaves'))),
  [['linden_urban_leaves'], ['linden_urban_leaves'], ['ginkgo_gold_leaves'], ['oak_leaves']],
);
assert.ok(def.trees!.blossom_maple!.some((v) => v.palette.includes('maple_autumn_leaves')));
assert.ok(def.trees!.blossom_maple!.some((v) => v.palette.includes('sakura_leaves')));
assert.ok(def.trees!.alpine_snag!.some((v) => v.canopyClearanceM === null));

// Project-only leaves override preserves geometry, bark axes, sibling species, and sibling world.
const ovrMeta = ovr.growth.species.urban_street_tree!;
assert.equal(ovrMeta.defaultLeafSpecies, 'linden_urban');
assert.deepEqual(ovrMeta.leafOverride, {
  surface: 'crimson_crown',
  file: 'assets/module/l_ovr.ashfox',
});
def.trees!.urban_street_tree!.forEach((dv, i) => {
  const ov = ovr.trees!.urban_street_tree![i]!;
  assert.ok(ov.palette.includes('crimson_crown'), ov.design);
  assert.ok(
    ov.palette.every((p) => !p.endsWith('_leaves')),
    ov.design,
  );
  assert.deepEqual(ov.grain, dv.grain, ov.design);
  assert.deepEqual(ov.cells, dv.cells, ov.design);
  assert.deepEqual(ov.trunk, dv.trunk, ov.design);
  assert.equal(ov.heightM, dv.heightM, ov.design);
  assert.equal(ov.canopyClearanceM, dv.canopyClearanceM, ov.design);
});
assert.ok(ovr.trees!.orchard_tree!.every((v) => v.palette.includes('oak_leaves')));
assert.deepEqual(sib.trees!.urban_street_tree, def.trees!.urban_street_tree);

// Height-only preserves leaves; combined applies both; leafless snag stays leafless.
assert.equal(resolveTreeStamp(hOnly, 'urban_street_tree', 0, 0).kind, 'ok');
const hs = resolveTreeStamp(hOnly, 'urban_street_tree', 0, 0);
assert.ok(hs.kind === 'ok' && hs.plan.variant.heightM === 8);
assert.ok(hOnly.trees!.urban_street_tree!.some((v) => v.palette.includes('ginkgo_gold_leaves')));
const bs = resolveTreeStamp(both, 'urban_street_tree', 0, 0);
assert.ok(bs.kind === 'ok' && bs.plan.variant.heightM === 10);
assert.ok(bs.plan.variant.palette.includes('crimson_crown'));
for (let i = 0; i < def.trees!.alpine_snag!.length; i += 1) {
  const dv = def.trees!.alpine_snag![i]!;
  const sv = snag.trees!.alpine_snag![i]!;
  if (dv.canopyClearanceM === null) assert.deepEqual(sv, dv, dv.design);
  else assert.ok(sv.palette.includes('crimson_crown'), dv.design);
}

// Export path: distinct leaf code, crimson atlas pixels, and non-empty GLB chunk LODs.
const ovrTable = sourceTable(ovr);
const defTable = sourceTable(def);
const ovrCode = ovrTable.leaves.codes.get('crimson_crown')!;
const defCode = defTable.leaves.codes.get('linden_urban_leaves')!;
assert.ok(ovrCode > 0 && defCode > 0);
assert.equal(ovrTable.records[ovrTable.leaves.slots[ovrCode - 1]!]!.id, 'crimson_crown');
assert.notEqual(ovrTable.leaves.codes.get('crimson_crown'), ovrTable.leaves.codes.get('Crown_oak'));
assert.deepEqual(ovrTable.records[ovrTable.leaves.slots[ovrCode - 1]!]!.recipe.value.ramp, [
  '#7a1828',
  '#9e2438',
  '#bf384d',
  '#d95468',
]);
const ovrBundle = buildWorldGltfBundle(ovr);
const defBundle = buildWorldGltfBundle(def);
const tileMeanRgb = (bundle: typeof ovrBundle, layerId: string) => {
  const idx = bundle.surfaceIds.indexOf(layerId);
  if (idx < 0) return null;
  const doc = parseGlbJson(bundle.chunks[0]!.glbBytes);
  const raw = (doc.materials ?? []).find((m) => m.extras?.ashfoxTerrainArray)?.extras
    ?.ashfoxTerrainArray;
  assert.ok(raw && 'cols' in raw && 'tilePx' in raw, 'expected ashfoxTerrainArray metadata');
  const cols = Number(raw.cols);
  const tilePx = Number(raw.tilePx);
  const tex = bundle.textures.find((t) => t.path.endsWith('terrain_base.png'))!;
  const png = decodePngBytesRgba(tex.bytes)!;
  const [x0, y0] = [(idx % cols) * tilePx, Math.floor(idx / cols) * tilePx];
  let [r, g, b, n] = [0, 0, 0, 0];
  for (let y = y0; y < y0 + tilePx; y += 1) {
    for (let x = x0; x < x0 + tilePx; x += 1) {
      const i = (y * png.width + x) * 4;
      if (png.rgba[i + 3]! > 200) {
        r += png.rgba[i]!;
        g += png.rgba[i + 1]!;
        b += png.rgba[i + 2]!;
        n += 1;
      }
    }
  }
  return n > 0 ? [r / n, g / n, b / n] : null;
};
const ovrRgb = tileMeanRgb(ovrBundle, 'crimson_crown');
assert.ok(
  ovrRgb && ovrRgb[0]! > ovrRgb[1]! * 1.5 && ovrRgb[0]! > ovrRgb[2]! * 1.2,
  `rgb=${ovrRgb}`,
);
assert.equal(tileMeanRgb(defBundle, 'crimson_crown'), null);
assert.ok(ovrBundle.chunks.length > 0 && ovrBundle.chunks.every((c) => c.glbBytes.length > 0));

// Invalid inputs: empty, disjoint/alias duplicates, unknown, wrong alias, non-foliage, wrong recipe, retired tree_height.
const texSrc = `export design non_leaf_tex : surface_texture { source = procedural; size = 64px; seed = 7; relief = 0.01; roughness = { base = 0.8; }; ramp = [#404040, #606060]; layers = [{ kernel = fbm; scale = 26; octaves = 2; amount = 1; }]; }`;
const invalidCases: readonly [string, string, object][] = [
  [
    'empty',
    'export design a : tree_override { species = sp.urban_street_tree; }',
    /height or leaves/,
  ],
  [
    'disjoint-dup',
    `${crimsonTex} ${crimsonSurf()} export design a : tree_override { species = sp.urban_street_tree; height = (10, 10); } export design b : tree_override { species = sp.urban_street_tree; leaves = crimson_crown; }`,
    /Ambiguous tree_override/,
  ],
  [
    'alias-dup',
    `${crimsonTex} ${crimsonSurf()} export design a : tree_override { species = sp.urban_street_tree; leaves = crimson_crown; } export design b : tree_override { species = sp2.urban_street_tree; height = (9, 9); }`,
    /Ambiguous tree_override/,
  ],
  [
    'unknown-surface',
    'export design a : tree_override { species = sp.urban_street_tree; leaves = no_such_surface; }',
    /Unknown surface record/,
  ],
  [
    'wrong-alias',
    `${crimsonTex} ${crimsonSurf()} export design a : tree_override { species = sp.urban_street_tree; leaves = sp.crimson_crown; }`,
    /Unknown surface record/,
  ],
  [
    'non-foliage',
    `${crimsonTex} ${crimsonSurf(false)} export design a : tree_override { species = sp.urban_street_tree; leaves = crimson_crown; }`,
    /missing flags\.foliage/,
  ],
  [
    'wrong-size',
    `${crimsonTex.replace('32px', '48px')} ${crimsonSurf()} export design a : tree_override { species = sp.urban_street_tree; leaves = crimson_crown; }`,
    {
      diagnostics: [
        {
          file: 'assets/module/bad.ashfox',
          code: 'surface.resolution',
          message: 'crimson_tex.size must be one of 16 | 32 | 64 | 128 | 256 | 512, received 48.',
        },
      ],
    },
  ],
  [
    'wrong-recipe',
    `${texSrc} ${crimsonSurf(true, 'non_leaf_tex')} export design a : tree_override { species = sp.urban_street_tree; leaves = crimson_crown; }`,
    /expected leaf_cluster/,
  ],
  [
    'retired-tree-height',
    'export design a : tree_height { species = sp.urban_street_tree; height = (9, 9); }',
    /tree_height|Unknown|schema/i,
  ],
  [
    'leaf-id-collision',
    `${crimsonTex} ${crimsonSurf(true, 'crimson_tex', 'oak_leaves', 'crimson_tile_a')} export design a : tree_override { species = sp.urban_street_tree; leaves = oak_leaves; }`,
    /oak_leaves.*oak_leaves.*assets\/module\/bad\.ashfox.*Crown_oak.*std\/world\/surface\/structure\.ashfox/,
  ],
  [
    'leaf-tile-collision-before',
    `${crimsonTex} ${crimsonSurf(true, 'crimson_tex', 'A_crimson', 'oak_leaves')} export design a : tree_override { species = sp.urban_street_tree; leaves = A_crimson; }`,
    /oak_leaves.*A_crimson.*assets\/module\/bad\.ashfox.*Crown_oak.*std\/world\/surface\/structure\.ashfox/,
  ],
  [
    'leaf-tile-collision-after',
    `${crimsonTex} ${crimsonSurf(true, 'crimson_tex', 'z_crimson', 'oak_leaves')} export design a : tree_override { species = sp.urban_street_tree; leaves = z_crimson; }`,
    /oak_leaves.*z_crimson.*assets\/module\/bad\.ashfox.*Crown_oak.*std\/world\/surface\/structure\.ashfox/,
  ],
];
for (const [label, body, pattern] of invalidCases) {
  const files = worldFiles([
    ...treeFiles,
    ['assets/module/bad.ashfox', ovrMod(body)],
    ['assets/worlds/bad.ashfox', makeWorld('import "../module/bad.ashfox" as bad;')],
  ]);
  assert.throws(() => prepareDirectoryWorld(files, 'assets/worlds/bad.ashfox', []), pattern, label);
}

// Declaration-order independence on ID and tile collisions, plus same-owner alias control.
const crown = def.surfaces.find((s) => s.id === 'Crown_oak')!;
const clashBase = { ...crown, file: 'assets/module/clash.ashfox' };
for (const [label, clash] of [
  [
    'id',
    { ...clashBase, id: 'oak_leaves', value: { ...crown.value, tiles: ['t'], leaf_blocks: [] } },
  ],
  [
    'tile',
    {
      ...clashBase,
      id: 'z_clash',
      value: { ...crown.value, tiles: ['oak_leaves'], leaf_blocks: [] },
    },
  ],
] as const) {
  const diag = (surfaces: typeof def.surfaces) => {
    try {
      surfaceIndex({ id: label, surfaces });
    } catch (err) {
      if (err instanceof Error && 'diagnostics' in err) return err.diagnostics;
      throw err;
    }
    assert.fail(`expected ${label} conflict`);
  };
  const [a, b] = [diag([crown, clash]), diag([clash, crown])];
  assert.deepEqual(a, b, label);
  const text = JSON.stringify(a);
  for (const token of ['oak_leaves', 'Crown_oak', clash.id, crown.file, clash.file])
    assert.ok(text.includes(token), `${label} missing ${token}: ${text}`);
}
const aliasBody = `${crimsonTex} ${crimsonSurf(true, 'crimson_tex', 'alias_crown', 'alias_crown_tile, alias_crown_leaf', 'leaf_blocks = [alias_crown_leaf]; ')} export design b_alias : block { palette_key = alias_crown_leaf; form = foliage; surface = alias_crown_tile; minecraft = "oak_leaves"; layer = cutout; } export design a : tree_override { species = sp.urban_street_tree; leaves = alias_crown; }`;
const aliasWorld = prepareDirectoryWorld(
  worldFiles([
    ...treeFiles,
    ['assets/module/alias.ashfox', ovrMod(aliasBody)],
    ['assets/worlds/alias.ashfox', makeWorld('import "../module/alias.ashfox" as alias;')],
  ]),
  'assets/worlds/alias.ashfox',
  [],
).world;
const aliasTable = sourceTable(aliasWorld);
const aliasCode = aliasTable.leaves.codes.get('alias_crown')!;
assert.equal(aliasTable.leaves.codes.get('alias_crown_tile'), aliasCode);
assert.equal(aliasTable.leaves.codes.get('alias_crown_leaf'), aliasCode);
assert.equal(aliasTable.records[aliasTable.leaves.slots[aliasCode - 1]!]!.id, 'alias_crown');
assert.ok(aliasWorld.trees!.urban_street_tree!.every((v) => v.palette.includes('alias_crown')));
assert.ok(aliasWorld.trees!.orchard_tree!.every((v) => v.palette.includes('oak_leaves')));

// Direct catalog resolution rejects bad leafOverride with its source file.
const badGrowth = {
  ...def.growth,
  species: {
    ...def.growth.species,
    urban_street_tree: {
      ...def.growth.species.urban_street_tree!,
      leafOverride: { surface: 'missing_crown', file: 'assets/module/direct.ashfox' },
    },
  },
};
assert.throws(
  () => resolveSpeciesTrees(badGrowth, def.trees, def.surfaces),
  (err: unknown) =>
    String(err).includes('missing_crown') &&
    err instanceof Error &&
    'diagnostics' in err &&
    JSON.stringify(err.diagnostics).includes('direct.ashfox'),
);
assert.equal(stdHash(), stdBefore, 'std files unchanged');
console.log('speciesleaves: tree_override, palette isolation, atlas, GLB and diagnostics ok');
