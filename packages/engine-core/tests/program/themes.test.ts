import assert from 'node:assert/strict';
import { compileDirectoryWorkspace, describeVirtualModule, type DirectoryFile } from '../../src';
import { loadStdLibsCached } from '../support/stdlibs';
import { workspaceJson } from './asset/fixture';

const virtualLibs = loadStdLibsCached();
const MEDIEVAL_SRC = virtualLibs.get('std/core/theme/medieval_kingdom') ?? '';
assert.ok(
  describeVirtualModule('std/core/theme/medieval_kingdom', MEDIEVAL_SRC).exports.some(
    (e) => e.name === 'ThemeArch',
  ),
);
const testThemeLibs = new Map(virtualLibs).set(
  'std/core/theme/test_kingdom',
  'ashfox 1\nmodule test_kingdom { export design ThemePalette { stone_shadow: color = #484c54; stone_base: color = #7c828c; stone_light: color = #adb3bd; metal_base: color = #636b78; accent: color = #cfa042; } export design ThemePbr { stone_roughness: ratio = 0.82; stone_metallic: ratio = 0.0; } export design ThemeVfx { core: color = #fff1b8; mid: color = #eb7a28; outer: color = #9e2d1b; smoke: color = #3a2b29; } export design ThemeArch { roof_style: string = "gable"; trim_profile: string = "medieval"; acoustic_space: string = "timber_room"; } }',
);

const SLASH =
  'time = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0;';
const RING = (bevel = '0.4', seed = 9) =>
  `time = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = ${bevel}; texture magic_circle { runes = 12; rings = 3; seed = ${seed}; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0;`;
const VFX_PAIR = `element ring : slash_arc { ${SLASH} }\n  element wave : ring { ${RING()} }`;
const THEME_PAL =
  'core = theme.ThemeVfx.core; mid = theme.ThemeVfx.mid; edge = theme.ThemeVfx.outer; smoke = theme.ThemeVfx.smoke;';

