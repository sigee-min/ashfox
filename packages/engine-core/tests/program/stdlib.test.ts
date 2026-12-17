import { eyePalette, smallFace, smallHead, rigChart } from '../support/eyes';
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
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '../../src';

const STD_DIR = path.join(path.resolve(__dirname, '../../../..'), 'packages/library/std');

const walkStdDisk = (
  dir: string,
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkStdDisk(full, nextRel, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${nextRel}`);
      assert.ok(spec, `Non-canonical stdlib path: library/std/${nextRel}`);
      out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const virtualLibs = walkStdDisk(STD_DIR);
// Every `.ashfox` source under packages/library/std is exactly one canonical stdlib module.
const stdSourceFiles = fs
  .readdirSync(STD_DIR, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ashfox'));
assert.ok(stdSourceFiles.length > 0, 'Expected stdlib sources under packages/library/std');
assert.equal(
  virtualLibs.size,
  stdSourceFiles.length,
  `Expected ${stdSourceFiles.length} stdlib modules, got ${virtualLibs.size}`,
);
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
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'stdlib_verify',
      packages: [
        {
          name: 'app',
          root: 'assets',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: entryName, path: entryPath }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    [{ path: `assets/${entryPath}`, source }, ...extraFiles],
    virtualLibs,
  );

const assertOk = (spec: string, entryName: string, entryPath: string, source: string) => {
  const res = compileOne(entryName, entryPath, source);
  assert.equal(res.ok, true, `Failed ${spec}: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`);
};

// 3. Compile all remaining core stdlib modules across all domains.
const corePaletteCases: readonly [string, string, string, string, string][] = [
  ['std/core/palette/medieval', 'GuildTimber', 'oak_shadow', 'oak_base', 'oak_light'],
  ['std/core/palette/element', 'FlamePalette', 'flame_edge', 'flame_mid', 'ember_core'],
  ['std/core/palette/nature', 'WoodlandFoliage', 'canopy_shadow', 'canopy_base', 'canopy_light'],
];
for (const [spec, designName, cShadow, cBase, cLight] of corePaletteCases) {
  assertOk(
    spec,
    'p',
    'models/p.ashfox',
    `ashfox 1\nmodel p {\n  import "${spec}" as pal;\n  settings { density = 16; forward = north; profile = prop; }\n  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }\n  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }\n  skeleton = S;\n  resource SC : surface_contract { chart box_part { layout = box; coverage = opaque; } material = opaque; }\n  surface surf: SC { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282828; tint = (pal.${designName}.${cShadow}, pal.${designName}.${cBase}, pal.${designName}.${cLight}); } chart box_part { layout = box; fill = tint; } } }\n  component C { requires rig s: R; requires surface u: SC; bind bone root to s.root; geometry { bone root { cube b { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.box_part; } } } }\n  use main : C { s = R; u = surf; }\n}`,
  );
}

const coreMaterialParamCases: readonly [string, string, string, string, string][] = [
  ['std/core/material/metal', 'MetalParams', 'iron_shadow', 'iron_base', 'iron_light'],
  ['std/core/material/stone', 'StoneParams', 'cobble_shadow', 'cobble_base', 'cobble_light'],
  ['std/core/material/fabric', 'FabricParams', 'linen_shadow', 'linen_base', 'linen_light'],
];
for (const [spec, paramsName, cShadow, cBase, cLight] of coreMaterialParamCases) {
  assertOk(
    spec,
    'mat_test',
    'models/mat_test.ashfox',
    `ashfox 1\nmodel mat_test {\n  import "${spec}" as mat;\n  settings { density = 16; forward = north; profile = prop; }\n  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }\n  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }\n  skeleton = S;\n  resource SC : surface_contract { chart box_part { layout = box; coverage = opaque; } material = opaque; }\n  surface surf: SC { material opaque { roughness = mat.${paramsName}.roughness; normal_strength = mat.${paramsName}.normal_strength; edge_wear = mat.${paramsName}.edge_wear; } texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282828; tint = (mat.${paramsName}.${cShadow}, mat.${paramsName}.${cBase}, mat.${paramsName}.${cLight}); } chart box_part { layout = box; fill = tint; } } }\n  component C { requires rig s: R; requires surface u: SC; bind bone root to s.root; geometry { bone root { cube b { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.box_part; } } } }\n  use main : C { s = R; u = surf; }\n}`,
  );
}
assertOk(
  'std/core/material/wood',
  'mat_test',
  'models/mat_test.ashfox',
  `ashfox 1\nmodel mat_test {\n  import "std/core/material/wood" as mat;\n  settings { density = 16; forward = north; profile = prop; }\n  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }\n  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }\n  skeleton = S;\n  component C { requires rig s: R; requires surface u: mat.oak_timber; bind bone root to s.root; geometry { bone root { cube a { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.plank; } cube b { at = (-1u, 4u, -1u); size = (2u, 1u, 2u); surface = u.bark; } } } }\n  use main : C { s = R; u = mat.oak_timber; }\n}`,
);

for (const [spec, hookLine] of [
  ['world', 'anchor p : h.SpawnPoint { at = (2b, 1b, 2b); kind = npc; }'],
  ['combat', 'anchor p : h.ProjectileMuzzle { at = (2b, 1b, 2b); projectile_id = "arrow"; }'],
  ['loot', 'anchor p : h.LootChest { at = (2b, 1b, 2b); table = "dungeon/basic"; }'],
  ['director', 'anchor p : h.PanicEventTrigger { at = (2b, 1b, 2b); event_id = "raid"; }'],
] as const) {
  assertOk(
    `std/core/hook/${spec}`,
    's',
    'structures/s.ashfox',
    `ashfox 1\nstructure s {\n  import "std/core/hook/${spec}" as h;\n  density = 1; seed = 7; size = (5b, 4b, 5b);\n  palette { stone = stone; }\n  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }\n  ${hookLine}\n}`,
  );
}

const bipedBones =
  'root pelvis spine chest neck head left_arm left_forearm left_hand right_arm right_forearm right_hand weapon left_leg left_shin left_foot right_leg right_shin right_foot'.split(
    ' ',
  );
const rigCases: readonly [string, string, string, readonly string[]][] = [
  ['std/model/rig/biped', 'BipedRig', 'BipedSkeleton', bipedBones],
  ['std/model/rig/biped#goblin', 'BipedRig', 'GoblinBipedSkeleton', bipedBones],
  ['std/model/rig/biped#dwarf', 'BipedRig', 'DwarfBipedSkeleton', bipedBones],
  ['std/model/rig/biped#warlord', 'BipedRig', 'WarlordBipedSkeleton', bipedBones],
  ['std/model/rig/biped#troll', 'BipedRig', 'TrollBipedSkeleton', bipedBones],
  [
    'std/model/rig/quadruped',
    'QuadrupedRig',
    'QuadrupedSkeleton',
    'root pelvis spine chest neck head jaw ear_l ear_r tail_base tail_mid tail_tip front_left_upper front_left_lower front_left_paw front_right_upper front_right_lower front_right_paw back_left_thigh back_left_hock back_left_paw back_right_thigh back_right_hock back_right_paw'.split(
      ' ',
    ),
  ],
  [
    'std/model/rig/winged',
    'WingedRig',
    'WingedSkeleton',
    'root torso head left_wing left_wing_tip right_wing right_wing_tip tail left_leg right_leg'.split(
      ' ',
    ),
  ],
  ['std/model/rig/slime', 'SlimeRig', 'SlimeSkeleton', ['root', 'body', 'core', 'crest']],
  [
    'std/model/rig/winged_quadruped',
    'WingedQuadrupedRig',
    'WingedQuadrupedSkeleton',
    'root torso neck head wing_l wing_tip_l wing_r wing_tip_r foreleg_l foreleg_r hindleg_l hindleg_r tail tail_tip'.split(
      ' ',
    ),
  ],
];
for (const [spec, rigName, skelName, bones] of rigCases) {
  const modSpec = spec.split('#')[0]!;
  const bindLines = bones.map((b) => `bind bone ${b} to skeleton.${b};`).join(' ');
  const boneTrees = bones
    .slice(1)
    .map(
      (b, i) =>
        `bone ${b} { cube c_${b} { at = (-1u, ${4 + 2 * i}u, -1u); size = (2u, 2u, 2u); surface = skin.b_${b}; } }`,
    )
    .join(' ');
  const chartDecls = bones
    .map((b) => `chart b_${b} { layout = box; coverage = opaque; }`)
    .join(' ');
  const chartFills = bones.map(rigChart).join(' ');
  assertOk(
    spec,
    'm',
    'models/m.ashfox',
    `ashfox 1\nmodel m {\n  import "${modSpec}" as r;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = r.${skelName};\n  resource Skin : surface_contract { ${chartDecls} material = opaque; }\n  surface skin: Skin { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); ${eyePalette} } ${bones.includes('head') ? smallFace : ''} ${chartFills} } }\n  component Body { requires rig skeleton: r.${rigName}; requires surface skin: Skin; ${bindLines} geometry { bone ${bones[0]} { cube c_${bones[0]} { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.b_${bones[0]}; } ${boneTrees} } } }\n  use main : Body { skeleton = r.${rigName}; skin = skin; }\n}`,
  );
}

const motionCases: readonly [string, readonly string[]][] = [
  [
    'locomotion',
    'biped_idle biped_walk biped_run biped_sprint biped_crouch_idle biped_crouch_walk biped_dodge_roll'.split(
      ' ',
    ),
  ],
  [
    'onehand_melee',
    'onehand_idle slash heavy_slash combo_slash_2 thrust guard parry_deflect'.split(' '),
  ],
  ['twohand_melee', ['twohand_idle', 'twohand_slash', 'spear_brace']],
  ['bow', ['biped_bow_idle', 'biped_bow_draw', 'biped_bow_aim_hold', 'biped_bow_release']],
  [
    'crossbow',
    ['biped_crossbow_idle', 'biped_crossbow_aim', 'biped_crossbow_fire', 'biped_crossbow_reload'],
  ],
  ['staff', ['staff_idle', 'staff_cast', 'channel_loop', 'area_burst']],
  ['shield', ['shield_idle', 'shield_block_hold', 'shield_bash']],
];
for (const [sub, clips] of motionCases) {
  const spec = `std/model/motion/humanoid/${sub}`;
  assertOk(
    spec,
    'mot',
    'models/mot.ashfox',
    `ashfox 1\nmodel mot {\n  import "std/model/rig/biped" as rig;\n  import "${spec}" as anim;\n  settings { density = 16; forward = north; profile = creature; }\n  skeleton = rig.BipedSkeleton;\n  motions = [${clips.map((c) => `anim.${c}`).join(', ')}];\n  resource Skin : surface_contract { chart portrait { layout = box; coverage = opaque; } chart body { layout = box; coverage = opaque; } chart face_neutral { layout = flat; coverage = binary; } chart face_blink { layout = flat; coverage = binary; } material = cutout; }\n  surface skin: Skin { material = cutout; texture atlas { density = 2; background = void; background_alpha = 0; palette { ${eyePalette} void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${smallFace} ${smallHead} chart body { layout = box; fill = tone; } chart face_neutral { layout = flat; mask { rect m { at = (0px, 0px); size = (4px, 4px); } } fill = tone; } chart face_blink { layout = flat; mask { rect m { at = (0px, 0px); size = (4px, 4px); } } fill = tone; } } }\n  component Body {\n    requires rig s: rig.BipedRig; requires surface u: Skin;\n    bind bone root to s.root; bind bone pelvis to s.pelvis; bind bone spine to s.spine; bind bone chest to s.chest; bind bone neck to s.neck; bind bone head to s.head; bind bone left_arm to s.left_arm; bind bone left_forearm to s.left_forearm; bind bone left_hand to s.left_hand; bind bone right_arm to s.right_arm; bind bone right_forearm to s.right_forearm; bind bone right_hand to s.right_hand; bind bone weapon to s.weapon; bind bone left_leg to s.left_leg; bind bone left_shin to s.left_shin; bind bone left_foot to s.left_foot; bind bone right_leg to s.right_leg; bind bone right_shin to s.right_shin; bind bone right_foot to s.right_foot;\n    geometry { bone root { cube r { at = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone pelvis { cube p { at = (-1u, 11u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone spine { cube sp { at = (-1u, 14u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone chest { cube t { at = (-1u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone neck { cube nk { at = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone head { cube h { at = (-1u, 25u, -1u); size = (2u, 2u, 2u); surface = u.portrait; } expression_slot face { at = (1u, 25u, -1.06u); size = (2u, 2u); u_axis = (-1u, 0, 0); v_axis = (0, 1u, 0); neutral = u.face_neutral; blink = u.face_blink; } } } bone left_arm { cube la { at = (-6u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_forearm { cube lfa { at = (-6u, 13u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_hand { cube lh { at = (-6u, 10u, -1u); size = (2u, 2u, 2u); surface = u.body; } } } } bone right_arm { cube ra { at = (4u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_forearm { cube rfa { at = (4u, 13u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_hand { cube rh { at = (4u, 10u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone weapon { cube w { at = (4u, 10u, -3u); size = (2u, 2u, 2u); surface = u.body; } } } } } } } bone left_leg { cube ll { at = (-3u, 6u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_shin { cube ls { at = (-3u, 2u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_foot { cube lf { at = (-3u, 0u, -2u); size = (2u, 2u, 2u); surface = u.body; } } } } bone right_leg { cube rl { at = (1u, 6u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_shin { cube rs { at = (1u, 2u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_foot { cube rf { at = (1u, 0u, -2u); size = (2u, 2u, 2u); surface = u.body; } } } } } } }\n  }\n  use main : Body { s = rig.BipedRig; u = skin; }\n}`,
  );
}

const propCases: readonly [string, string, string, string, string, string, readonly string[]][] = [
  [
    'std/model/prop/weapon',
    'WeaponRig',
    'WeaponSkeleton',
    'WeaponSurface',
    'Broadsword',
    'double',
    ['pommel', 'grip', 'guard', 'blade', 'point'],
  ],
  [
    'std/model/prop/lighting',
    'LanternRig',
    'LanternSkeleton',
    'LanternSurface',
    'IronLantern',
    'double',
    ['frame', 'glass', 'finial'],
  ],
  [
    'std/model/prop/container',
    'ChestRig',
    'ChestSkeleton',
    'ChestSurface',
    'StorageChest',
    'opaque',
    ['base', 'wall', 'lid', 'band', 'latch'],
  ],
];
for (const [spec, rig, skel, surf, comp, mat, charts] of propCases) {
  const chartBlocks = charts.map((c) => `chart ${c} { layout = box; fill = tone; }`).join(' ');
  assertOk(
    spec,
    'p',
    'models/p.ashfox',
    `ashfox 1\nmodel p {\n  import "${spec}" as prop;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = prop.${skel};\n  surface skin: prop.${surf} { material = ${mat}; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${chartBlocks} } }\n  use main : prop.${comp} { skeleton = prop.${rig}; skin = skin; }\n}`,
  );
}

const spriteCases: readonly [string, string][] = [
  [
    'std/sprite/item/weapon',
    'part p { mask = lib.blade_core; material = lib.steel; at = (16px, 16px); shade { form = bevel; model = blade; light = top_left; contrast = 2; axis = [(0px, 80px), (80px, 0px)]; } grain clustered { amount = 0; seed = 1; } }',
  ],
  [
    'std/sprite/item/potion',
    'part p { mask = lib.flask_round; material = lib.health_ruby; at = (16px, 16px); shade { form = round; model = glass; light = top_left; contrast = 2; } grain clustered { amount = 0; seed = 1; } }',
  ],
  [
    'std/sprite/item/resource',
    'part p { mask = lib.ingot_bar; material = lib.amethyst_gem; at = (16px, 32px); shade { form = bevel; model = metal; light = top_left; contrast = 2; axis = [(0px, 32px), (80px, 32px)]; } grain clustered { amount = 0; seed = 1; } }',
  ],
  [
    'std/sprite/tile/stone',
    'fill base { material = lib.cobblestone; pattern voronoi { cells = 12; jitter = 0.5; edge_width = 1px; seed = 7; edge_material = lib.mortar_dark; } }',
  ],
  [
    'std/sprite/tile/wood',
    'fill base { material = lib.oak_timber; pattern plank { height = 16px; joint = 1px; seed = 7; mortar_material = lib.oak_joint; } }',
  ],
  [
    'std/sprite/tile/foliage',
    'fill base { material = lib.canopy_green; pattern blotch { scale = 8px; density = 0.25; seed = 7; to_material = lib.deep_fern; } grain soft { amount = 1; seed = 7; } }',
  ],
  [
    'std/sprite/ui/damage_font',
    'part p { mask = lib.digit_7; material = lib.digit_crit; at = (48px, 44px); shade { form = flat; } grain clustered { amount = 0; seed = 1; } }',
  ],
];
for (const [spec, body] of spriteCases) {
  assertOk(
    spec,
    'sp',
    'sprites/sp.ashfox',
    `ashfox 1\nsprite sp {\n  import "${spec}" as lib;\n  profile = tile; canvas = (128px, 128px);\n  ${body}\n}`,
  );
}

const vfxTemplate = (spec: string, palName: string, seed = 42): string =>
  `ashfox 1\nvfx fx {\n  import "${spec}" as pal;\n  duration = 0.65s; fps = 30; loop = once; palette = pal.${palName};\n  element arc : slash_arc { time = 0.08s..0.38s; blend = additive; radius = 7u..18u; arc = -85deg..105deg; pitch = 16deg; crossed = true; texture slash_streak { posterize = 4; bristles = 60%; seed = 11; } dissolve directional_wipe { frames = 9; edge_glow = core; } scale = 0.72 -> 1.08 ease_out -> 1.18; alpha = 0.4 -> 1.0 snap -> 0.0 ease_in; }\n  emitter sparks : voxel_burst { time = 0.1s..0.6s; seed = ${seed}; count = 28; shape = cone(55deg, 3u); particle = shard; speed = 18u..34u; life = 0.25s..0.52s; gravity = -28u; drag = 1.4; turbulence = curl(1.8, 7u); ground { at = 0u; bounce = 45%; friction = 70%; } size_over_life = 1.2u -> 0.9u -> 0u; color_over_life = core -> mid -> edge; velocity_stretch = 1.4; blend = additive; }\n}`;

const vfxCases: readonly [string, string][] = [
  ['std/vfx/melee/slash', 'SteelArc'],
  ['std/vfx/melee/thrust', 'PiercingLance'],
  ['std/vfx/impact/shockwave', 'KineticWave'],
  ['std/vfx/impact/burst', 'SparkBurst'],
  ['std/vfx/element/lightning', 'StormArc'],
  ['std/vfx/element/arcane', 'ArcaneViolet'],
  ['std/vfx/element/fire', 'EmberSolar'],
  ['std/vfx/ambient/embers', 'HearthEmbers'],
  ['std/vfx/ambient/aura', 'HealingMist'],
  ['std/vfx/rpg/level_up', 'AscensionGold'],
];
for (const [spec, palName] of vfxCases) {
  assertOk(spec, 'fx', 'vfx/fx.ashfox', vfxTemplate(spec, palName));
}

const soundCases: readonly [string, string, boolean][] = [
  ['std/sound/foley/footstep', 'stone_tap', false],
  ['std/sound/foley/cloth', 'fabric_rustle', false],
  ['std/sound/foley/door', 'timber_knock', false],
  ['std/sound/combat/blade', 'air_slice', false],
  ['std/sound/combat/blunt', 'oak_crush', false],
  ['std/sound/combat/hit', 'flesh_impact', false],
  ['std/sound/ambient/fire', 'hearth_roar', true],
  ['std/sound/ambient/wind', 'deep_gust', true],
  ['std/sound/ambient/room', 'room_bed', true],
  ['std/sound/ui/click', 'crisp_tick', false],
  ['std/sound/ui/chime', 'bell_chime', false],
  ['std/sound/rpg/pickup', 'coin_jingle', false],
];
for (const [spec, voice, amb] of soundCases) {
  assertOk(
    spec,
    'sfx',
    'sounds/sfx.ashfox',
    `ashfox 1\nsound sfx {\n  import "${spec}" as kit;\n  profile = ${amb ? 'ambient' : 'foley'}; duration = ${amb ? '1.6s' : '0.6s'}; seed = 42;\n  seq play { start = ${amb ? '50ms' : '10ms'}; step a { voice = kit.${voice}; at = 0s; duration = ${amb ? '1.5s' : '500ms'}; } }\n  variants { main = 1; }\n  ${amb ? 'loop { at = 0.2s..1.35s; xfade = 60ms; }' : ''}\n  master { gain = 0db; peak = -1.5db; limit = true; }\n}`,
  );
}

const structureCases: readonly [string, string][] = [
  ['std/structure/arch/medieval', 'StoneArchway'],
  ['std/structure/dungeon/corridor', 'StraightHall'],
  ['std/structure/dungeon/chamber', 'TorchSconce'],
  ['std/structure/dungeon/trap_gate', 'PortcullisGate'],
];
for (const [spec, prefab] of structureCases) {
  assertOk(
    spec,
    'st',
    'structures/st.ashfox',
    `ashfox 1\nstructure st {\n  import "${spec}" as kit;\n  density = 1; seed = 101; size = (8b, 6b, 8b);\n  palette { floor = stone; }\n  box { from = (0b, 0b, 0b); to = (7b, 0b, 7b); block = floor; }\n  place kit.${prefab} { at = (1b, 1b, 1b); rotate = 0; }\n}`,
  );
}

const treeCases: readonly [string, string][] = [
  ['RootFlare', 'Oak'],
  ['ButtressFlare', 'Willow'],
  ['Bough', 'Pine'],
  ['Twig', 'Blossom'],
];
for (const [prefab, species] of treeCases) {
  assertOk(
    'std/structure/tree/anatomy',
    'st',
    'structures/st.ashfox',
    `ashfox 1\nstructure st {\n  import "std/structure/tree/anatomy" as kit;\n  import "std/structure/tree/palette" as pal;\n  traits { tags = [tree]; } density = 1; seed = 11; size = (11b, 12b, 11b);\n  palette { bark = pal.${species}.bark; leaves = pal.${species}.leaves; }\n  limb { from = (5b, 0b, 5b); to = (5b, 7b, 5b); radius = 0.45; end_radius = 0.22; block = bark; }\n  place kit.${prefab} { at = (5b, 1b, 5b); rotate = 90; }\n  canopy { at = (5b, 8b, 5b); radii = (4, 3, 4); block = leaves; }\n}`,
  );
}

// 4. Local override precedence + byte-identical determinism.
const localOverride: DirectoryFile = {
  path: 'library/std/vfx/melee/slash.ashfox',
  source:
    'ashfox 1\nmodule slash { export resource OverrideArc : palette { core = #ffffff; mid = #ff4444; edge = #881111; smoke = #221111; } }',
};
const overrideEntry = vfxTemplate('std/vfx/melee/slash', 'OverrideArc', 7);
const ovA = compileOne('fx', 'vfx/fx.ashfox', overrideEntry, [localOverride]);
const ovB = compileOne('fx', 'vfx/fx.ashfox', overrideEntry, [localOverride]);
assert.equal(ovA.ok && ovB.ok, true);
assert.equal(JSON.stringify(ovA), JSON.stringify(ovB));

// 5. modularityGuard: unused exports inside library/std/** permitted, unused import in consumer rejected, duplicate hint present.
const worldLibFile = {
  path: 'library/std/core/hook/world.ashfox',
  source: virtualLibs.get('std/core/hook/world')!,
};
const guardOk = checkWorkspaceModularity(
  [
    worldLibFile,
    {
      path: 'assets/structures/a.ashfox',
      source:
        'ashfox 1\nstructure a {\n  import "std/core/hook/world" as w;\n  density = 1; seed = 1; size = (4b, 3b, 4b);\n  palette { st = stone; }\n  box { from = (0b, 0b, 0b); to = (3b, 0b, 3b); block = st; }\n  anchor sp : w.SpawnPoint { at = (1b, 1b, 1b); kind = npc; }\n}',
    },
  ],
  { unusedSeverity: 'error' },
);
assert.equal(guardOk.ok, true);
assert.equal(guardOk.diagnostics.length, 0);

const unusedImport = checkWorkspaceModularity(
  [
    worldLibFile,
    {
      path: 'assets/structures/a.ashfox',
      source:
        'ashfox 1\nstructure a {\n  import "std/core/hook/world" as w;\n  density = 1; seed = 1; size = (4b, 3b, 4b);\n  palette { st = stone; }\n  box { from = (0b, 0b, 0b); to = (3b, 0b, 3b); block = st; }\n}',
    },
  ],
  { unusedSeverity: 'error' },
);
assert.equal(unusedImport.ok, false);
assert.ok(unusedImport.diagnostics.some((d) => d.code === 'modular.unused-import'));

const dupLines = Array.from(
  { length: 12 },
  (_, i) => `  set { at = (${i % 3}b, 1b, ${Math.floor(i / 3)}b); block = st; }`,
).join('\n');
const dupWarn = checkWorkspaceModularity([
  {
    path: 'assets/structures/a.ashfox',
    source: `ashfox 1\nstructure a {\n  density = 1; seed = 1; size = (5b, 4b, 5b); palette { st = stone; }\n  export prefab P {\n${dupLines}\n  }\n}`,
  },
  {
    path: 'assets/structures/b.ashfox',
    source: `ashfox 1\nstructure b {\n  density = 1; seed = 2; size = (5b, 4b, 5b); palette { st = stone; }\n  export prefab Q {\n${dupLines}\n  }\n}`,
  },
]);
const dupDiag = dupWarn.diagnostics.find((d) => d.code === 'modular.duplicate-boilerplate');
assert.ok(dupDiag, 'Expected duplicate-boilerplate diagnostic');
assert.match(dupDiag.hint ?? dupDiag.message, /ashfox library std list/);
