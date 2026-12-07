import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compileDirectoryWorkspace,
  describeVirtualModule,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '../../src';

const STD_DIR = path.join(path.resolve(__dirname, '../../../..'), 'library', 'std');

const loadStdLibs = (): Map<string, string> => {
  const out = new Map<string, string>();
  const walk = (dir: string, rel = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, next);
      else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
        const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
        if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
      }
    }
  };
  walk(STD_DIR);
  return out;
};

const virtualLibs = loadStdLibs();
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
const THEME_SPECS = [['std/core/theme/test_kingdom', 'gable', 'timber_room']] as const;

const buildFiveDomainWorkspace = (themeSpec: string) => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'theme_five_domain',
    packages: [
      {
        name: 'world',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [
            { name: 'pillar', path: 'models/pillar.ashfox' },
            { name: 'keep', path: 'structures/keep.ashfox' },
            { name: 'crest', path: 'sprites/crest.ashfox' },
            { name: 'aura', path: 'vfx/aura.ashfox' },
            { name: 'chime', path: 'sounds/chime.ashfox' },
          ],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const files: DirectoryFile[] = [
    {
      path: 'assets/models/pillar.ashfox',
      source: `ashfox 1
model pillar {
  import "${themeSpec}" as theme;
  settings { density = 16; forward = north; profile = prop; }
  rig contract R { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S implements R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  surface contract SC { chart body box { coverage = opaque; } material = opaque; }
  surface surf: SC {
    material opaque {
      roughness = theme.ThemePbr.stone_roughness;
      metallic = theme.ThemePbr.stone_metallic;
    }
    texture atlas {
      density = 2; background = void; background_alpha = 255;
      palette {
        void = theme.ThemePalette.stone_shadow;
        stone = (theme.ThemePalette.stone_shadow, theme.ThemePalette.stone_base, theme.ThemePalette.stone_light);
      }
      chart body box { fill = stone; }
    }
  }
  component Body {
    requires rig s: R; requires surface u: SC;
    bind bone root to s.root;
    geometry { bone root { cube b { origin = (-2u, 0u, -2u); size = (4u, 8u, 4u); surface = u.body; } } }
  }
  use Body as main { s = R; u = surf; }
}`,
    },
    {
      path: 'assets/structures/keep.ashfox',
      source: `ashfox 1
structure keep {
  import "${themeSpec}" as theme;
  density = 1; seed = 7; size = (9b, 9b, 9b);
  params { arch_trim = theme.ThemeArch.trim_profile; }
  palette {
    wall = "minecraft:deepslate_bricks";
    stair = "minecraft:deepslate_brick_stairs[facing=north,half=bottom]";
    ridge = "minecraft:deepslate_brick_slab[type=bottom]";
  }
  box { from = (1b, 0b, 1b); to = (7b, 4b, 7b); block = wall; }
  roof { style = theme.ThemeArch.roof_style; axis = z; from = (1b, 5b, 1b); to = (7b, 7b, 7b); stair = stair; ridge = ridge; }
}`,
    },
    {
      path: 'assets/sprites/crest.ashfox',
      source: `ashfox 1
sprite crest {
  import "${themeSpec}" as theme;
  profile = item; canvas = (128px, 128px); palette {}
  material metal_coat {
    ramp { mode = auto; base = theme.ThemePalette.metal_base; preset = metal; }
  }
  material accent_coat {
    ramp { mode = auto; base = theme.ThemePalette.accent; preset = gem; }
  }
  rect badge { x = 16px; y = 16px; width = 96px; height = 96px; material = metal_coat; shade { form = bevel; light = top_left; contrast = 2; axis = [(16px, 16px), (112px, 112px)]; } }
  ellipse jewel { cx = 64px; cy = 64px; rx = 24px; ry = 24px; material = accent_coat; shade { form = round; light = top_left; contrast = 2; } }
}`,
    },
    {
      path: 'assets/vfx/aura.ashfox',
      source: `ashfox 1
vfx aura {
  import "${themeSpec}" as theme;
  duration = 0.6s; fps = 30; loop = once; palette = theme.ThemeVfx;
  element ring : slash_arc {
    at = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg;
    texture slash_streak { posterize = 4; bristles = 50%; seed = 9; }
    dissolve directional_wipe { frames = 8; edge_glow = core; }
    scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0;
  }
  element wave : ring {
    at = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4;
    texture magic_circle { runes = 12; rings = 3; seed = 9; }
    scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0;
  }
}`,
    },
    {
      path: 'assets/sounds/chime.ashfox',
      source: `ashfox 1
sound chime {
  import "${themeSpec}" as theme;
  import "std/sound/ui/chime" as ui;
  profile = ui; duration = 0.6s; seed = 42;
  space { preset = theme.ThemeArch.acoustic_space; mix = 0.25; }
  seq play { start = 10ms; step a { voice = ui.bell_chime; at = 0s; duration = 450ms; } }
  variants { main = 1; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
    },
  ];
  return compileDirectoryWorkspace(cfg, files, testThemeLibs);
};

for (const [spec, expectedRoof] of THEME_SPECS) {
  const res = buildFiveDomainWorkspace(spec);
  assert.equal(
    res.ok,
    true,
    `5-domain theme compile failed (${spec}): ${JSON.stringify(res.ok ? [] : res.diagnostics)}`,
  );
  if (!res.ok) continue;
  assert.equal(res.products.length, 5);
  const kinds = new Set(res.products.map((p) => p.kind));
  assert.deepEqual([...kinds].sort(), ['model', 'sound', 'sprite', 'structure', 'vfx']);
  const structure = res.products.find((p) => p.kind === 'structure');
  assert.ok(structure && structure.kind === 'structure');
  assert.ok(structure.structure.grid.roofCount >= 1, `Expected roof from ${expectedRoof}`);
}

// Regression checks for compound child theme imports, prefab design resolution, and deferred VFX local palettes.
const edgeCfg = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
  name: 'theme_edge_cases',
  packages: [
    {
      name: 'world',
      root: 'assets',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [
          { name: 'child_tower', path: 'structures/child_tower.ashfox' },
          { name: 'prefab_keep', path: 'structures/prefab_keep.ashfox' },
          { name: 'compound_fort', path: 'structures/compound_fort.ashfox' },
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
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const edgeFiles: DirectoryFile[] = [
  {
    path: 'assets/structures/child_tower.ashfox',
    source: `ashfox 1
structure child_tower {
  import "std/core/theme/medieval_kingdom" as theme;
  density = 1; seed = 3; size = (5b, 7b, 5b);
  palette {
    wall = "minecraft:cobblestone";
    stair = "minecraft:cobblestone_stairs[facing=north,half=bottom]";
    ridge = "minecraft:cobblestone_slab[type=bottom]";
  }
  box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; }
  roof { style = theme.ThemeArch.roof_style; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; }
}`,
  },
  {
    path: 'assets/structures/prefab_keep.ashfox',
    source: `ashfox 1
structure prefab_keep {
  import "std/core/theme/medieval_kingdom" as theme;
  density = 1; seed = 4; size = (9b, 9b, 9b);
  palette {
    wall = "minecraft:deepslate_bricks";
    stair = "minecraft:deepslate_brick_stairs[facing=north,half=bottom]";
    ridge = "minecraft:deepslate_brick_slab[type=bottom]";
  }
  prefab hall_roof {
    box { from = (1b, 0b, 1b); to = (7b, 4b, 7b); block = wall; }
    roof { style = theme.ThemeArch.roof_style; axis = z; from = (1b, 5b, 1b); to = (7b, 7b, 7b); stair = stair; ridge = ridge; }
  }
  place hall_roof { at = (0b, 0b, 0b); rotate = 0; }
}`,
  },
  {
    path: 'assets/structures/compound_fort.ashfox',
    source: `ashfox 1
structure compound_fort {
  import "./child_tower.ashfox" as wing;
  density = 1; seed = 5; size = (12b, 9b, 8b);
  palette { ground = "minecraft:stone_bricks"; }
  box { from = (0b, 0b, 0b); to = (11b, 0b, 7b); block = ground; }
  compound_place wing { at = (1b, 1b, 1b); rotate = 0; }
}`,
  },
  {
    path: 'assets/vfx/deferred_vfx.ashfox',
    source: `ashfox 1
vfx deferred_vfx {
  import "std/core/theme/test_kingdom" as theme;
  duration = 0.6s; fps = 30; loop = once;
  palette FrostLocal {
    core = theme.ThemeVfx.core;
    mid = theme.ThemeVfx.mid;
    edge = theme.ThemeVfx.outer;
    smoke = theme.ThemeVfx.smoke;
  }
  element ring : slash_arc {
    at = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg;
    texture slash_streak { posterize = 4; bristles = 50%; seed = 9; }
    dissolve directional_wipe { frames = 8; edge_glow = core; }
    scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0;
  }
  element wave : ring {
    at = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4;
    texture magic_circle { runes = 12; rings = 3; seed = 9; }
    scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0;
  }
}`,
  },
  {
    path: 'assets/vfx/palette_lib.ashfox',
    source: `ashfox 1
module palette_lib {
  import "std/core/theme/test_kingdom" as theme;
  export palette NeonExported {
    core = theme.ThemeVfx.core;
    mid = theme.ThemeVfx.mid;
    edge = theme.ThemeVfx.outer;
    smoke = theme.ThemeVfx.smoke;
  }
}`,
  },
  {
    path: 'assets/vfx/exported_palette_vfx.ashfox',
    source: `ashfox 1
vfx exported_palette_vfx {
  import "./palette_lib.ashfox" as lib;
  duration = 0.6s; fps = 30; loop = once; palette = lib.NeonExported;
  element ring : slash_arc {
    at = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg;
    texture slash_streak { posterize = 4; bristles = 50%; seed = 9; }
    dissolve directional_wipe { frames = 8; edge_glow = core; }
    scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0;
  }
  element wave : ring {
    at = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4;
    texture magic_circle { runes = 12; rings = 3; seed = 9; }
    scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0;
  }
}`,
  },
  {
    path: 'assets/module/design_a.ashfox',
    source: `ashfox 1
module design_a {
  export design Shape { bevel: ratio = 0.2; duration: second = 0.45s; }
}`,
  },
  {
    path: 'assets/module/design_b.ashfox',
    source: `ashfox 1
module design_b {
  export design Shape { bevel: ratio = 0.8; duration: second = 0.8s; }
}`,
  },
  {
    path: 'assets/module/mod_a.ashfox',
    source: `ashfox 1
module mod_a {
  import "./design_a.ashfox" as theme;
  export element ring_a : ring {
    at = 0.05s..0.45s; blend = additive; radius = 2u..12u; segments = 24; bevel = theme.Shape.bevel;
    texture magic_circle { runes = 12; rings = 3; seed = 9; }
    scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0;
  }
  export recipe rec_a {
    duration = theme.Shape.duration; fps = 30; loop = once;
    element arc_rec : slash_arc { at = 0.05s..0.38s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }
    element el_rec : ring { at = 0.05s..0.42s; blend = additive; radius = 2u..12u; segments = 24; bevel = theme.Shape.bevel; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; }
  }
}`,
  },
  {
    path: 'assets/module/mod_b.ashfox',
    source: `ashfox 1
module mod_b {
  import "./design_b.ashfox" as theme;
  export element arc_b : slash_arc {
    at = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg;
    texture slash_streak { posterize = 4; bristles = 50%; seed = 9; }
    dissolve directional_wipe { frames = 8; edge_glow = core; }
    scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0;
  }
  export element ring_b : ring {
    at = 0.08s..0.52s; blend = additive; radius = 2u..10u; segments = 24; bevel = theme.Shape.bevel;
    texture magic_circle { runes = 12; rings = 3; seed = 7; }
    scale = 0.5 -> 1.1; alpha = 0.3 -> 0.9 -> 0.0;
  }
}`,
  },
  {
    path: 'assets/vfx/scoped_alias_vfx.ashfox',
    source: `ashfox 1
vfx scoped_alias_vfx {
  import "../module/mod_a.ashfox" as ma;
  import "../module/mod_b.ashfox" as mb;
  import "../module/design_b.ashfox" as theme;
  import "std/core/theme/test_kingdom" as frost;
  duration = 0.6s; fps = 30; loop = once; palette = frost.ThemeVfx;
  element el_a : ma.ring_a { }
  element el_arc : mb.arc_b { }
  element el_b : mb.ring_b { }
  element el_ovr : ma.ring_a { bevel = theme.Shape.bevel; }
}`,
  },
  {
    path: 'assets/vfx/rec_vfx.ashfox',
    source: `ashfox 1
vfx rec_vfx {
  import "../module/mod_a.ashfox" as ma;
  import "../module/design_b.ashfox" as theme;
  import "std/core/theme/test_kingdom" as frost;
  palette = frost.ThemeVfx;
  use ma.rec_a;
  element caller_el : ma.ring_a { bevel = theme.Shape.bevel; }
}`,
  },
  {
    path: 'assets/module/mod_c.ashfox',
    source: `ashfox 1\nmodule mod_c {\n  import "std/core/theme/test_kingdom" as theme;\n  export recipe rec_pal {\n    duration = 0.5s; fps = 30; loop = once; palette = theme.ThemeVfx;\n    element arc : slash_arc { at = 0.05s..0.38s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }\n    element el_pal : ring { at = 0.05s..0.42s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; }\n  }\n}`,
  },
  {
    path: 'assets/vfx/rec_pal_vfx.ashfox',
    source: `ashfox 1\nvfx rec_pal_vfx {\n  import "../module/mod_c.ashfox" as mc;\n  import "std/core/theme/test_kingdom" as theme;\n  use mc.rec_pal;\n}`,
  },
  {
    path: 'assets/sounds/voice_mat_design.ashfox',
    source: `ashfox 1
module voice_mat_design {
  export design MaterialSpec {
    kind: string = "iron";
  }
}`,
  },
  {
    path: 'assets/sounds/voice_design_sfx.ashfox',
    source: `ashfox 1
sound voice_design_sfx {
  import "./voice_mat_design.ashfox" as mat;
  profile = impact; duration = 0.5s; seed = 11;
  voice strike : modal_plate {
    material = mat.MaterialSpec.kind;
    pitch = 420hz; size = 1.0; hardness = 0.9; damping = 0.5; brightness = 0.7; modes = 12;
    gain { env = ad; attack = 4ms; peak = 0.9; curve = exp; }
  }
  seq play { start = 5ms; step hit { voice = strike; at = 0s; duration = 350ms; } }
  variants { main = 1; }
  master { gain = 0db; peak = -1.5db; limit = true; }
}`,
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
  assert.ok(
    prefabProduct &&
      prefabProduct.kind === 'structure' &&
      prefabProduct.structure.grid.roofCount >= 1,
  );
  const deferredVfx = getVfx('deferred_vfx');
  const exportedVfx = getVfx('exported_palette_vfx');
  const scopedVfx = getVfx('scoped_alias_vfx');
  const recVfx = getVfx('rec_vfx');
  const recPalVfx = getVfx('rec_pal_vfx');
  assert.ok(deferredVfx?.kind === 'vfx' && deferredVfx.vfx.palette.core === '#fff1b8');
  assert.ok(exportedVfx?.kind === 'vfx' && exportedVfx.vfx.palette.core === '#fff1b8');
  assert.ok(scopedVfx?.kind === 'vfx');
  const [p0, , p2, p3] = scopedVfx.recipe.elements.map((e) => e.primitive);
  assert.equal(p0?.kind === 'ring' ? p0.bevelHeight : undefined, 0.2);
  assert.equal(p2?.kind === 'ring' ? p2.bevelHeight : undefined, 0.8);
  assert.equal(p3?.kind === 'ring' ? p3.bevelHeight : undefined, 0.8);
  assert.ok(recVfx?.kind === 'vfx' && recVfx.recipe.durationSeconds === 0.45);
  assert.ok(recPalVfx?.kind === 'vfx' && recPalVfx.vfx.palette.core === '#fff1b8');
}

const badRoofCfg = edgeCfg.replace(
  /"entries":\[.*?\],"modules":\[.*?\]/,
  '"entries":[{"name":"bad_roof","path":"structures/bad_roof.ashfox"}],"modules":[]',
);
const badRoofSrc = `ashfox 1
structure bad_roof {
  density = 1; seed = 1; size = (5b, 7b, 5b);
  palette { wall = "minecraft:cobblestone"; stair = "minecraft:cobblestone_stairs[facing=north,half=bottom]"; ridge = "minecraft:cobblestone_slab[type=bottom]"; }
  box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; }
  roof { style = typo.ThemeArch.roof_style; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; }
}`;
const badRoof = compileDirectoryWorkspace(
  badRoofCfg,
  [{ path: 'assets/structures/bad_roof.ashfox', source: badRoofSrc }],
  virtualLibs,
);
assert.equal(badRoof.ok, false);
if (!badRoof.ok) {
  assert.match(badRoof.diagnostics[0]?.message ?? '', /Invalid resolved roof style/);
}

console.log('themes 5-domain coherence ok');
