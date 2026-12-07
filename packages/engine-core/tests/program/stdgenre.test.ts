import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compileDirectoryWorkspace,
  evaluateAssetQuality,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '../../src';

const STD_DIR = path.join(path.resolve(__dirname, '../../../..'), 'library', 'std');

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
      version: 2,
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
  `ashfox 1\nmodel life_m {\n  import "std/model/rig/biped" as rig;\n  import "std/model/anatomy/human_body" as hb;\n  import "std/model/motion/humanoid/lifecycle" as life;\n  settings { density = 16; forward = north; profile = creature; }\n  skeleton = rig.BipedSkeleton;\n  motions = [life.biped_hit_light, life.biped_hit_heavy, life.biped_guard_break, life.biped_stun_loop, life.biped_death_front, life.biped_death_back, life.biped_getup, life.biped_spawn, life.biped_interact_use, life.biped_pickup, life.biped_consume_item, life.biped_victory];\n  surface skin: hb.HumanBodySurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${['pelvis', 'belt', 'waist', 'chest', 'chest_detail', 'shoulder', 'neck', 'head', 'jaw', 'brow', 'ear', 'upper_arm', 'forearm', 'hand', 'thumb', 'thigh', 'shin', 'boot_cuff', 'boot', 'sole'].map((c) => `chart ${c} box { fill = tone; }`).join(' ')} } }\n  surface face_s: hb.HumanFaceSurface { material = cutout; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 0; palette { void = #000000; tone = (#3c4252, #6f7991, #abb6cf); } ${['neutral', 'blink', 'happy', 'angry', 'hurt'].map((c) => `chart ${c} flat { fill = tone; coverage = ${'1'.repeat(12 * 8)}; }`).join(' ')} } }\n  use hb.HumanBody as body { skeleton = rig.BipedRig; skin = skin; face_surf = face_s; }\n}`,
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
  import "std/model/motion/locomotion" as loco;
  import "std/model/motion/quadruped" as qm;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = quad.QuadrupedSkeleton;
  motions = [idle_kit.quad_idle, loco.quad_trot, loco.quad_run, qm.quad_walk, qm.quad_gallop, qm.quad_sniff, qm.quad_sit, qm.quad_rest, qm.quad_pounce, qm.quad_bite, qm.quad_hit_flinch, qm.quad_death];
  use body.CanineBody as main { skeleton = quad.QuadrupedRig; skin = body.wolf_coat; }
}`,
);

const boxKitCases: readonly [string, string, string, string, string, string, readonly string[]][] =
  [
    [
      'std/model/armor/helm',
      'HelmRig',
      'HelmSkeleton',
      'HelmSurface',
      'PlateHelm',
      'double',
      ['dome', 'rim', 'crest', 'cheek', 'neck', 'visor'],
    ],
    [
      'std/model/armor/cuirass',
      'CuirassRig',
      'CuirassSkeleton',
      'CuirassSurface',
      'PlateCuirass',
      'double',
      ['breastplate', 'trim', 'strap', 'pauldron', 'rim'],
    ],
    [
      'std/model/armor/shield',
      'ShieldRig',
      'ShieldSkeleton',
      'ShieldSurface',
      'KiteShield',
      'double',
      ['face', 'tip', 'rim', 'boss', 'grip'],
    ],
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
  const chartBlocks = charts.map((c) => `chart ${c} box { fill = tone; }`).join(' ');
  assertOk(
    `${spec}#${comp}`,
    'p',
    'models/p.ashfox',
    `ashfox 1\nmodel p {\n  import "${spec}" as prop;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = prop.${skel};\n  surface skin: prop.${surf} { material = ${mat}; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${chartBlocks} } }\n  use prop.${comp} as main { skeleton = prop.${rig}; skin = skin; }\n}`,
  );
}

