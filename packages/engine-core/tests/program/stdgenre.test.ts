import { registerTest } from '../support/pending';
import { eyePalette, smallFace, smallHead } from '../support/eyes';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compileDirectoryWorkspace,
  compiledModelToProjectDocument,
  compileModelGlbBytes,
  evaluateAssetQuality,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '../../src';
import { decodePrimitive, parseGlb } from './blockglb';

const STD_DIR = path.join(path.resolve(__dirname, '../../../..'), 'packages/library/std');

const loadStd = (dir: string, rel = '', out = new Map<string, string>()): Map<string, string> => {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) loadStd(full, nextRel, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${nextRel}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const virtualLibs = loadStd(STD_DIR);

const assertOk = (spec: string, entryName: string, entryPath: string, source: string) => {
  const files: DirectoryFile[] = [{ path: `assets/${entryPath}`, source }];
  const res = compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'stdgenre_verify',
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
    files,
    virtualLibs,
  );
  assert.equal(res.ok, true, `Failed ${spec}: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`);
  return res;
};

assertOk(
  'std/model/motion/humanoid/lifecycle+std/model/anatomy/human_body',
  'life_m',
  'models/life_m.ashfox',
  `ashfox 1\nmodel life_m {\n  import "std/model/rig/biped" as rig;\n  import "std/model/anatomy/human_body" as hb;\n  import "std/model/motion/humanoid/lifecycle" as life;\n  settings { density = 16; forward = north; profile = creature; }\n  skeleton = rig.BipedSkeleton;\n  motions = [life.biped_hit_light, life.biped_hit_heavy, life.biped_guard_break, life.biped_stun_loop, life.biped_death_front, life.biped_death_back, life.biped_getup, life.biped_spawn, life.biped_interact_use, life.biped_pickup, life.biped_consume_item, life.biped_victory];\n  surface skin: hb.HumanBodySurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${['pelvis', 'belt', 'waist', 'chest', 'chest_detail', 'shoulder', 'neck', 'head', 'jaw', 'brow', 'ear', 'upper_arm', 'forearm', 'hand', 'thumb', 'thigh', 'shin', 'boot_cuff', 'boot', 'sole'].map((c) => `chart ${c} { layout = box; fill = tone; }`).join(' ')} } }\n  surface face_s: hb.HumanFaceSurface { material = cutout; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 0; palette { void = #000000; tone = (#3c4252, #6f7991, #abb6cf); ink = ramp(#182030, cool); } ${['neutral', 'blink', 'happy', 'angry', 'hurt'].map((c) => `chart ${c} { layout = flat; fill = tone; pattern border { paint = ink; width = 1px; edges = top; } mask { rect full { x = 0px; y = 0px; width = 6px; height = 4px; } } }`).join(' ')} } }\n  use body : hb.HumanBody { skeleton = rig.BipedRig; skin = skin; face_surf = face_s; }\n}`,
);
assertOk(
  'std/model/motion/quadruped',
  'quad_mot',
  'models/quad_mot.ashfox',
  `ashfox 1
model quad_mot {
  import "std/model/rig/quadruped" as quad;
  import "std/model/anatomy/quadruped_body" as body;
  import "std/model/motion/idle" as idle_kit;
  import "std/model/motion/quadruped" as qm;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = quad.QuadrupedSkeleton;
  motions = [idle_kit.quad_idle, qm.quad_trot, qm.quad_run, qm.quad_walk, qm.quad_gallop, qm.quad_sniff, qm.quad_sit, qm.quad_rest, qm.quad_pounce, qm.quad_bite, qm.quad_hit_flinch, qm.quad_death];
  use main : body.CanineBody { skeleton = quad.QuadrupedRig; skin = body.wolf_coat; }
}`,
);
assertOk(
  'std/model/motion/winged',
  'wing_mot',
  'models/wing_mot.ashfox',
  `ashfox 1
model wing_mot {
  import "std/model/rig/winged" as winged;
  import "std/model/motion/winged" as wm;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = winged.WingedSkeleton;
  motions = [wm.wing_glide];
  resource BodySurf : surface_contract { chart portrait { layout = box; coverage = opaque; } chart b { layout = box; coverage = opaque; } material = opaque; }
  surface skin: BodySurf { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { ${eyePalette} void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${smallFace} ${smallHead} chart b { layout = box; fill = tone; } } }
  component Body {
    requires rig s: winged.WingedRig; requires surface u: BodySurf;
    bind bone root to s.root; bind bone torso to s.torso; bind bone head to s.head; bind bone left_wing to s.left_wing; bind bone left_wing_tip to s.left_wing_tip; bind bone right_wing to s.right_wing; bind bone right_wing_tip to s.right_wing_tip; bind bone tail to s.tail; bind bone left_leg to s.left_leg; bind bone right_leg to s.right_leg;
    geometry { bone root { cube r { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = u.b; } bone torso { cube t { origin = (-1u, 8u, -1u); size = (2u, 2u, 2u); surface = u.b; } bone head { cube h { origin = (-1u, 13u, -1u); size = (2u, 2u, 2u); surface = u.portrait; } } bone left_wing { cube lw { origin = (-5u, 10u, -1u); size = (2u, 2u, 2u); surface = u.b; } bone left_wing_tip { cube lwt { origin = (-8u, 10u, -1u); size = (2u, 2u, 2u); surface = u.b; } } } bone right_wing { cube rw { origin = (2u, 10u, -1u); size = (2u, 2u, 2u); surface = u.b; } bone right_wing_tip { cube rwt { origin = (5u, 10u, -1u); size = (2u, 2u, 2u); surface = u.b; } } } bone tail { cube tl { origin = (-1u, 8u, 2u); size = (2u, 2u, 2u); surface = u.b; } } bone left_leg { cube ll { origin = (-2u, 4u, -1u); size = (2u, 2u, 2u); surface = u.b; } } bone right_leg { cube rl { origin = (0u, 4u, -1u); size = (2u, 2u, 2u); surface = u.b; } } } } }
  }
  use main : Body { s = winged.WingedRig; u = skin; }
}`,
);

