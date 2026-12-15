import './soundscope';
import assert from 'node:assert/strict';
import { inspectNativeSource, validateCapturePreview } from '../../src';
import { compileDirectoryWorkspace, testCameraResolver } from '../support/camera';

const ws = (
  entries: readonly { readonly name: string; readonly path: string }[],
  modules: readonly { readonly subpath: string; readonly path: string }[],
  pkgRoot = 'assets',
): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'decl-test',
    packages: [
      {
        name: 'p',
        root: pkgRoot,
        manifest: { format: 'ashfox-package', version: 1, entries, modules, dependencies: [] },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const soundMod = `ashfox 1
module tones {
  params { hz = 640hz; }
  export voice ping : material {
    material = bell;
    pitch = hz;
    damping = 0.35;
    modes = 8;
    highpass = 120hz;
    lowpass = 6000hz;
    gain = smooth(0: 0 -> 0.05: 0.8 -> 1: 0);
  }
}`;

const soundEntry = `ashfox 1
sound bell {
  import "../module/tones.ashfox" as t { hz = 720hz; };
  outputs = [wav];
  preview default { size = (320, 160); variant = main; }
  profile = ui;
  duration = 0.5s;
  sample_rate = 48000hz;
  seed = 7;
  seq chime {
    step hit { voice = t.ping; at = 0s; duration = 350ms; }
  }
  variants { main = 1; }
  playback = oneshot;
  master { gain = -12db; peak = -3db; }
}`;

const compiledSound = compileDirectoryWorkspace(
  ws(
    [{ name: 'bell', path: 'sounds/bell.ashfox' }],
    [{ subpath: './tones', path: 'module/tones.ashfox' }],
  ),
  [
    { path: 'assets/sounds/bell.ashfox', source: soundEntry },
    { path: 'assets/module/tones.ashfox', source: soundMod },
  ],
);
assert.equal(
  compiledSound.ok,
  true,
  compiledSound.ok ? '' : JSON.stringify(compiledSound.diagnostics),
);
const soundProduct = compiledSound.products[0]!;
assert.equal(soundProduct.kind, 'sound');
assert.deepEqual(soundProduct.declarations.outputs, [{ format: 'wav' }]);
assert.deepEqual(soundProduct.declarations.previews, [
  { name: 'default', width: 320, height: 160, variant: 'main' },
]);

const deadSoundImport = compileDirectoryWorkspace(
  ws(
    [{ name: 'bell', path: 'sounds/bell.ashfox' }],
    [{ subpath: './tones', path: 'module/tones.ashfox' }],
  ),
  [
    {
      path: 'assets/sounds/bell.ashfox',
      source: `ashfox 1
sound bell {
  import "../module/tones.ashfox" as t;
  profile = ui;
  duration = 0.4s;
  seed = 1;
  voice v : noise { color = white; highpass = 100hz; lowpass = 3000hz; gain = smooth(0: 0 -> 0.05: 0.8 -> 1: 0); }
  seq s { step k { voice = v; at = 0s; duration = 300ms; } }
  variants { main = 1; }
  master { gain = -12db; peak = -3db; }
}`,
    },
    { path: 'assets/module/tones.ashfox', source: soundMod },
  ],
);
assert.equal(deadSoundImport.ok, false);
assert.match(deadSoundImport.diagnostics[0]!.message, /sound\.unused-import/);

// Sound declarations rejected for invalid output / mismatched preview field.
const badSoundOut = compileDirectoryWorkspace(
  ws([{ name: 'bad', path: 'sounds/bad.ashfox' }], []),
  [
    {
      path: 'assets/sounds/bad.ashfox',
      source: `ashfox 1
sound bad {
  outputs = [glb];
  profile = ui;
  duration = 0.4s;
  seed = 1;
  voice v : noise { color = white; highpass = 100hz; lowpass = 3000hz; gain = smooth(0: 0 -> 0.05: 0.8 -> 1: 0); }
  seq s { step k { voice = v; at = 0s; duration = 300ms; } }
  variants { main = 1; }
  master { gain = -12db; peak = -3db; }
}`,
    },
  ],
);
assert.equal(badSoundOut.ok, false);
assert.match(badSoundOut.diagnostics[0]!.message, /does not match sound asset/);

// Imported module voice ducking another voice in the same module shares the module instance scope.
const duckMod = `ashfox 1
module duck_kit {
  params { lvl = 0.75; }
  export voice hit : noise { color = white; highpass = 120hz; lowpass = 6000hz; gain { env = ad; attack = 4ms; peak = lvl; } }
  export voice bed : noise { color = brown; highpass = 60hz; lowpass = 800hz; duck { by = hit; amount = 40%; release_ms = 50ms; } gain { env = ad; attack = 5ms; peak = lvl; } }
}`;
const duckCompiled = compileDirectoryWorkspace(
  ws(
    [{ name: 'layered', path: 'sounds/layered.ashfox' }],
    [{ subpath: './duck_kit', path: 'module/duck_kit.ashfox' }],
  ),
  [
    {
      path: 'assets/sounds/layered.ashfox',
      source: `ashfox 1
sound layered {
  import "../module/duck_kit.ashfox" as kit { lvl = 0.85; };
  profile = foley;
  duration = 0.45s;
  seed = 9;
  seq main {
    step a { voice = kit.hit; at = 0s; duration = 200ms; }
    step b { voice = kit.bed; at = 0s; duration = 350ms; }
  }
  variants { main = 1; }
  master { gain = 0db; peak = -2db; }
}`,
    },
    { path: 'assets/module/duck_kit.ashfox', source: duckMod },
  ],
);
assert.equal(
  duckCompiled.ok,
  true,
  duckCompiled.ok ? '' : JSON.stringify(duckCompiled.diagnostics),
);

// Sprite declarations + unused declaration hygiene.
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
  profile = item;
  canvas = (128px, 128px);
  part base {
    mask = parts.square;
    material = parts.gold;
    at = (24px, 24px);
    shade { form = round; light = top_left; contrast = 2; }
    grain clustered { amount = 0; seed = 7; }
  }
}`;
const okSprite = compileDirectoryWorkspace(
  ws(
    [{ name: 'badge', path: 'sprites/badge.ashfox' }],
    [{ subpath: './sprite_parts', path: 'module/sprite_parts.ashfox' }],
  ),
  [
    { path: 'assets/sprites/badge.ashfox', source: spriteWithPreview },
    { path: 'assets/module/sprite_parts.ashfox', source: spriteMod },
  ],
);
assert.equal(okSprite.ok, true, okSprite.ok ? '' : JSON.stringify(okSprite.diagnostics));
assert.deepEqual(okSprite.products[0]!.declarations.previews, [
  { name: 'silhouette', stage: 'silhouette', scale: 8, background: 'checker' },
]);

const deadSpriteImportSrc = `ashfox 1
sprite badge {
  import "../module/sprite_parts.ashfox" as unused_parts;
  export resource c : material { ramp { mode = explicit; colors = [#444444, #999999, #eeeeee]; } }
  profile = item;
  canvas = (128px, 128px);
  circle dot { at = (64px, 64px); radius = 24px; material = c; shade { form = round; light = top_left; contrast = 2; } }
}`;
const deadSpriteImportRes = compileDirectoryWorkspace(
  ws(
    [{ name: 'badge', path: 'sprites/badge.ashfox' }],
    [{ subpath: './sprite_parts', path: 'module/sprite_parts.ashfox' }],
  ),
  [
    { path: 'assets/sprites/badge.ashfox', source: deadSpriteImportSrc },
    { path: 'assets/module/sprite_parts.ashfox', source: spriteMod },
  ],
);
assert.equal(deadSpriteImportRes.ok, false);
assert.equal(deadSpriteImportRes.diagnostics[0]!.code, 'sprite.unused-import');

// inspectNativeSource discovers sound module and entry outputs accurately.
const metaSound = inspectNativeSource(soundEntry, 'bell.ashfox');
assert.equal(metaSound.kind, 'sound');
assert.deepEqual(metaSound.imports, ['../module/tones.ashfox']);
assert.equal(metaSound.outputs.length, 1);
const metaMod = inspectNativeSource(soundMod, 'tones.ashfox');
assert.equal(metaMod.kind, 'module');

// Structure declarations: outputs { java_structure; glb; } + preview cutaway.
const structSrc = `ashfox 1
structure kiosk {
  outputs { java_structure; glb; }
  preview cut { cutaway = 2b; camera = perspective; azimuth = 30deg; }
  size = (5b, 5b, 5b);
  palette {
    stone = stone_bricks;
    door_bot = oak_door(facing = north, half = lower, hinge = left, open = false);
    door_top = oak_door(facing = north, half = upper, hinge = left, open = false);
    torch = torch;
    bed = red_bed(facing = north, part = head);
  }
  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }
  walls { from = (0b, 1b, 0b); to = (4b, 3b, 4b); block = stone; }
  set { at = (2b, 1b, 4b); block = door_bot; }
  set { at = (2b, 2b, 4b); block = door_top; }
  set { at = (1b, 1b, 1b); block = bed; }
  set { at = (3b, 1b, 1b); block = torch; }
}`;
const structRes = compileDirectoryWorkspace(
  ws([{ name: 'kiosk', path: 'structures/kiosk.ashfox' }], []),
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

// Model declarations: glb output & turntable gif preview.
const modelSrc = `ashfox 1
model totem {
  outputs { glb; }
  preview spin { kind = gif; mode = turntable; fps = 8; duration = 1; }
  export resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  export skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  export resource C : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  export surface tex: C {
    material = opaque;
    texture atlas { background = bg; background_alpha = 255; palette { bg = #202020; t = (#444444, #888888, #cccccc); } chart body { layout = box; fill = t; } }
  }
  export component B {
    requires rig s: R;
    requires surface k: C;
    bind bone root to s.root;
    geometry { bone root { cube body { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = k.body; } } }
  }
  settings { density = 16; forward = north; profile = prop; } skeleton = S; use b : B { s = R; k = tex; }
}`;
const modelRes = compileDirectoryWorkspace(
  ws([{ name: 'totem', path: 'models/totem.ashfox' }], []),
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

// GIF preflight uses the same supported combinations at both capture boundaries.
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

const gifFailures = [
  {
    name: 'bell',
    path: 'sounds/bell.ashfox',
    source: soundEntry.replace('size = (320, 160);', 'size = (320, 160); kind = gif;'),
    module: { subpath: './tones', path: 'module/tones.ashfox', source: soundMod },
    field: 'kind = gif',
    message: /sound preview does not support kind = "gif"/,
  },
  {
    name: 'badge',
    path: 'sprites/badge.ashfox',
    source: spriteWithPreview.replace('stage = silhouette;', 'kind = gif;'),
    module: { subpath: './sprite_parts', path: 'module/sprite_parts.ashfox', source: spriteMod },
    field: 'kind = gif',
    message: /sprite preview does not support kind = "gif"/,
  },
  ...[
    { field: 'sheet = inspect', message: /cannot specify sheet/ },
    { field: 'texture = "atlas"', message: /does not support texture/ },
  ].map(({ field, message }) => ({
    name: 'totem',
    path: 'models/totem.ashfox',
    source: modelSrc.replace('mode = turntable;', `${field};`),
    module: undefined,
    field,
    message,
  })),
];
for (const { name, path, source, module: mod, field, message } of gifFailures) {
  const file = `assets/${path}`;
  const invalid = compileDirectoryWorkspace(
    ws([{ name, path }], mod ? [{ subpath: mod.subpath, path: mod.path }] : []),
    [{ path: file, source }, ...(mod ? [{ path: `assets/${mod.path}`, source: mod.source }] : [])],
  );
  assert.equal(invalid.ok, false);
  const diagnostic = invalid.diagnostics[0]!;
  assert.equal(diagnostic.code, 'declaration.contract');
  assert.match(diagnostic.message, message);
  assert.equal(diagnostic.location?.file, file);
  assert.equal(diagnostic.location?.span?.start.offset, source.indexOf(field));
}

// Cross-domain shared design: dimensional timing preserved for sound, failing checks rejected in all 4 domains.
const dimSoundMod = `ashfox 1
module dim_mod {
  export design Derived {
    tone: color = T.color;
    roof: string = T.roof;
    mat: string = T.kind;
  }
  export design T {
    kind: string = T.base_mat;
    duration: second = 0.6s;
    edge: unit = 4u;
    color: color = #ffe8cc;
    roof: string = "gable";
    base_mat: string = "iron";
    pct: ratio = 50%;
    pct_copy: ratio = T.pct;
    pct_double: ratio = 50% * 2;
    x_mix: ratio = 0.5;
    y_mix: ratio = 50%;
    z_mix: ratio = T.x_mix + T.y_mix;
    check ok = T.duration > 200ms;
    check pct_ok = T.pct_double == 100%;
    check ratio_eq = T.x_mix == T.y_mix;
  }
}`;
const dimSoundSrc = `ashfox 1
sound dim_sfx {
  import "../module/dim_mod.ashfox" as m;
  profile = impact; duration = 0.4s; seed = 7;
  voice strike : material { material = m.Derived.mat; pitch = 420hz; size = 1.0; hardness = 0.9; damping = 0.5; brightness = 0.7; modes = 12; gain { env = ad; attack = 4ms; peak = 0.9; curve = exp; } }
  seq play { start = 5ms; step hit { voice = strike; at = 0s; duration = 300ms; } }
  variants { main = 1; } master { gain = 0db; peak = -1.5db; limit = true; }
}`;
const dimSpriteSrc = `ashfox 1
sprite dim_sp {
  import "../module/dim_mod.ashfox" as m;
  export resource c : material { ramp { mode = auto; base = m.Derived.tone; preset = warm; } }
  profile = item; canvas = (128px, 128px);
  circle dot { at = (64px, 64px); radius = 24px; material = c; shade { form = round; light = top_left; contrast = 2; } }
}`;
const dimStructSrc = `ashfox 1
structure dim_st {
  import "../module/dim_mod.ashfox" as m;
  density = 1; seed = 1; size = (5b, 7b, 5b);
  palette { wall = cobblestone; stair = cobblestone_stairs(facing = north, half = bottom); ridge = cobblestone_slab(type = bottom); }
  box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; }
  roof { style = m.Derived.roof; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; }
}`;
const dimVfxSrc = `ashfox 1
vfx dim_fx {
  import "../module/dim_mod.ashfox" as m;
  duration = 0.6s; fps = 30; loop = once;
  palette P { core = m.Derived.tone; mid = #ff8800; edge = #882200; smoke = #222222; }
  element arc : slash_arc { time = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; }
  element w : ring { time = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = m.T.pct_copy -> m.T.pct_double; alpha = 0.3 -> m.T.z_mix -> 0.0; }
}`;
const dimRes = compileDirectoryWorkspace(
  ws(
    [
      { name: 'dim_sfx', path: 'sounds/dim_sfx.ashfox' },
      { name: 'dim_sp', path: 'sprites/dim_sp.ashfox' },
      { name: 'dim_st', path: 'structures/dim_st.ashfox' },
      { name: 'dim_fx', path: 'vfx/dim_fx.ashfox' },
    ],
    [{ subpath: './dim_mod', path: 'module/dim_mod.ashfox' }],
  ),
  [
    { path: 'assets/module/dim_mod.ashfox', source: dimSoundMod },
    { path: 'assets/sounds/dim_sfx.ashfox', source: dimSoundSrc },
    { path: 'assets/sprites/dim_sp.ashfox', source: dimSpriteSrc },
    { path: 'assets/structures/dim_st.ashfox', source: dimStructSrc },
    { path: 'assets/vfx/dim_fx.ashfox', source: dimVfxSrc },
  ],
);
assert.equal(dimRes.ok, true, dimRes.ok ? '' : JSON.stringify(dimRes.diagnostics));
if (dimRes.ok) {
  const fx = dimRes.products.find((p) => p.kind === 'vfx');
  assert.ok(fx && fx.kind === 'vfx');
  const ringScale = fx.recipe.elements[1]?.scaleCurve;
  assert.equal(ringScale?.[0]?.value, 0.5);
  assert.equal(ringScale?.[1]?.value, 1);
  assert.equal(fx.recipe.elements[1]?.alphaCurve?.[1]?.value, 1);
}

const badDesignMod = `ashfox 1
module bad_design {
  export design T { color: color = #ff0000; roof: string = "gable"; kind: string = "iron"; check invalid = false; }
}`;
for (const [entry, filePath, src] of [
  [
    { name: 'bad_sp', path: 'sprites/bad_sp.ashfox' },
    'assets/sprites/bad_sp.ashfox',
    `ashfox 1\nsprite bad_sp {\n  import "../module/bad_design.ashfox" as t;\n  export resource c : material { ramp { mode = auto; base = t.T.color; preset = warm; } }\n  profile = item; canvas = (128px, 128px);\n  circle dot { at = (64px, 64px); radius = 24px; material = c; shade { form = round; light = top_left; contrast = 2; } }\n}`,
  ],
  [
    { name: 'bad_st', path: 'structures/bad_st.ashfox' },
    'assets/structures/bad_st.ashfox',
    `ashfox 1\nstructure bad_st {\n  import "../module/bad_design.ashfox" as t;\n  density = 1; seed = 1; size = (5b, 7b, 5b);\n  palette { wall = cobblestone; stair = cobblestone_stairs(facing = north, half = bottom); ridge = cobblestone_slab(type = bottom); }\n  box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; }\n  roof { style = t.T.roof; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; }\n}`,
  ],
  [
    { name: 'bad_fx', path: 'vfx/bad_fx.ashfox' },
    'assets/vfx/bad_fx.ashfox',
    `ashfox 1\nvfx bad_fx {\n  import "../module/bad_design.ashfox" as t;\n  duration = 0.5s; fps = 30; loop = once;\n  palette P { core = t.T.color; mid = #ff8800; edge = #882200; smoke = #222222; }\n  element e : ring { time = 0.05s..0.4s; blend = additive; radius = 2u..10u; segments = 16; }\n}`,
  ],
  [
    { name: 'bad_sd', path: 'sounds/bad_sd.ashfox' },
    'assets/sounds/bad_sd.ashfox',
    dimSoundSrc.replace('dim_sfx', 'bad_sd').replace('dim_mod.ashfox', 'bad_design.ashfox'),
  ],
] as const) {
  const res = compileDirectoryWorkspace(
    ws([entry], [{ subpath: './bad_design', path: 'module/bad_design.ashfox' }]),
    [
      { path: 'assets/module/bad_design.ashfox', source: badDesignMod },
      { path: filePath, source: src },
    ],
  );
  assert.equal(res.ok, false, `Expected ${entry.name} to fail design check`);
  if (!res.ok) {
    assert.match(JSON.stringify(res.diagnostics), /design check|design-check/i);
  }
}

console.log('declarations & 4-kind sound/sprite/structure/model hygiene tests ok');
