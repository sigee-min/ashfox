import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from '../../src';
import type { DirectoryFile } from '../../src/project/directory/contract';

const ws = (
  entries: readonly { readonly name: string; readonly path: string }[],
  modules: readonly { readonly subpath: string; readonly path: string }[],
): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'crossdesign_test',
    packages: [
      {
        name: 'world',
        root: 'assets',
        manifest: { format: 'ashfox-package', version: 1, entries, modules, dependencies: [] },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const baseSrc = `ashfox 1
module base_mod {
  export design Base {
    tone: color = #dcf7fc;
    width: unit = 4u;
    px_inset: texel = 4px;
    roof: string = "hip";
    mat: string = "iron";
    dur: second = 0.3s;
  }
}`;

const midSrc = `ashfox 1
module mid_mod {
  import "./base.ashfox" as base;
  export design Derived {
    tone: color = base.Base.tone;
    scaled: unit = base.Base.width * 2;
    scaled_ratio_mul: texel = 4px * 50%;
    scaled_ratio_div: texel = 4px / 50%;
    ratio_div_plain: ratio = 50% / 2;
    x_px: texel = 4px;
    builtin_min: unit = min(base.Base.width, 8u);
    builtin_clamp: unit = clamp(12u, 2u, 6u);
    builtin_texel: texel = texels(2u, 2);
    builtin_abs: unit = abs(-4u);
    builtin_vec_x: unit = vec2(4u, 8u).x;
    rect_local: texel_rect = (Derived.x_px, Derived.x_px, Derived.x_px, Derived.x_px);
    rect_cross: texel_rect = (base.Base.px_inset, Derived.builtin_texel, base.Base.px_inset, 4px);
    roof: string = base.Base.roof;
    mat: string = base.Base.mat;
    dur: second = base.Base.dur * 2;
    core: color = base.Base.tone;
    mid: color = #6bc8e3;
    outer: color = #3469a6;
    smoke: color = #273854;
    check cross_width = Derived.scaled == 8u;
    check cross_tone = base.Base.tone == #dcf7fc;
    check cross_dur = Derived.dur > 400ms;
    check builtin_min_plain = min(1, 2) == 1;
    check builtin_min = Derived.builtin_min == 4u;
    check builtin_clamp = Derived.builtin_clamp == 6u;
    check builtin_abs = Derived.builtin_abs == 4u;
    check builtin_vec_x = Derived.builtin_vec_x == 4u;
    check ratio_mul = Derived.scaled_ratio_mul == 2px;
    check ratio_div = Derived.scaled_ratio_div == 8px;
    check ratio_plain_div = Derived.ratio_div_plain == 25%;
  }
}`;

const spriteSrc = `ashfox 1
sprite cross_sp {
  import "../module/mid.ashfox" as theme;
  export material frame { ramp { mode = auto; base = #7a8fa8; preset = metal; } }
  profile = ui_9slice; canvas = (128px, 128px);
  slice = theme.Derived.rect_local;
  palette {}
  round_rect dot { x = 16px; y = 16px; width = 96px; height = 96px; radius = 6px; material = frame; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; axis = [(16px, 16px), (112px, 112px)]; } }
}`;

const spriteCrossTupleSrc = `ashfox 1
sprite cross_sp_tuple {
  import "../module/mid.ashfox" as theme;
  export material frame { ramp { mode = auto; base = #8fa8c2; preset = metal; } }
  profile = ui_9slice; canvas = (128px, 128px);
  slice = theme.Derived.rect_cross;
  palette {}
  round_rect dot2 { x = 16px; y = 16px; width = 96px; height = 96px; radius = 6px; material = frame; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; axis = [(16px, 16px), (112px, 112px)]; } }
}`;

const structureSrc = `ashfox 1
structure cross_st {
  import "../module/mid.ashfox" as theme;
  density = 1; seed = 1; size = (5b, 7b, 5b);
  palette { wall = "minecraft:cobblestone"; stair = "minecraft:cobblestone_stairs[facing=north,half=bottom]"; ridge = "minecraft:cobblestone_slab[type=bottom]"; }
  box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; }
  roof { style = theme.Derived.roof; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; }
}`;

const vfxSrc = `ashfox 1
vfx cross_fx {
  import "../module/mid.ashfox" as theme;
  duration = theme.Derived.dur; fps = 30; loop = once; palette = theme.Derived;
  element arc : slash_arc { at = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }
  element w : ring { at = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; }
  emitter sparks : voxel_burst { at = 0.08s..0.42s; count = 36; life = 0.25s..0.4s; speed = 2u..5u; shape = cone(50deg, 2u); size_over_life = 1.4u -> 0.8u; seed = 9; color_over_life = core -> mid -> edge; }
}`;

const soundSrc = `ashfox 1
sound cross_sd {
  import "../module/mid.ashfox" as theme;
  profile = impact; duration = 0.5s; seed = 7;
  voice strike : modal_plate { material = theme.Derived.mat; pitch = 420hz; size = 1.0; hardness = 0.9; damping = 0.5; brightness = 0.7; modes = 12; gain { env = ad; attack = 4ms; peak = 0.9; curve = exp; } }
  seq play { start = 5ms; step hit { voice = strike; at = 0s; duration = 300ms; } }
  variants { main = 1; } master { gain = 0db; peak = -1.5db; limit = true; }
}`;

const baseMods = [
  { subpath: './base', path: 'module/base.ashfox' },
  { subpath: './mid', path: 'module/mid.ashfox' },
];
const files: DirectoryFile[] = [
  { path: 'assets/module/base.ashfox', source: baseSrc },
  { path: 'assets/module/mid.ashfox', source: midSrc },
  { path: 'assets/sprites/cross_sp.ashfox', source: spriteSrc },
  { path: 'assets/sprites/cross_sp_tuple.ashfox', source: spriteCrossTupleSrc },
  { path: 'assets/structures/cross_st.ashfox', source: structureSrc },
  { path: 'assets/vfx/cross_fx.ashfox', source: vfxSrc },
  { path: 'assets/sounds/cross_sd.ashfox', source: soundSrc },
];

const res = compileDirectoryWorkspace(
  ws(
    [
      { name: 'cross_sp', path: 'sprites/cross_sp.ashfox' },
      { name: 'cross_sp_tuple', path: 'sprites/cross_sp_tuple.ashfox' },
      { name: 'cross_st', path: 'structures/cross_st.ashfox' },
      { name: 'cross_fx', path: 'vfx/cross_fx.ashfox' },
      { name: 'cross_sd', path: 'sounds/cross_sd.ashfox' },
    ],
    baseMods,
  ),
  files,
);
assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
if (res.ok) {
  const spLocal = res.products.find((p) => p.kind === 'sprite' && p.entry.entryName === 'cross_sp');
  const spCross = res.products.find(
    (p) => p.kind === 'sprite' && p.entry.entryName === 'cross_sp_tuple',
  );
  assert.deepEqual(spLocal?.kind === 'sprite' ? spLocal.sprite.nineSlice : undefined, {
    left: 4,
    right: 4,
    top: 4,
    bottom: 4,
  });
  assert.deepEqual(spCross?.kind === 'sprite' ? spCross.sprite.nineSlice : undefined, {
    left: 4,
    right: 4,
    top: 4,
    bottom: 4,
  });
  const fx = res.products.find((p) => p.kind === 'vfx');
  assert.ok(fx?.kind === 'vfx');
  assert.equal(fx.vfx.palette.core, '#dcf7fc');
  assert.equal(fx.recipe.durationSeconds, 0.6);
}

const deadImportMid = midSrc.replace(
  'import "./base.ashfox" as base;',
  'import "./base.ashfox" as base;\n  import "./base.ashfox" as unused_dep;',
);
const unusedRes = compileDirectoryWorkspace(
  ws([{ name: 'cross_sp', path: 'sprites/cross_sp.ashfox' }], baseMods),
  [
    { path: 'assets/module/base.ashfox', source: baseSrc },
    { path: 'assets/module/mid.ashfox', source: deadImportMid },
    { path: 'assets/sprites/cross_sp.ashfox', source: spriteSrc },
  ],
);
assert.equal(unusedRes.ok, false);
if (!unusedRes.ok) {
  assert.match(JSON.stringify(unusedRes.diagnostics), /unused-import/);
}

const badCheckMid = midSrc.replace(
  'check cross_width = Derived.scaled == 8u;',
  'check cross_width = Derived.scaled == 99u;',
);
const badCheckRes = compileDirectoryWorkspace(
  ws([{ name: 'cross_sp', path: 'sprites/cross_sp.ashfox' }], baseMods),
  [
    { path: 'assets/module/base.ashfox', source: baseSrc },
    { path: 'assets/module/mid.ashfox', source: badCheckMid },
    { path: 'assets/sprites/cross_sp.ashfox', source: spriteSrc },
  ],
);
assert.equal(badCheckRes.ok, false);
if (!badCheckRes.ok) {
  assert.match(JSON.stringify(badCheckRes.diagnostics), /design check|design-check/i);
}

const badSoundCheckRes = compileDirectoryWorkspace(
  ws([{ name: 'cross_sd', path: 'sounds/cross_sd.ashfox' }], baseMods),
  [
    { path: 'assets/module/base.ashfox', source: baseSrc },
    {
      path: 'assets/module/mid.ashfox',
      source: midSrc.replace('Derived.dur > 400ms', 'Derived.dur > 10s'),
    },
    { path: 'assets/sounds/cross_sd.ashfox', source: soundSrc },
  ],
);
assert.equal(badSoundCheckRes.ok, false);
if (!badSoundCheckRes.ok) {
  assert.match(JSON.stringify(badSoundCheckRes.diagnostics), /design check|design-check/i);
}

const badSoundUnevalRes = compileDirectoryWorkspace(
  ws([{ name: 'cross_sd', path: 'sounds/cross_sd.ashfox' }], baseMods),
  [
    { path: 'assets/module/base.ashfox', source: baseSrc },
    {
      path: 'assets/module/mid.ashfox',
      source: midSrc.replace('Derived.dur > 400ms', 'base.Base.nonexistent == 1'),
    },
    { path: 'assets/sounds/cross_sd.ashfox', source: soundSrc },
  ],
);
assert.equal(badSoundUnevalRes.ok, false);
if (!badSoundUnevalRes.ok) {
  assert.match(JSON.stringify(badSoundUnevalRes.diagnostics), /design check|design-check/i);
}

console.log('cross-module derived design resolution tests ok');