assertOk(
  'std/model/armor/helm#HelmSurface',
  'helm_c',
  'models/helm_c.ashfox',
  `ashfox 1
model helm_c {
  import "std/model/armor/helm" as h;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = h.HelmSkeleton;
  surface skin: h.HelmSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${['dome', 'rim', 'crest', 'cheek', 'neck', 'visor'].map((c) => `chart ${c} { layout = box; fill = tone; }`).join(' ')} } }
  component H {
    requires rig s: h.HelmRig; requires surface u: h.HelmSurface;
    bind bone root to s.root; bind bone visor to s.visor;
    geometry { bone root { cube d { origin = (-4u, 0u, -4u); size = (8u, 6u, 8u); surface = u.dome; } cube r { origin = (-4u, -1u, -4u); size = (8u, 1u, 8u); surface = u.rim; } cube c { origin = (-1u, 6u, -3u); size = (2u, 2u, 6u); surface = u.crest; } cube k { origin = (-5u, 0u, -2u); size = (1u, 3u, 4u); surface = u.cheek; } cube n { origin = (-3u, 0u, 4u); size = (6u, 3u, 1u); surface = u.neck; } bone visor { cube v { origin = (-3u, 2u, -5u); size = (6u, 2u, 1u); surface = u.visor; } } } }
  }
  use main : H { s = h.HelmRig; u = skin; }
}`,
);
assertOk(
  'std/model/armor/cuirass#CuirassSurface',
  'cuir_c',
  'models/cuir_c.ashfox',
  `ashfox 1
model cuir_c {
  import "std/model/armor/cuirass" as cu;
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } socket chest_armor: cu.ChestArmorSocket { joint = root; capacity = one; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  surface skin: cu.CuirassSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${['breastplate', 'trim', 'strap', 'pauldron', 'rim'].map((c) => `chart ${c} { layout = box; fill = tone; }`).join(' ')} } }
  component C {
    requires rig s: R; requires surface u: cu.CuirassSurface;
    bind bone root to s.root;
    geometry { bone root { cube b { origin = (-4u, 0u, -3u); size = (8u, 8u, 6u); surface = u.breastplate; } cube t { origin = (-3u, 8u, -2u); size = (6u, 1u, 4u); surface = u.trim; } cube st { origin = (-4u, -1u, -3u); size = (8u, 1u, 6u); surface = u.strap; } cube p { origin = (-6u, 6u, -2u); size = (2u, 2u, 4u); surface = u.pauldron; } cube rm { origin = (4u, 6u, -2u); size = (2u, 2u, 4u); surface = u.rim; } } }
  }
  use main : C { s = R; u = skin; }
}`,
);
assertOk(
  'std/model/armor/shield#ShieldSurface',
  'sh_c',
  'models/sh_c.ashfox',
  `ashfox 1
model sh_c {
  import "std/model/armor/shield" as sh;
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  surface skin: sh.ShieldSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${['face', 'tip', 'rim', 'boss', 'grip'].map((c) => `chart ${c} { layout = box; fill = tone; }`).join(' ')} } }
  component C {
    requires rig s: R; requires surface u: sh.ShieldSurface;
    bind bone root to s.root;
    geometry { bone root { cube f { origin = (-4u, 2u, -1u); size = (8u, 8u, 2u); surface = u.face; } cube tp { origin = (-3u, 0u, -1u); size = (6u, 2u, 2u); surface = u.tip; } cube rm { origin = (-5u, 2u, -1u); size = (1u, 8u, 2u); surface = u.rim; } cube bs { origin = (-1u, 5u, -2u); size = (2u, 2u, 1u); surface = u.boss; } cube gp { origin = (-1u, 4u, 1u); size = (2u, 4u, 1u); surface = u.grip; } } }
  }
  use main : C { s = R; u = skin; }
}`,
);