// 1. Five-domain theme compilation across model, structure, sprite, vfx, and sound.
{
  const themeSpec = 'std/core/theme/test_kingdom';
  const cfg = workspaceJson({
    name: 'theme_five_domain',
    pkgName: 'world',
    entries: [
      { name: 'pillar', path: 'models/pillar.ashfox' },
      { name: 'keep', path: 'structures/keep.ashfox' },
      { name: 'crest', path: 'sprites/crest.ashfox' },
      { name: 'aura', path: 'vfx/aura.ashfox' },
      { name: 'chime', path: 'sounds/chime.ashfox' },
    ],
  });
  const files: DirectoryFile[] = [
    {
      path: 'assets/models/pillar.ashfox',
      source: `ashfox 1\nmodel pillar {\n  import "${themeSpec}" as theme;\n  settings { density = 16; forward = north; profile = prop; }\n  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }\n  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }\n  skeleton = S;\n  resource SC : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }\n  surface surf: SC { material opaque { roughness = theme.ThemePbr.stone_roughness; metallic = theme.ThemePbr.stone_metallic; } texture atlas { density = 2; background = void; background_alpha = 255; palette { void = theme.ThemePalette.stone_shadow; stone = (theme.ThemePalette.stone_shadow, theme.ThemePalette.stone_base, theme.ThemePalette.stone_light); } chart body { layout = box; fill = stone; } } }\n  component Body { requires rig s: R; requires surface u: SC; bind bone root to s.root; geometry { bone root { cube b { at = (-2u, 0u, -2u); size = (4u, 8u, 4u); surface = u.body; } } } }\n  use main : Body { s = R; u = surf; }\n}`,
    },
    {
      path: 'assets/structures/keep.ashfox',
      source: `ashfox 1\nstructure keep {\n  import "${themeSpec}" as theme;\n  density = 1; seed = 7; size = (9b, 9b, 9b); params { arch_trim = theme.ThemeArch.trim_profile; }\n  palette { wall = deepslate_bricks; stair = deepslate_brick_stairs(facing = north, half = bottom); ridge = deepslate_brick_slab(type = bottom); }\n  box { from = (1b, 0b, 1b); to = (7b, 4b, 7b); block = wall; }\n  roof { style = theme.ThemeArch.roof_style; axis = z; from = (1b, 5b, 1b); to = (7b, 7b, 7b); stair = stair; ridge = ridge; }\n}`,
    },
    {
      path: 'assets/sprites/crest.ashfox',
      source: `ashfox 1\nsprite crest {\n  import "${themeSpec}" as theme;\n  profile = item; canvas = (128px, 128px);\n  resource metal_coat : material { ramp { mode = auto; base = theme.ThemePalette.metal_base; preset = metal; } }\n  resource accent_coat : material { ramp { mode = auto; base = theme.ThemePalette.accent; preset = gem; } }\n  rect badge { at = (16px, 16px); size = (96px, 96px); material = metal_coat; shade { form = bevel; light = top_left; contrast = 2; axis = [(16px, 16px), (112px, 112px)]; } }\n  ellipse jewel { at = (64px, 64px); rx = 24px; ry = 24px; material = accent_coat; shade { form = round; light = top_left; contrast = 2; } }\n}`,
    },
    {
      path: 'assets/vfx/aura.ashfox',
      source: `ashfox 1\nvfx aura { import "${themeSpec}" as theme; duration = 0.6s; fps = 30; loop = once; palette = theme.ThemeVfx; ${VFX_PAIR} }`,
    },
    {
      path: 'assets/sounds/chime.ashfox',
      source: `ashfox 1\nsound chime { import "${themeSpec}" as theme; import "std/sound/ui/chime" as ui; profile = ui; duration = 0.6s; seed = 42; space { preset = theme.ThemeArch.acoustic_space; mix = 0.25; } seq play { start = 10ms; step a { voice = ui.bell_chime; at = 0s; duration = 450ms; } } variants { main = 1; } master { gain = 0db; peak = -1.5db; limit = true; } }`,
    },
  ];
  const res = compileDirectoryWorkspace(cfg, files, testThemeLibs);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (res.ok) {
    assert.equal(res.products.length, 5);
    assert.deepEqual([...new Set(res.products.map((p) => p.kind))].sort(), [
      'model',
      'sound',
      'sprite',
      'structure',
      'vfx',
    ]);
    const st = res.products.find((p) => p.kind === 'structure');
    assert.ok(st?.kind === 'structure' && st.structure.grid.roofCount >= 1);
  }
}

