import './soundscope';
import assert from 'node:assert/strict';
import { inspectNativeSource, validateCapturePreview } from '../../src';
import { compileDirectoryWorkspace, testCameraResolver } from '../support/camera';
import { MINIMAL_RIG_SKELETON, workspaceJson } from './asset/fixture';

const compile = (
  entries: readonly { readonly name: string; readonly path: string }[],
  files: readonly { readonly path: string; readonly source: string }[],
  modules: readonly { readonly subpath: string; readonly path: string }[] = [],
) =>
  compileDirectoryWorkspace(
    workspaceJson({ name: 'decl-test', pkgName: 'p', entries, modules }),
    files,
  );

const soundMod = `ashfox 1
module tones {
  params { hz = 640hz; }
  export voice ping : material { material = bell; pitch = hz; damping = 0.35; modes = 8; highpass = 120hz; lowpass = 6000hz; gain = smooth(0: 0 -> 0.05: 0.8 -> 1: 0); }
}`;
const soundEntry = `ashfox 1
sound bell {
  import "../module/tones.ashfox" as t { hz = 720hz; };
  outputs = [wav];
  preview default { size = (320, 160); variant = main; }
  profile = ui; duration = 0.5s; sample_rate = 48000hz; seed = 7;
  seq chime { step hit { voice = t.ping; at = 0s; duration = 350ms; } }
  variants { main = 1; } playback = oneshot; master { gain = -12db; peak = -3db; }
}`;
const tonesMod = [{ subpath: './tones', path: 'module/tones.ashfox' }] as const;
const compiledSound = compile(
  [{ name: 'bell', path: 'sounds/bell.ashfox' }],
  [
    { path: 'assets/sounds/bell.ashfox', source: soundEntry },
    { path: 'assets/module/tones.ashfox', source: soundMod },
  ],
  tonesMod,
);
assert.equal(
  compiledSound.ok,
  true,
  compiledSound.ok ? '' : JSON.stringify(compiledSound.diagnostics),
);
assert.equal(compiledSound.products[0]!.kind, 'sound');
assert.deepEqual(compiledSound.products[0]!.declarations.outputs, [{ format: 'wav' }]);
assert.deepEqual(compiledSound.products[0]!.declarations.previews, [
  { name: 'default', width: 320, height: 160, variant: 'main' },
]);

const noiseBody = `profile = ui; duration = 0.4s; seed = 1;
  voice v : noise { color = white; highpass = 100hz; lowpass = 3000hz; gain = smooth(0: 0 -> 0.05: 0.8 -> 1: 0); }
  seq s { step k { voice = v; at = 0s; duration = 300ms; } }
  variants { main = 1; } master { gain = -12db; peak = -3db; }`;
const deadSoundImport = compile(
  [{ name: 'bell', path: 'sounds/bell.ashfox' }],
  [
    {
      path: 'assets/sounds/bell.ashfox',
      source: `ashfox 1\nsound bell {\n  import "../module/tones.ashfox" as t;\n  ${noiseBody}\n}`,
    },
    { path: 'assets/module/tones.ashfox', source: soundMod },
  ],
  tonesMod,
);
assert.ok(
  !deadSoundImport.ok && /sound\.unused-import/.test(deadSoundImport.diagnostics[0]!.message),
);

const badSoundOut = compile(
  [{ name: 'bad', path: 'sounds/bad.ashfox' }],
  [
    {
      path: 'assets/sounds/bad.ashfox',
      source: `ashfox 1\nsound bad { outputs = [glb]; ${noiseBody} }`,
    },
  ],
);
assert.ok(
  !badSoundOut.ok && /does not match sound asset/.test(badSoundOut.diagnostics[0]!.message),
);