const boxKitCases: readonly [string, string, string, string, string, string, readonly string[]][] =
  [
    [
      'std/model/nature/rock',
      'RockRig',
      'RockSkeleton',
      'RockSurface',
      'BoulderCluster',
      'opaque',
      ['base', 'facet', 'slab', 'cap', 'scree'],
    ],
    [
      'std/model/nature/rock',
      'RockRig',
      'RockSkeleton',
      'RockSurface',
      'CliffSlab',
      'opaque',
      ['base', 'facet', 'slab', 'cap', 'scree'],
    ],
    [
      'std/model/nature/rock',
      'RockRig',
      'RockSkeleton',
      'OreSurface',
      'OreOutcrop',
      'opaque',
      [
        'base',
        'facet',
        'slab',
        'apron',
        'moss',
        'scree',
        'seam',
        'ore',
        'ore_tip',
        'ore_sub',
        'ore_sub_tip',
      ],
    ],
  ];
for (const [spec, rig, skel, surf, comp, mat, charts] of boxKitCases) {
  const chartBlocks = charts.map((c) => `chart ${c} { layout = box; fill = tone; }`).join(' ');
  assertOk(
    `${spec}#${comp}`,
    'p',
    'models/p.ashfox',
    `ashfox 1\nmodel p {\n  import "${spec}" as prop;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = prop.${skel};\n  surface skin: prop.${surf} { material = ${mat}; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${chartBlocks} } }\n  use main : prop.${comp} { skeleton = prop.${rig}; skin = skin; }\n}`,
  );
}