// 2. Prefab design resolution, deferred/exported VFX palettes, scoped alias overrides, and sound design refs.
const edgeCfg = workspaceJson({
  name: 'theme_edge_cases',
  pkgName: 'world',
  entries: [
    { name: 'child_tower', path: 'structures/child_tower.ashfox' },
    { name: 'prefab_keep', path: 'structures/prefab_keep.ashfox' },
    { name: 'deferred_vfx', path: 'vfx/deferred_vfx.ashfox' },
    { name: 'exported_palette_vfx', path: 'vfx/exported_palette_vfx.ashfox' },
    { name: 'scoped_alias_vfx', path: 'vfx/scoped_alias_vfx.ashfox' },
    { name: 'rec_vfx', path: 'vfx/rec_vfx.ashfox' },
    { name: 'rec_pal_vfx', path: 'vfx/rec_pal_vfx.ashfox' },
    { name: 'voice_design_sfx', path: 'sounds/voice_design_sfx.ashfox' },
  ],
  modules: [
    { subpath: './palette_lib', path: 'vfx/palette_lib.ashfox' },
    { subpath: './design_a', path: 'module/design_a.ashfox' },
    { subpath: './design_b', path: 'module/design_b.ashfox' },
    { subpath: './mod_a', path: 'module/mod_a.ashfox' },
    { subpath: './mod_b', path: 'module/mod_b.ashfox' },
    { subpath: './mod_c', path: 'module/mod_c.ashfox' },
    { subpath: './voice_mat_design', path: 'sounds/voice_mat_design.ashfox' },
  ],
});
const edgeFiles: DirectoryFile[] = [
  {
    path: 'assets/structures/child_tower.ashfox',
    source:
      'ashfox 1\nstructure child_tower { import "std/core/theme/medieval_kingdom" as theme; density = 1; seed = 3; size = (5b, 7b, 5b); palette { wall = cobblestone; stair = cobblestone_stairs(facing = north, half = bottom); ridge = cobblestone_slab(type = bottom); } box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; } roof { style = theme.ThemeArch.roof_style; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; } }',
  },
  {
    path: 'assets/structures/prefab_keep.ashfox',
    source:
      'ashfox 1\nstructure prefab_keep { import "std/core/theme/medieval_kingdom" as theme; density = 1; seed = 4; size = (9b, 9b, 9b); palette { wall = deepslate_bricks; stair = deepslate_brick_stairs(facing = north, half = bottom); ridge = deepslate_brick_slab(type = bottom); } prefab hall_roof { box { from = (1b, 0b, 1b); to = (7b, 4b, 7b); block = wall; } roof { style = theme.ThemeArch.roof_style; axis = z; from = (1b, 5b, 1b); to = (7b, 7b, 7b); stair = stair; ridge = ridge; } } place hall_roof { at = (0b, 0b, 0b); rotate = 0; } }',
  },
  {
    path: 'assets/vfx/deferred_vfx.ashfox',
    source: `ashfox 1\nvfx deferred_vfx { import "std/core/theme/test_kingdom" as theme; duration = 0.6s; fps = 30; loop = once; palette FrostLocal { ${THEME_PAL} } ${VFX_PAIR} }`,
  },
  {
    path: 'assets/vfx/palette_lib.ashfox',
    source: `ashfox 1\nmodule palette_lib { import "std/core/theme/test_kingdom" as theme; export resource NeonExported : palette { ${THEME_PAL} } }`,
  },
  {
    path: 'assets/vfx/exported_palette_vfx.ashfox',
    source: `ashfox 1\nvfx exported_palette_vfx { import "./palette_lib.ashfox" as lib; duration = 0.6s; fps = 30; loop = once; palette = lib.NeonExported; ${VFX_PAIR} }`,
  },
  {
    path: 'assets/module/design_a.ashfox',
    source:
      'ashfox 1\nmodule design_a { export design Shape { bevel: ratio = 0.2; duration: second = 0.45s; } }',
  },
  {
    path: 'assets/module/design_b.ashfox',
    source:
      'ashfox 1\nmodule design_b { export design Shape { bevel: ratio = 0.8; duration: second = 0.8s; } }',
  },
  {
    path: 'assets/module/mod_a.ashfox',
    source: `ashfox 1\nmodule mod_a { import "./design_a.ashfox" as theme; export element ring_a : ring { ${RING('theme.Shape.bevel')} } export recipe rec_a { duration = theme.Shape.duration; fps = 30; loop = once; element arc_rec : slash_arc { ${SLASH} } element el_rec : ring { ${RING('theme.Shape.bevel')} } } }`,
  },
  {
    path: 'assets/module/mod_b.ashfox',
    source: `ashfox 1\nmodule mod_b { import "./design_b.ashfox" as theme; export element arc_b : slash_arc { ${SLASH} } export element ring_b : ring { ${RING('theme.Shape.bevel', 7)} } }`,
  },
  {
    path: 'assets/vfx/scoped_alias_vfx.ashfox',
    source:
      'ashfox 1\nvfx scoped_alias_vfx { import "../module/mod_a.ashfox" as ma; import "../module/mod_b.ashfox" as mb; import "../module/design_b.ashfox" as theme; import "std/core/theme/test_kingdom" as frost; duration = 0.6s; fps = 30; loop = once; palette = frost.ThemeVfx; element el_a : ma.ring_a {} element el_arc : mb.arc_b {} element el_b : mb.ring_b {} element el_ovr : ma.ring_a { bevel = theme.Shape.bevel; } }',
  },
  {
    path: 'assets/vfx/rec_vfx.ashfox',
    source:
      'ashfox 1\nvfx rec_vfx { import "../module/mod_a.ashfox" as ma; import "../module/design_b.ashfox" as theme; import "std/core/theme/test_kingdom" as frost; palette = frost.ThemeVfx; use ma.rec_a; element caller_el : ma.ring_a { bevel = theme.Shape.bevel; } }',
  },
  {
    path: 'assets/module/mod_c.ashfox',
    source: `ashfox 1\nmodule mod_c { import "std/core/theme/test_kingdom" as theme; export recipe rec_pal { duration = 0.5s; fps = 30; loop = once; palette = theme.ThemeVfx; ${VFX_PAIR} } }`,
  },
  {
    path: 'assets/vfx/rec_pal_vfx.ashfox',
    source:
      'ashfox 1\nvfx rec_pal_vfx { import "../module/mod_c.ashfox" as mc; import "std/core/theme/test_kingdom" as theme; use mc.rec_pal; }',
  },
  {
    path: 'assets/sounds/voice_mat_design.ashfox',
    source:
      'ashfox 1\nmodule voice_mat_design { export design MaterialSpec { kind: string = "iron"; } }',
  },
  {
    path: 'assets/sounds/voice_design_sfx.ashfox',
    source:
      'ashfox 1\nsound voice_design_sfx { import "./voice_mat_design.ashfox" as mat; profile = impact; duration = 0.5s; seed = 11; voice strike : material { material = mat.MaterialSpec.kind; pitch = 420hz; size = 1.0; hardness = 0.9; damping = 0.5; brightness = 0.7; modes = 12; gain { env = ad; attack = 4ms; peak = 0.9; curve = exp; } } seq play { start = 5ms; step hit { voice = strike; at = 0s; duration = 350ms; } } variants { main = 1; } master { gain = 0db; peak = -1.5db; limit = true; } }',
  },
];
const edgeRes = compileDirectoryWorkspace(edgeCfg, edgeFiles, testThemeLibs);
assert.equal(edgeRes.ok, true, edgeRes.ok ? '' : JSON.stringify(edgeRes.diagnostics));
if (edgeRes.ok) {
  const getVfx = (n: string) =>
    edgeRes.products.find((p) => p.kind === 'vfx' && p.entry.entryName === n);
  const prefabProduct = edgeRes.products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === 'prefab_keep',
  );
  assert.ok(prefabProduct?.kind === 'structure' && prefabProduct.structure.grid.roofCount >= 1);
  for (const name of ['deferred_vfx', 'exported_palette_vfx', 'rec_pal_vfx']) {
    const v = getVfx(name);
    assert.ok(v?.kind === 'vfx' && v.vfx.palette.core === '#fff1b8', name);
  }
  const scopedVfx = getVfx('scoped_alias_vfx');
  assert.ok(scopedVfx?.kind === 'vfx');
  const [p0, , p2, p3] = scopedVfx.recipe.elements.map((e) => e.primitive);
  assert.equal(p0?.kind === 'ring' ? p0.bevelHeight : undefined, 0.2);
  assert.equal(p2?.kind === 'ring' ? p2.bevelHeight : undefined, 0.8);
  assert.equal(p3?.kind === 'ring' ? p3.bevelHeight : undefined, 0.8);
  const recVfx = getVfx('rec_vfx');
  assert.ok(recVfx?.kind === 'vfx' && recVfx.recipe.durationSeconds === 0.45);
}

const badRoof = compileDirectoryWorkspace(
  workspaceJson({
    name: 'bad_roof',
    pkgName: 'world',
    entries: [{ name: 'bad_roof', path: 'structures/bad_roof.ashfox' }],
  }),
  [
    {
      path: 'assets/structures/bad_roof.ashfox',
      source:
        'ashfox 1\nstructure bad_roof { density = 1; seed = 1; size = (5b, 7b, 5b); palette { wall = cobblestone; stair = cobblestone_stairs(facing = north, half = bottom); ridge = cobblestone_slab(type = bottom); } box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; } roof { style = typo.ThemeArch.roof_style; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; } }',
    },
  ],
  virtualLibs,
);
assert.equal(badRoof.ok, false);
if (!badRoof.ok) assert.match(badRoof.diagnostics[0]?.message ?? '', /Invalid resolved roof style/);

console.log('themes 5-domain coherence ok');