const duckMod = `ashfox 1
module duck_kit {
  params { lvl = 0.75; }
  export voice hit : noise { color = white; highpass = 120hz; lowpass = 6000hz; gain { env = ad; attack = 4ms; peak = lvl; } }
  export voice bed : noise { color = brown; highpass = 60hz; lowpass = 800hz; duck { by = hit; amount = 40%; release_ms = 50ms; } gain { env = ad; attack = 5ms; peak = lvl; } }
}`;
const duckCompiled = compile(
  [{ name: 'layered', path: 'sounds/layered.ashfox' }],
  [
    {
      path: 'assets/sounds/layered.ashfox',
      source: `ashfox 1\nsound layered { import "../module/duck_kit.ashfox" as kit { lvl = 0.85; }; profile = foley; duration = 0.45s; seed = 9; seq main { step a { voice = kit.hit; at = 0s; duration = 200ms; } step b { voice = kit.bed; at = 0s; duration = 350ms; } } variants { main = 1; } master { gain = 0db; peak = -2db; } }`,
    },
    { path: 'assets/module/duck_kit.ashfox', source: duckMod },
  ],
  [{ subpath: './duck_kit', path: 'module/duck_kit.ashfox' }],
);
assert.equal(
  duckCompiled.ok,
  true,
  duckCompiled.ok ? '' : JSON.stringify(duckCompiled.diagnostics),
);

const spriteMod = `ashfox 1
module sprite_parts {
  export resource square : mask { size = (64px, 64px); rect r { at = (4px, 4px); size = (56px, 56px); radius = 6px; } }
  export resource gold : material { ramp { mode = explicit; colors = [#6c4a12, #c99728, #ffe16e]; } }
}`;
const spriteWithPreview = `ashfox 1
sprite badge {
  import "../module/sprite_parts.ashfox" as parts;
  outputs { png; }
  preview silhouette { stage = silhouette; scale = 8; background = checker; }
  profile = item; canvas = (128px, 128px);
  part base { mask = parts.square; material = parts.gold; at = (24px, 24px); shade { form = round; light = top_left; contrast = 2; } grain clustered { amount = 0; seed = 7; } }
}`;
const spriteModRef = [{ subpath: './sprite_parts', path: 'module/sprite_parts.ashfox' }] as const;
const okSprite = compile(
  [{ name: 'badge', path: 'sprites/badge.ashfox' }],
  [
    { path: 'assets/sprites/badge.ashfox', source: spriteWithPreview },
    { path: 'assets/module/sprite_parts.ashfox', source: spriteMod },
  ],
  spriteModRef,
);
assert.equal(okSprite.ok, true, okSprite.ok ? '' : JSON.stringify(okSprite.diagnostics));
assert.deepEqual(okSprite.products[0]!.declarations.previews, [
  { name: 'silhouette', stage: 'silhouette', scale: 8, background: 'checker' },
]);

const deadSprite = compile(
  [{ name: 'badge', path: 'sprites/badge.ashfox' }],
  [
    {
      path: 'assets/sprites/badge.ashfox',
      source: `ashfox 1\nsprite badge { import "../module/sprite_parts.ashfox" as unused_parts; export resource c : material { ramp { mode = explicit; colors = [#444444, #999999, #eeeeee]; } } profile = item; canvas = (128px, 128px); circle dot { at = (64px, 64px); radius = 24px; material = c; shade { form = round; light = top_left; contrast = 2; } } }`,
    },
    { path: 'assets/module/sprite_parts.ashfox', source: spriteMod },
  ],
  spriteModRef,
);
assert.ok(!deadSprite.ok && deadSprite.diagnostics[0]!.code === 'sprite.unused-import');

const metaSound = inspectNativeSource(soundEntry, 'bell.ashfox');
assert.equal(metaSound.kind, 'sound');
assert.deepEqual(metaSound.imports, ['../module/tones.ashfox']);
assert.equal(metaSound.outputs.length, 1);
assert.equal(inspectNativeSource(soundMod, 'tones.ashfox').kind, 'module');