const grassRes = assertOk(
  'std/model/nature/foliage#GrassTuft',
  'fol_test',
  'models/fol_test.ashfox',
  `ashfox 1\nmodel fol_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.GrassSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart blade { layout = flat; fill = tone; } } }\n  use main : fol.GrassTuft { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
const fernRes = assertOk(
  'std/model/nature/foliage#FernCluster',
  'fern_test',
  'models/fern_test.ashfox',
  `ashfox 1\nmodel fern_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.FernSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart frond { layout = flat; fill = tone; } } }\n  use main : fol.FernCluster { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
const reedRes = assertOk(
  'std/model/nature/foliage#Reeds',
  'reed_test',
  'models/reed_test.ashfox',
  `ashfox 1\nmodel reed_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.ReedSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stalk { layout = box; fill = tone; } chart cattail { layout = box; fill = tone; } chart blade { layout = flat; fill = tone; } } }\n  use main : fol.Reeds { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertOk(
  'std/model/nature/foliage#FallenLog',
  'log_test',
  'models/log_test.ashfox',
  `ashfox 1\nmodel log_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.FallenLogSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart bark { layout = box; fill = tone; } chart bark_top { layout = box; fill = tone; } chart hollow { layout = box; fill = tone; } chart stub { layout = box; fill = tone; } chart moss { layout = box; fill = tone; } chart fungus { layout = box; fill = tone; } } }\n  use main : fol.FallenLog { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
const assertNoFloating = (spec: string, entry: string, file: string, src: string) => {
  const res = assertOk(spec, entry, file, src);
  assert.ok(res.ok);
  const prod = res.products.find((p) => p.kind === 'model');
  assert.ok(prod && prod.kind === 'model');
  const audit = evaluateAssetQuality(prod);
  const gate = audit.hardGates.find((g) => g.id === 'no_disconnected_floating_parts');
  assert.equal(gate?.passed, true, `${spec}: ${gate?.message ?? 'missing gate'}`);
  const buried = audit.hardGates.find((g) => g.id === 'no_buried_hidden_cubes');
  assert.equal(buried?.passed, true, `${spec}: ${buried?.message ?? 'missing buried gate'}`);
  return res;
};

const berryRes = assertNoFloating(
  'std/model/nature/foliage#BerryBush',
  'bush_test',
  'models/bush_test.ashfox',
  `ashfox 1\nmodel bush_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.BushSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stem { layout = box; fill = tone; } chart leaf_low { layout = flat; fill = tone; } chart leaf_mid { layout = flat; fill = tone; } chart leaf_top { layout = flat; fill = tone; } chart berry { layout = flat; fill = tone; } } }\n  use main : fol.BerryBush { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertNoFloating(
  'std/model/nature/foliage#Bush',
  'plain_bush_test',
  'models/plain_bush_test.ashfox',
  `ashfox 1\nmodel plain_bush_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.ShrubSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stem { layout = box; fill = tone; } chart leaf_low { layout = flat; fill = tone; } chart leaf_mid { layout = flat; fill = tone; } chart leaf_top { layout = flat; fill = tone; } } }\n  use main : fol.Bush { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertNoFloating(
  'std/model/nature/foliage#Hedge',
  'hedge_test',
  'models/hedge_test.ashfox',
  `ashfox 1\nmodel hedge_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.HedgeSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stem { layout = box; fill = tone; } chart leaf_low { layout = flat; fill = tone; } chart leaf_top { layout = flat; fill = tone; } } }\n  use main : fol.Hedge { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertNoFloating(
  'std/model/nature/foliage#Hedge(1.5)',
  'hedge_scaled_test',
  'models/hedge_scaled_test.ashfox',
  `ashfox 1\nmodel hedge_scaled_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.HedgeSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stem { layout = box; fill = tone; } chart leaf_low { layout = flat; fill = tone; } chart leaf_top { layout = flat; fill = tone; } } }\n  use main : fol.Hedge { hedge_scale = 1.5; skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
for (const treeComp of ['OakTree', 'BirchTree', 'PineTree'] as const) {
  assertNoFloating(
    `std/model/nature/foliage#${treeComp}`,
    `${treeComp.toLowerCase()}_test`,
    `models/${treeComp.toLowerCase()}_test.ashfox`,
    `ashfox 1\nmodel ${treeComp.toLowerCase()}_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.TreeSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart bark { layout = box; fill = tone; } chart crown_low { layout = flat; fill = tone; } chart crown_mid { layout = flat; fill = tone; } chart crown_top { layout = flat; fill = tone; } } }\n  use main : fol.${treeComp} { skeleton = nat.FoliageRig; skin = skin; }\n}`,
  );
}

const assertOrthogonalCrossGlb = async (
  label: string,
  compiled: ReturnType<typeof assertOk>,
  exactTriCount?: number,
): Promise<void> => {
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  const prod = compiled.products.find((p) => p.kind === 'model');
  assert.ok(prod && prod.kind === 'model');
  const glb = await compileModelGlbBytes(compiledModelToProjectDocument(prod.model));
  const { doc, bin } = parseGlb(glb);
  const diagNormals: [number, number, number][] = [];
  let totalTris = 0;
  for (let mi = 0; mi < doc.meshes.length; mi += 1) {
    const node = doc.nodes.find((n) => n.mesh === mi) ?? { mesh: mi };
    for (let pi = 0; pi < doc.meshes[mi]!.primitives.length; pi += 1) {
      const m = decodePrimitive(doc, bin, node, pi);
      for (let t = 0; t < m.indices.length; t += 3) {
        totalTris += 1;
        const [a, b, c] = [m.indices[t]! * 3, m.indices[t + 1]! * 3, m.indices[t + 2]! * 3];
        const e1 = [
          m.positions[b]! - m.positions[a]!,
          m.positions[b + 1]! - m.positions[a + 1]!,
          m.positions[b + 2]! - m.positions[a + 2]!,
        ];
        const e2 = [
          m.positions[c]! - m.positions[a]!,
          m.positions[c + 1]! - m.positions[a + 1]!,
          m.positions[c + 2]! - m.positions[a + 2]!,
        ];
        const nx = e1[1]! * e2[2]! - e1[2]! * e2[1]!;
        const ny = e1[2]! * e2[0]! - e1[0]! * e2[2]!;
        const nz = e1[0]! * e2[1]! - e1[1]! * e2[0]!;
        const len = Math.hypot(nx, ny, nz);
        if (len < 1e-6) continue;
        const [ux, uy, uz] = [nx / len, ny / len, nz / len];
        if (Math.abs(uy) < 1e-3 && Math.abs(Math.abs(ux) - Math.SQRT1_2) < 0.05) {
          diagNormals.push([ux, uy, uz]);
        }
      }
    }
  }
  if (exactTriCount !== undefined) {
    assert.equal(totalTris, exactTriCount, `${label} must export ${exactTriCount} cross triangles`);
  }
  const uniqueAxes: [number, number, number][] = [];
  for (const n of diagNormals) {
    if (!uniqueAxes.some((u) => Math.abs(u[0] * n[0] + u[1] * n[1] + u[2] * n[2]) > 0.99)) {
      uniqueAxes.push(n);
    }
  }
  assert.equal(
    uniqueAxes.length,
    2,
    `${label} exported GLB planes must form 2 distinct non-coincident cards (got ${uniqueAxes.length})`,
  );
  const dot = Math.abs(
    uniqueAxes[0]![0] * uniqueAxes[1]![0] +
      uniqueAxes[0]![1] * uniqueAxes[1]![1] +
      uniqueAxes[0]![2] * uniqueAxes[1]![2],
  );
  assert.ok(dot < 0.02, `${label} exported GLB cards must be ~90° orthogonal (|dot|=${dot})`);
};

const assertTwoSidedMaskedPlanes = async (
  label: string,
  compiled: ReturnType<typeof assertOk>,
): Promise<void> => {
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  const prod = compiled.products.find((p) => p.kind === 'model');
  assert.ok(prod && prod.kind === 'model');
  const planes = Object.values(prod.model.scene.nodes).filter((n) => n.kind === 'plane');
  assert.ok(planes.length > 0, `${label} must emit plane nodes`);
  for (const plane of planes) {
    assert.equal(plane.sidedness, 'double', `${label} plane ${plane.id} must be double-sided`);
    assert.equal(plane.faces.front.enabled, true);
    assert.equal(plane.faces.back.enabled, true);
  }
  const glb = await compileModelGlbBytes(compiledModelToProjectDocument(prod.model));
  const { doc, bin } = parseGlb(glb);
  const mats = (doc as { materials?: { alphaMode?: string; doubleSided?: boolean }[] }).materials;
  assert.ok(
    mats?.some((m) => m.alphaMode === 'MASK'),
    `${label} exported GLB must preserve alphaMode: 'MASK' for foliage planes`,
  );
  const normals: [number, number, number][] = [];
  for (let mi = 0; mi < doc.meshes.length; mi += 1) {
    const node = doc.nodes.find((n) => n.mesh === mi) ?? { mesh: mi };
    for (let pi = 0; pi < doc.meshes[mi]!.primitives.length; pi += 1) {
      const m = decodePrimitive(doc, bin, node, pi);
      for (let t = 0; t < m.indices.length; t += 3) {
        const [a, b, c] = [m.indices[t]! * 3, m.indices[t + 1]! * 3, m.indices[t + 2]! * 3];
        const e1 = [
          m.positions[b]! - m.positions[a]!,
          m.positions[b + 1]! - m.positions[a + 1]!,
          m.positions[b + 2]! - m.positions[a + 2]!,
        ];
        const e2 = [
          m.positions[c]! - m.positions[a]!,
          m.positions[c + 1]! - m.positions[a + 1]!,
          m.positions[c + 2]! - m.positions[a + 2]!,
        ];
        const nx = e1[1]! * e2[2]! - e1[2]! * e2[1]!;
        const ny = e1[2]! * e2[0]! - e1[0]! * e2[2]!;
        const nz = e1[0]! * e2[1]! - e1[1]! * e2[0]!;
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-6) normals.push([nx / len, ny / len, nz / len]);
      }
    }
  }
  const hasOppositeNormalPair = normals.some((n) =>
    normals.some((o) => n[0] * o[0] + n[1] * o[1] + n[2] * o[2] < -0.99),
  );
  assert.ok(
    hasOppositeNormalPair,
    `${label} exported GLB must emit opposing front/back triangles for two-sided foliage visibility`,
  );
};

const verifyFoliageCrossGlbs = async (): Promise<void> => {
  await assertOrthogonalCrossGlb('GrassTuft', grassRes, 8);
  await assertOrthogonalCrossGlb('FernCluster', fernRes, 8);
  await assertOrthogonalCrossGlb('Reeds', reedRes);
  await assertTwoSidedMaskedPlanes('GrassTuft', grassRes);
  await assertTwoSidedMaskedPlanes('BerryBush', berryRes);
  assert.ok(
    fs.statSync(path.join(STD_DIR, 'model', 'nature', 'foliage.ashfox')).size <= 20000,
    'foliage.ashfox stays <= 20,000 bytes',
  );
};

registerTest(verifyFoliageCrossGlbs());
