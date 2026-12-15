import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { compileDirectoryWorkspace, virtualLibrarySpecifierFromPath } from '../../src';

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
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const virtualLibs = walkStdDisk(STD_DIR);

const assertOk = (spec: string, entryName: string, entryPath: string, source: string) => {
  const res = compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'stdlib_craft_verify',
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
    [{ path: `assets/${entryPath}`, source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, `Failed ${spec}: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`);
};

const faceCases: readonly [string, string, number][] = [
  ['std/model/face/eagle', 'eagle_fierce', 5],
  ['std/model/face/fox', 'fox_clever', 7],
  ['std/model/face/goblin', 'goblin_fierce', 6],
  ['std/model/face/knight', 'knight_visor', 6],
  ['std/model/face/slime', 'slime_cute', 6],
];
for (const [spec, surfName, slotWidth] of faceCases) {
  assertOk(
    spec,
    'f',
    'models/f.ashfox',
    `ashfox 1\nmodel f {\n  import "std/model/rig/slime" as r;\n  import "${spec}" as fc;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = r.SlimeSkeleton;\n  resource BS : surface_contract { chart b { layout = box; coverage = opaque; } material = cutout; }\n  surface bs: BS { material = cutout; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 0; palette { void = #000000; tone = (#3c4252, #6f7991, #abb6cf); } chart b { layout = box; fill = tone; } } }\n  component C {\n    requires rig s: r.SlimeRig; requires surface u: BS; requires surface fs: fc.${surfName};\n    bind bone root to s.root; bind bone body to s.body;\n    geometry { bone root { bone body { cube b { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = u.b; } expression_slot face { origin = (${slotWidth / 2}u, 2u, -4.08u); size = (${slotWidth}u, 4u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = fs.neutral; blink = fs.blink; fierce = fs.fierce; hurt = fs.hurt; } } } }\n  }\n  use c : C { s = r.SlimeRig; u = bs; fs = fc.${surfName}; };\n}`,
  );
}

const anatomyCases: readonly [
  string,
  string,
  string,
  string,
  readonly string[],
  readonly string[],
][] = [
  [
    'std/model/anatomy/wing',
    'WingSocket',
    'WingSurface',
    'FeatheredWingLeft',
    ['shoulder', 'wing_arm', 'feather_a', 'feather_b', 'feather_c', 'tip'],
    ['plume'],
  ],
  [
    'std/model/anatomy/limb',
    'LimbSocket',
    'BeastHindlegSurface',
    'DigitigradeHindleg',
    ['thigh', 'shin', 'hock', 'paw'],
    [],
  ],
  [
    'std/model/anatomy/tail',
    'TailSocket',
    'LionTailSurface',
    'LionTuftTail',
    ['base', 'rise', 'tuft'],
    [],
  ],
  [
    'std/model/anatomy/head',
    'HeadSocket',
    'GoblinHeadSurface',
    'GoblinHead',
    ['skull', 'jaw', 'tusk', 'ear', 'ear_tip', 'mohawk'],
    [],
  ],
];
for (const [spec, sock, surf, comp, boxes, flats] of anatomyCases) {
  const chartBlocks = [
    ...boxes.map((c) => `chart ${c} { layout = box; fill = tone; }`),
    ...flats.map((c) => `chart ${c} { layout = flat; fill = tone; }`),
  ].join(' ');
  assertOk(
    spec,
    'a',
    'models/a.ashfox',
    `ashfox 1\nmodel a {\n  import "std/model/rig/slime" as r;\n  import "${spec}" as an;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = r.SlimeSkeleton;\n  resource BS : surface_contract { chart b { layout = box; coverage = opaque; } material = double; }\n  surface bs: BS { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart b { layout = box; fill = tone; } } }\n  surface ws: an.${surf} { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = ${flats.length ? 0 : 255}; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${chartBlocks} } }\n  component C {\n    requires rig s: r.SlimeRig; requires surface u: BS; provides socket m: an.${sock} capacity = one;\n    bind bone root to s.root; bind bone body to s.body;\n    bind socket m to bone body { frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }\n    geometry { bone root { bone body { cube b { origin = (-2.5u, 0u, -2.5u); size = (5u, 4u, 5u); surface = u.b; } } } }\n  }\n  use c : C { s = r.SlimeRig; u = bs; };\n  use part : an.${comp} { skin = ws; };\n  connect c.m -> part.mount;\n}`,
  );
}

const EQUINE_COAT_DEF = `surface bay_coat: body.EquineCoatSurface { material = double; texture atlas { density = 2; background = v; background_alpha = 0; palette { v = #000000; c = (#753d24,#a85835,#db895e); d = (#4a2517,#693822,#8f5033); m = (#2e2624,#423734,#5c4e4a); h = (#222024,#36333a,#4d4952); n = (#3d302d,#594642,#78605b); k = #24201f; e = #7d4925; w = #f7f4ed; } stamp en { size = (3px, 4px); rect ink_k { x = 0px; y = 0px; width = 3px; height = 1px; mirror = y; fill = k; } rect ink_k_2 { x = 0px; y = 1px; width = 1px; height = 2px; fill = k; } dot ink_w { at = (1px, 1px); fill = w; } rect ink_e { x = 2px; y = 1px; width = 1px; height = 2px; fill = e; } dot ink_e_2 { at = (1px, 2px); fill = e; } } stamp eb { size = (3px, 4px); rect ink_k { x = 0px; y = 3px; width = 3px; height = 1px; fill = k; } } stamp ea { size = (3px, 4px); rect ink_k { x = 0px; y = 0px; width = 3px; height = 1px; mirror = y; fill = k; } rect ink_w { x = 0px; y = 1px; width = 2px; height = 1px; fill = w; } dot ink_k_2 { at = (2px, 1px); fill = k; } rect ink_e { x = 0px; y = 2px; width = 3px; height = 1px; fill = e; } } chart pelvis { layout = box; fill = c; } chart spine { layout = box; fill = c; } chart chest { layout = box; fill = c; } chart accent { layout = box; fill = m; } chart neck { layout = box; fill = c; } chart head { layout = box; fill = c; } chart muzzle { layout = box; fill = n; } chart nose { layout = box; fill = n; } chart ear { layout = box; fill = c; } chart limb_upper { layout = box; fill = c; } chart thigh { layout = box; fill = c; } chart limb_lower { layout = box; fill = d; } chart hoof { layout = box; fill = h; roughness = 0.38; metallic = 0.08; } chart tail_base { layout = box; fill = m; } chart tail_mid { layout = box; fill = m; } chart tail_tip { layout = box; fill = m; } chart tuft { layout = flat; mask { rect panel1 { mirror = y; x = 0.5px; y = 0.5px; width = 2px; height = 1px; } rect panel2 { x = 0px; y = 0px; width = 0.5px; height = 2px; } rect panel3 { x = 0.5px; y = 0px; width = 1px; height = 0.5px; } rect panel4 { x = 1px; y = 2.5px; width = 1px; height = 0.5px; } rect panel5 { mirror = y; x = 2.5px; y = 1px; width = 0.5px; height = 0.5px; } } fill = m; } chart face_neutral { layout = flat; mask { rect panel1 { mirror = y; x = 2px; y = 0.5px; width = 1.5px; height = 1px; } } fill = c; stamp en { at = (4px, 1px); protect = true; } } chart face_blink { layout = flat; mask { rect panel1 { x = 2px; y = 2px; width = 1.5px; height = 0.5px; } } fill = c; stamp eb { at = (4px, 1px); protect = true; } } chart face_alert { layout = flat; mask { rect panel1 { mirror = y; x = 2px; y = 0.5px; width = 1.5px; height = 1px; } } fill = c; stamp ea { at = (4px, 1px); protect = true; } } grain soft { seed = 4117; } tone painterly; } }`;

for (const [mod, comp, isEquine] of [
  ['std/model/anatomy/quadruped_body', 'CanineBody', false],
  ['std/model/anatomy/feline_body', 'FelineBody', false],
  ['std/model/anatomy/equine_body', 'EquineBody', true],
  ['std/model/anatomy/heavy_quad_body', 'HeavyQuadBody', false],
] as const) {
  assertOk(
    `${mod}#${comp}`,
    'qb',
    'models/qb.ashfox',
    `ashfox 1\nmodel qb {\n  import "std/model/rig/quadruped" as quad;\n  import "std/model/anatomy/quadruped_body" as body;\n  import "${mod}" as partmod;\n  settings { density = 16; forward = north; profile = creature; }\n  skeleton = quad.QuadrupedSkeleton;\n  ${isEquine ? EQUINE_COAT_DEF : ''}\n  use part : partmod.${comp} { skeleton = quad.QuadrupedRig; skin = ${isEquine ? 'bay_coat' : 'body.wolf_coat'}; }\n}`,
  );
}