const structSrc = `ashfox 1
structure kiosk {
  outputs { java_structure; glb; }
  preview cut { cutaway = 2b; camera = perspective; azimuth = 30deg; }
  size = (5b, 5b, 5b);
  palette { stone = stone_bricks; door_bot = oak_door(facing = north, half = lower, hinge = left, open = false); door_top = oak_door(facing = north, half = upper, hinge = left, open = false); torch = torch; bed = red_bed(facing = north, part = head); }
  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }
  walls { from = (0b, 1b, 0b); to = (4b, 3b, 4b); block = stone; }
  set { at = (2b, 1b, 4b); block = door_bot; } set { at = (2b, 2b, 4b); block = door_top; }
  set { at = (1b, 1b, 1b); block = bed; } set { at = (3b, 1b, 1b); block = torch; }
}`;
const structRes = compile(
  [{ name: 'kiosk', path: 'structures/kiosk.ashfox' }],
  [{ path: 'assets/structures/kiosk.ashfox', source: structSrc }],
);
assert.equal(structRes.ok, true, structRes.ok ? '' : JSON.stringify(structRes.diagnostics));
assert.deepEqual(structRes.products[0]!.declarations.outputs, [
  { format: 'java_structure' },
  { format: 'glb' },
]);
assert.deepEqual(structRes.products[0]!.declarations.previews, [
  {
    name: 'cut',
    cutaway: 2,
    camera: 'perspective',
    azimuth: 30,
    resolvedCamera: testCameraResolver().resolve('structure', 0),
  },
]);

const modelSrc = `ashfox 1
model totem {
  outputs { glb; }
  preview spin { kind = gif; mode = turntable; fps = 8; duration = 1; }
${MINIMAL_RIG_SKELETON}
  export resource C : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  export surface tex: C { material = opaque; texture atlas { background = bg; background_alpha = 255; palette { bg = #202020; t = (#444444, #888888, #cccccc); } chart body { layout = box; fill = t; } } }
  export component B { requires rig s: R; requires surface k: C; bind bone root to s.root; geometry { bone root { cube body { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = k.body; } } } }
  settings { density = 16; forward = north; profile = prop; } skeleton = S; use b : B { s = R; k = tex; }
}`;
const modelRes = compile(
  [{ name: 'totem', path: 'models/totem.ashfox' }],
  [{ path: 'assets/models/totem.ashfox', source: modelSrc }],
);
assert.equal(modelRes.ok, true, modelRes.ok ? '' : JSON.stringify(modelRes.diagnostics));
assert.deepEqual(modelRes.products[0]!.declarations.outputs, [{ format: 'glb' }]);
assert.deepEqual(modelRes.products[0]!.declarations.previews, [
  {
    name: 'spin',
    kind: 'gif',
    mode: 'turntable',
    fps: 8,
    duration: 1,
    resolvedCamera: testCameraResolver().resolve('model', 0),
  },
]);

// GIF preflight combinations & contract rejection
for (const kind of ['sprite', 'sound', 'world'] as const) {
  assert.equal(validateCapturePreview(kind, true, {})?.field, 'kind');
  assert.equal(validateCapturePreview(kind, false, {}), null);
}
for (const kind of ['model', 'structure', 'vfx'] as const) {
  assert.equal(validateCapturePreview(kind, true, { mode: 'turntable' }), null);
  assert.equal(validateCapturePreview(kind, true, { sheet: 'inspect' })?.field, 'sheet');
}
assert.equal(validateCapturePreview('model', true, { mode: 'build' }), null);
assert.equal(validateCapturePreview('model', true, { clip: 'idle' }), null);
assert.equal(validateCapturePreview('model', true, {})?.field, 'kind');
assert.equal(validateCapturePreview('model', true, { texture: 'atlas' })?.field, 'texture');

