import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  checkWorkspaceModularity,
  compileDirectoryWorkspace,
  describeVirtualModule,
  filterVirtualLibraries,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  listVirtualLibraries,
  mergeVirtualLibraryFiles,
  resolveSourceImport,
  virtualLibraryLogicalPath,
  type DirectoryFile,
} from '../../src';
import { loadStdLibsCached } from '../support/stdlibs';
import { workspaceJson } from './asset/fixture';

const STD_DIR = path.join(path.resolve(__dirname, '../../../..'), 'packages/library/std');
const virtualLibs = loadStdLibsCached();
const stdSourceFiles = fs
  .readdirSync(STD_DIR, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ashfox'));
assert.ok(stdSourceFiles.length > 0, 'Expected stdlib sources under packages/library/std');
assert.equal(virtualLibs.size, stdSourceFiles.length);
assert.deepEqual(
  [...virtualLibs.keys()].filter((spec) => spec.startsWith('std/sprite/tile/')).sort(),
  [
    'std/sprite/tile/earth',
    'std/sprite/tile/flora',
    'std/sprite/tile/foliage',
    'std/sprite/tile/stone',
    'std/sprite/tile/wood',
  ],
);

// 1. Validate canonical specifiers, pure ashfox 1 headers, zero version suffixes, and "std/*" internal imports.
for (const [spec, source] of virtualLibs) {
  assert.equal(isVirtualLibrarySpecifier(spec), true);
  assert.equal(isStdLibraryLogicalPath(virtualLibraryLogicalPath(spec)), true);
  assert.match(source.trimStart(), /^ashfox 1\b/);
  assert.equal(/\b(?:ashfox2|v2|audio3)\b/.test(source), false, `Version suffix in ${spec}`);
  const desc = describeVirtualModule(spec, source);
  assert.ok(desc.exports.length > 0, `Expected exports in ${spec}`);
  for (const imp of desc.imports) {
    assert.ok(isVirtualLibrarySpecifier(imp), `Internal import must use "std/...": ${spec}`);
  }
}
assert.equal(isVirtualLibrarySpecifier('std/model/rig/biped'), true);
assert.equal(isVirtualLibrarySpecifier('std/model/rig/biped.ashfox'), false);
assert.equal(isVirtualLibrarySpecifier('std/../bad'), false);
assert.equal(isVirtualLibrarySpecifier('std/Model/Rig/Biped'), false);
assert.equal(
  virtualLibraryLogicalPath('std/model/rig/biped'),
  'library/std/model/rig/biped.ashfox',
);

// 2. Catalog & resolver APIs.
assert.deepEqual(
  listVirtualLibraries(virtualLibs).map((d) => d.specifier),
  [...virtualLibs.keys()].sort(),
);
assert.equal(filterVirtualLibraries(virtualLibs, 'vfx').length, 27);
assert.equal(filterVirtualLibraries(virtualLibs, 'sound/combat').length, 4);
assert.ok(
  describeVirtualModule('std/sound/foley/footstep', virtualLibs.get('std/sound/foley/footstep')!)
    .params.length >= 2,
);
const lookup = new Set(['library/std/model/rig/biped.ashfox', 'assets/models/hero.ashfox']);
assert.equal(
  resolveSourceImport('assets/models/hero.ashfox', 'std/model/rig/biped', lookup),
  'library/std/model/rig/biped.ashfox',
);
assert.equal(resolveSourceImport('assets/models/hero.ashfox', './missing.ashfox', lookup), null);
const merged = mergeVirtualLibraryFiles(
  [
    {
      path: 'assets/models/hero.ashfox',
      source: 'ashfox 1 model h { import "std/model/motion/humanoid/locomotion" as m; }',
    },
  ],
  virtualLibs,
  (p, s) => ({ path: p, source: s }),
);
assert.ok(merged.some((f) => f.path === 'library/std/model/motion/humanoid/locomotion.ashfox'));
assert.ok(merged.some((f) => f.path === 'library/std/model/rig/biped.ashfox'));

const compileOne = (
  entryName: string,
  entryPath: string,
  source: string,
  extraFiles: readonly DirectoryFile[] = [],
) =>
  compileDirectoryWorkspace(
    workspaceJson({
      name: 'stdlib_verify',
      pkgName: 'app',
      entries: [{ name: entryName, path: entryPath }],
    }),
    [{ path: `assets/${entryPath}`, source }, ...extraFiles],
    virtualLibs,
  );

const assertOk = (spec: string, entryName: string, entryPath: string, source: string) => {
  const res = compileOne(entryName, entryPath, source);
  assert.equal(res.ok, true, `Failed ${spec}: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`);
};

// 3. Core stdlib palettes, materials and hook schemas (component/motion/seq/tile/prefab/recipe compilation is gated by stdexport/compile.test.ts).
const minModelShell = (spec: string, surfaceDecl: string, compDecl: string, skinExpr: string) =>
  `ashfox 1\nmodel m {\n  import "${spec}" as lib;\n  settings { density = 16; forward = north; profile = prop; }\n  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }\n  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }\n  skeleton = S;\n  ${surfaceDecl}\n  ${compDecl}\n  use main : C { s = R; u = ${skinExpr}; }\n}`;

for (const [spec, design, s, b, l, withPbr] of [
  ['std/core/palette/medieval', 'GuildTimber', 'oak_shadow', 'oak_base', 'oak_light', false],
  ['std/core/palette/element', 'FlamePalette', 'flame_edge', 'flame_mid', 'ember_core', false],
  [
    'std/core/palette/nature',
    'WoodlandFoliage',
    'canopy_shadow',
    'canopy_base',
    'canopy_light',
    false,
  ],
  ['std/core/material/metal', 'MetalParams', 'iron_shadow', 'iron_base', 'iron_light', true],
  ['std/core/material/stone', 'StoneParams', 'cobble_shadow', 'cobble_base', 'cobble_light', true],
  ['std/core/material/fabric', 'FabricParams', 'linen_shadow', 'linen_base', 'linen_light', true],
] as const) {
  const mat = withPbr
    ? `material opaque { roughness = lib.${design}.roughness; normal_strength = lib.${design}.normal_strength; edge_wear = lib.${design}.edge_wear; }`
    : 'material = opaque;';
  assertOk(
    spec,
    'm',
    'models/m.ashfox',
    minModelShell(
      spec,
      `resource SC : surface_contract { chart box_part { layout = box; coverage = opaque; } material = opaque; }\n  surface surf: SC { ${mat} texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282828; tint = (lib.${design}.${s}, lib.${design}.${b}, lib.${design}.${l}); } chart box_part { layout = box; fill = tint; } } }`,
      'component C { requires rig s: R; requires surface u: SC; bind bone root to s.root; geometry { bone root { cube b { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.box_part; } } } }',
      'surf',
    ),
  );
}
assertOk(
  'std/core/material/wood',
  'm',
  'models/m.ashfox',
  minModelShell(
    'std/core/material/wood',
    '',
    'component C { requires rig s: R; requires surface u: lib.oak_timber; bind bone root to s.root; geometry { bone root { cube a { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.plank; } cube b { at = (-1u, 4u, -1u); size = (2u, 1u, 2u); surface = u.bark; } } } }',
    'lib.oak_timber',
  ),
);
assertOk(
  'std/core/material/crystal',
  'm',
  'models/m.ashfox',
  minModelShell(
    'std/core/material/crystal',
    'surface gem: lib.CrystalSurface { material double { roughness = lib.CrystalParams.roughness; metallic = lib.CrystalParams.metallic; normal_strength = lib.CrystalParams.normal_strength; edge_wear = lib.CrystalParams.edge_wear; } texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #281b3d; facet = (lib.CrystalParams.amethyst_shadow, lib.CrystalParams.amethyst_base, lib.CrystalParams.amethyst_light); } chart facet { layout = box; fill = facet; } chart core { layout = box; fill = facet; } } }',
    'component C { requires rig s: R; requires surface u: lib.CrystalSurface; bind bone root to s.root; geometry { bone root { cube a { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.facet; } cube b { at = (-1u, 4u, -1u); size = (2u, 1u, 2u); surface = u.core; } } } }',
    'gem',
  ),
);

for (const [spec, hookLine] of [
  ['world', 'anchor p : h.SpawnPoint { at = (2b, 1b, 2b); kind = npc; }'],
  ['combat', 'anchor p : h.ProjectileMuzzle { at = (2b, 1b, 2b); projectile_id = "arrow"; }'],
  ['loot', 'anchor p : h.LootChest { at = (2b, 1b, 2b); table = "dungeon/basic"; }'],
  ['director', 'anchor p : h.PanicEventTrigger { at = (2b, 1b, 2b); event_id = "raid"; }'],
  ['interaction', 'anchor p : h.Interactable { at = (2b, 1b, 2b); action = use; }'],
  ['npc', 'anchor p : h.NpcSpawn { at = (2b, 1b, 2b); npc_id = "merchant_01"; }'],
] as const) {
  assertOk(
    `std/core/hook/${spec}`,
    's',
    'structures/s.ashfox',
    `ashfox 1\nstructure s {\n  import "std/core/hook/${spec}" as h;\n  density = 1; seed = 7; size = (5b, 4b, 5b);\n  palette { stone = stone; }\n  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }\n  ${hookLine}\n}`,
  );
}

// 4. Local override precedence + byte-identical determinism.
const localOverride: DirectoryFile = {
  path: 'library/std/vfx/melee/slash.ashfox',
  source:
    'ashfox 1\nmodule slash { export resource OverrideArc : palette { core = #ffffff; mid = #ff4444; edge = #881111; smoke = #221111; } }',
};
const overrideEntry =
  'ashfox 1\nvfx fx {\n  import "std/vfx/melee/slash" as pal;\n  duration = 0.65s; fps = 30; loop = once; palette = pal.OverrideArc;\n  element arc : slash_arc { time = 0.08s..0.38s; blend = additive; radius = 7u..18u; arc = -85deg..105deg; pitch = 16deg; crossed = true; texture slash_streak { posterize = 4; bristles = 60%; seed = 11; } dissolve directional_wipe { frames = 9; edge_glow = core; } scale = 0.72 -> 1.08 ease_out -> 1.18; alpha = 0.4 -> 1.0 snap -> 0.0 ease_in; }\n  emitter sparks : voxel_burst { time = 0.1s..0.6s; seed = 7; count = 28; shape = cone(55deg, 3u); particle = shard; speed = 18u..34u; life = 0.25s..0.52s; gravity = -28u; drag = 1.4; turbulence = curl(1.8, 7u); ground { at = 0u; bounce = 45%; friction = 70%; } size_over_life = 1.2u -> 0.9u -> 0u; color_over_life = core -> mid -> edge; velocity_stretch = 1.4; blend = additive; }\n}';
const ovA = compileOne('fx', 'vfx/fx.ashfox', overrideEntry, [localOverride]);
const ovB = compileOne('fx', 'vfx/fx.ashfox', overrideEntry, [localOverride]);
assert.equal(ovA.ok && ovB.ok, true);
assert.equal(JSON.stringify(ovA), JSON.stringify(ovB));

// 5. modularityGuard: unused exports inside library/std/** permitted, unused import in consumer rejected, duplicate hint present.
const worldLibFile = {
  path: 'library/std/core/hook/world.ashfox',
  source: virtualLibs.get('std/core/hook/world')!,
};
const structWithHook = (extra: string) => ({
  path: 'assets/structures/a.ashfox',
  source: `ashfox 1\nstructure a {\n  import "std/core/hook/world" as w;\n  density = 1; seed = 1; size = (4b, 3b, 4b);\n  palette { st = stone; }\n  box { from = (0b, 0b, 0b); to = (3b, 0b, 3b); block = st; }\n  ${extra}\n}`,
});
const guardOk = checkWorkspaceModularity(
  [worldLibFile, structWithHook('anchor sp : w.SpawnPoint { at = (1b, 1b, 1b); kind = npc; }')],
  { unusedSeverity: 'error' },
);
assert.equal(guardOk.ok, true);
assert.equal(guardOk.diagnostics.length, 0);

const unusedImport = checkWorkspaceModularity([worldLibFile, structWithHook('')], {
  unusedSeverity: 'error',
});
assert.equal(unusedImport.ok, false);
assert.ok(unusedImport.diagnostics.some((d) => d.code === 'modular.unused-import'));

const dupLines = Array.from(
  { length: 12 },
  (_, i) => `  set { at = (${i % 3}b, 1b, ${Math.floor(i / 3)}b); block = st; }`,
).join('\n');
const dupWarn = checkWorkspaceModularity([
  {
    path: 'assets/structures/a.ashfox',
    source: `ashfox 1\nstructure a { density = 1; seed = 1; size = (5b, 4b, 5b); palette { st = stone; } export prefab P {\n${dupLines}\n} }`,
  },
  {
    path: 'assets/structures/b.ashfox',
    source: `ashfox 1\nstructure b { density = 1; seed = 2; size = (5b, 4b, 5b); palette { st = stone; } export prefab Q {\n${dupLines}\n} }`,
  },
]);
const dupDiag = dupWarn.diagnostics.find((d) => d.code === 'modular.duplicate-boilerplate');
assert.ok(dupDiag, 'Expected duplicate-boilerplate diagnostic');
assert.match(dupDiag.hint ?? dupDiag.message, /ashfox library std list/);