assertOk(
  'std/model/nature/foliage#GrassTuft',
  'fol_test',
  'models/fol_test.ashfox',
  `ashfox 1\nmodel fol_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.GrassSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart blade flat { fill = tone; } } }\n  use fol.GrassTuft as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertOk(
  'std/model/nature/foliage#FernCluster',
  'fern_test',
  'models/fern_test.ashfox',
  `ashfox 1\nmodel fern_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.FernSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart frond flat { fill = tone; } } }\n  use fol.FernCluster as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertOk(
  'std/model/nature/foliage#Reeds',
  'reed_test',
  'models/reed_test.ashfox',
  `ashfox 1\nmodel reed_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.ReedSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stalk box { fill = tone; } chart cattail box { fill = tone; } chart blade flat { fill = tone; } } }\n  use fol.Reeds as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertOk(
  'std/model/nature/foliage#FallenLog',
  'log_test',
  'models/log_test.ashfox',
  `ashfox 1\nmodel log_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.FallenLogSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart bark box { fill = tone; } chart bark_top box { fill = tone; } chart hollow box { fill = tone; } chart stub box { fill = tone; } chart moss box { fill = tone; } chart fungus box { fill = tone; } } }\n  use fol.FallenLog as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
const assertNoFloating = (spec: string, entry: string, file: string, src: string): void => {
  const res = assertOk(spec, entry, file, src);
  if (!res.ok) return;
  const prod = res.products.find((p) => p.kind === 'model');
  assert.ok(prod && prod.kind === 'model');
  const audit = evaluateAssetQuality(prod);
  const gate = audit.hardGates.find((g) => g.id === 'no_disconnected_floating_parts');
  assert.equal(gate?.passed, true, `${spec}: ${gate?.message ?? 'missing gate'}`);
  const buried = audit.hardGates.find((g) => g.id === 'no_buried_hidden_cubes');
  assert.equal(buried?.passed, true, `${spec}: ${buried?.message ?? 'missing buried gate'}`);
};

assertNoFloating(
  'std/model/nature/foliage#BerryBush',
  'bush_test',
  'models/bush_test.ashfox',
  `ashfox 1\nmodel bush_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.BushSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stem box { fill = tone; } chart mound_main box { fill = tone; } chart mound_mid box { fill = tone; } chart mound_low box { fill = tone; } chart berry box { fill = tone; } } }\n  use fol.BerryBush as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertNoFloating(
  'std/model/nature/foliage#Bush',
  'plain_bush_test',
  'models/plain_bush_test.ashfox',
  `ashfox 1\nmodel plain_bush_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.ShrubSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stem box { fill = tone; } chart mound_main box { fill = tone; } chart mound_mid box { fill = tone; } chart mound_low box { fill = tone; } } }\n  use fol.Bush as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertNoFloating(
  'std/model/nature/foliage#Hedge',
  'hedge_test',
  'models/hedge_test.ashfox',
  `ashfox 1\nmodel hedge_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.HedgeSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart hedge_block box { fill = tone; } } }\n  use fol.Hedge as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
assertNoFloating(
  'std/model/nature/foliage#Hedge(1.5)',
  'hedge_scaled_test',
  'models/hedge_scaled_test.ashfox',
  `ashfox 1\nmodel hedge_scaled_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.HedgeSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart hedge_block box { fill = tone; } } }\n  use fol.Hedge(hedge_scale = 1.5) as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
for (const treeComp of ['OakTree', 'BirchTree', 'PineTree'] as const) {
  assertNoFloating(
    `std/model/nature/foliage#${treeComp}`,
    `${treeComp.toLowerCase()}_test`,
    `models/${treeComp.toLowerCase()}_test.ashfox`,
    `ashfox 1\nmodel ${treeComp.toLowerCase()}_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.TreeSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart bark box { fill = tone; } chart crown_low box { fill = tone; } chart crown_mid box { fill = tone; } chart crown_top box { fill = tone; } } }\n  use fol.${treeComp} as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
  );
}