for (const [name, p, source, mod, field, message] of [
  [
    'bell',
    'sounds/bell.ashfox',
    soundEntry.replace('size = (320, 160);', 'size = (320, 160); kind = gif;'),
    { subpath: './tones', path: 'module/tones.ashfox', source: soundMod },
    'kind = gif',
    /sound preview does not support kind = "gif"/,
  ],
  [
    'badge',
    'sprites/badge.ashfox',
    spriteWithPreview.replace('stage = silhouette;', 'kind = gif;'),
    { subpath: './sprite_parts', path: 'module/sprite_parts.ashfox', source: spriteMod },
    'kind = gif',
    /sprite preview does not support kind = "gif"/,
  ],
  [
    'totem',
    'models/totem.ashfox',
    modelSrc.replace('mode = turntable;', 'sheet = inspect;'),
    undefined,
    'sheet = inspect',
    /cannot specify sheet/,
  ],
  [
    'totem',
    'models/totem.ashfox',
    modelSrc.replace('mode = turntable;', 'texture = "atlas";'),
    undefined,
    'texture = "atlas"',
    /does not support texture/,
  ],
] as const) {
  const file = `assets/${p}`;
  const invalid = compile(
    [{ name, path: p }],
    [{ path: file, source }, ...(mod ? [{ path: `assets/${mod.path}`, source: mod.source }] : [])],
    mod ? [{ subpath: mod.subpath, path: mod.path }] : [],
  );
  assert.equal(invalid.ok, false);
  const d = invalid.diagnostics[0]!;
  assert.equal(d.code, 'declaration.contract');
  assert.match(d.message, message);
  assert.equal(d.location?.file, file);
  assert.equal(d.location?.span?.start.offset, source.indexOf(field));
}

// Cross-domain shared design: dimensional timing preserved & failing checks rejected across 4 domains
const dimMod = `ashfox 1
module dim_mod {
  export design Derived { tone: color = T.color; roof: string = T.roof; mat: string = T.kind; }
  export design T {
    kind: string = T.base_mat; duration: second = 0.6s; edge: unit = 4u; color: color = #ffe8cc;
    roof: string = "gable"; base_mat: string = "iron"; pct: ratio = 50%; pct_copy: ratio = T.pct;
    pct_double: ratio = 50% * 2; x_mix: ratio = 0.5; y_mix: ratio = 50%; z_mix: ratio = T.x_mix + T.y_mix;
    check ok = T.duration > 200ms; check pct_ok = T.pct_double == 100%; check ratio_eq = T.x_mix == T.y_mix;
  }
}`;
const dimSoundSrc = `ashfox 1\nsound dim_sfx { import "../module/dim_mod.ashfox" as m; profile = impact; duration = 0.4s; seed = 7; voice strike : material { material = m.Derived.mat; pitch = 420hz; size = 1.0; hardness = 0.9; damping = 0.5; brightness = 0.7; modes = 12; gain { env = ad; attack = 4ms; peak = 0.9; curve = exp; } } seq play { start = 5ms; step hit { voice = strike; at = 0s; duration = 300ms; } } variants { main = 1; } master { gain = 0db; peak = -1.5db; limit = true; } }`;
const dimSpriteSrc = `ashfox 1\nsprite dim_sp { import "../module/dim_mod.ashfox" as m; export resource c : material { ramp { mode = auto; base = m.Derived.tone; preset = warm; } } profile = item; canvas = (128px, 128px); circle dot { at = (64px, 64px); radius = 24px; material = c; shade { form = round; light = top_left; contrast = 2; } } }`;
const dimStructSrc = `ashfox 1\nstructure dim_st { import "../module/dim_mod.ashfox" as m; density = 1; seed = 1; size = (5b, 7b, 5b); palette { wall = cobblestone; stair = cobblestone_stairs(facing = north, half = bottom); ridge = cobblestone_slab(type = bottom); } box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; } roof { style = m.Derived.roof; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; } }`;
const dimVfxSrc = `ashfox 1\nvfx dim_fx { import "../module/dim_mod.ashfox" as m; duration = 0.6s; fps = 30; loop = once; palette P { core = m.Derived.tone; mid = #ff8800; edge = #882200; smoke = #222222; } element arc : slash_arc { time = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; } element w : ring { time = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = m.T.pct_copy -> m.T.pct_double; alpha = 0.3 -> m.T.z_mix -> 0.0; } }`;
const dimRes = compile(
  [
    { name: 'dim_sfx', path: 'sounds/dim_sfx.ashfox' },
    { name: 'dim_sp', path: 'sprites/dim_sp.ashfox' },
    { name: 'dim_st', path: 'structures/dim_st.ashfox' },
    { name: 'dim_fx', path: 'vfx/dim_fx.ashfox' },
  ],
  [
    { path: 'assets/module/dim_mod.ashfox', source: dimMod },
    { path: 'assets/sounds/dim_sfx.ashfox', source: dimSoundSrc },
    { path: 'assets/sprites/dim_sp.ashfox', source: dimSpriteSrc },
    { path: 'assets/structures/dim_st.ashfox', source: dimStructSrc },
    { path: 'assets/vfx/dim_fx.ashfox', source: dimVfxSrc },
  ],
  [{ subpath: './dim_mod', path: 'module/dim_mod.ashfox' }],
);
assert.equal(dimRes.ok, true, dimRes.ok ? '' : JSON.stringify(dimRes.diagnostics));
if (dimRes.ok) {
  const fx = dimRes.products.find((p) => p.kind === 'vfx');
  assert.ok(fx && fx.kind === 'vfx');
  assert.equal(fx.recipe.elements[1]?.scaleCurve?.[0]?.value, 0.5);
  assert.equal(fx.recipe.elements[1]?.scaleCurve?.[1]?.value, 1);
  assert.equal(fx.recipe.elements[1]?.alphaCurve?.[1]?.value, 1);
}

const badDesignMod = `ashfox 1\nmodule bad_design { export design T { color: color = #ff0000; roof: string = "gable"; kind: string = "iron"; check invalid = false; } }`;
for (const [name, p, src] of [
  [
    'bad_sp',
    'sprites/bad_sp.ashfox',
    dimSpriteSrc
      .replace('dim_sp', 'bad_sp')
      .replace('dim_mod.ashfox', 'bad_design.ashfox')
      .replace('m.Derived.tone', 'm.T.color'),
  ],
  [
    'bad_st',
    'structures/bad_st.ashfox',
    dimStructSrc
      .replace('dim_st', 'bad_st')
      .replace('dim_mod.ashfox', 'bad_design.ashfox')
      .replace('m.Derived.roof', 'm.T.roof'),
  ],
  [
    'bad_fx',
    'vfx/bad_fx.ashfox',
    `ashfox 1\nvfx bad_fx { import "../module/bad_design.ashfox" as t; duration = 0.5s; fps = 30; loop = once; palette P { core = t.T.color; mid = #ff8800; edge = #882200; smoke = #222222; } element e : ring { time = 0.05s..0.4s; blend = additive; radius = 2u..10u; segments = 16; } }`,
  ],
  [
    'bad_sd',
    'sounds/bad_sd.ashfox',
    dimSoundSrc.replace('dim_sfx', 'bad_sd').replace('dim_mod.ashfox', 'bad_design.ashfox'),
  ],
] as const) {
  const res = compile(
    [{ name, path: p }],
    [
      { path: 'assets/module/bad_design.ashfox', source: badDesignMod },
      { path: `assets/${p}`, source: src },
    ],
    [{ subpath: './bad_design', path: 'module/bad_design.ashfox' }],
  );
  assert.ok(!res.ok && /design check|design-check/i.test(JSON.stringify(res.diagnostics)), name);
}
console.log('declarations & 4-kind sound/sprite/structure/model hygiene tests ok');
