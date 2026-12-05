import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compileDirectoryWorkspace,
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
};

const rigCases: readonly [string, string, string, readonly string[]][] = [
  [
    'std/model/rig/vehicle',
    'VehicleRig',
    'VehicleSkeleton',
    ['root', 'chassis', 'wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr', 'door_l', 'door_r'],
  ],
  [
    'std/model/rig/mech',
    'MechRig',
    'MechSkeleton',
    [
      'root',
      'pelvis',
      'torso',
      'turret_yaw',
      'arm_l',
      'arm_r',
      'barrel_l',
      'barrel_r',
      'leg_l',
      'leg_r',
    ],
  ],
  ['std/model/rig/turret', 'TurretRig', 'TurretSkeleton', ['base', 'yaw_head', 'pitch_barrel']],
  [
    'std/model/rig/drone',
    'DroneRig',
    'DroneSkeleton',
    ['body', 'rotor_1', 'rotor_2', 'rotor_3', 'rotor_4', 'gimbal_cam'],
  ],
  [
    'std/model/rig/fps_arms',
    'FpsArmsRig',
    'FpsArmsSkeleton',
    ['camera_root', 'arm_l', 'arm_r', 'hand_l', 'hand_r', 'weapon_mount', 'mag', 'bolt'],
  ],
];
for (const [spec, rigName, skelName, bones] of rigCases) {
  const bindLines = bones.map((b) => `bind bone ${b} to skeleton.${b};`).join(' ');
  const boneTrees = bones
    .slice(1)
    .map(
      (b) =>
        `bone ${b} { cube c_${b} { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = skin.b_${b}; } }`,
    )
    .join(' ');
  const chartDecls = bones.map((b) => `chart b_${b} box { coverage = opaque; }`).join(' ');
  const chartFills = bones.map((b) => `chart b_${b} box { fill = tone; }`).join(' ');
  assertOk(
    spec,
    'm',
    'models/m.ashfox',
    `ashfox 1\nmodel m {\n  import "${spec}" as r;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = r.${skelName};\n  surface contract Skin { ${chartDecls} material = opaque; }\n  surface skin: Skin { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${chartFills} } }\n  component Body { requires rig skeleton: r.${rigName}; requires surface skin: Skin; ${bindLines} geometry { bone ${bones[0]} { cube c_${bones[0]} { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.b_${bones[0]}; } ${boneTrees} } } }\n  use Body as main { skeleton = r.${rigName}; skin = skin; }\n}`,
  );
}

assertOk(
  'std/model/motion/humanoid/zombie',
  'zom',
  'models/zom.ashfox',
  `ashfox 1\nmodel zom {\n  import "std/model/rig/biped" as rig;\n  import "std/model/motion/humanoid/zombie" as anim;\n  settings { density = 16; forward = north; profile = creature; }\n  skeleton = rig.BipedSkeleton;\n  motions = [anim.shamble, anim.crawl, anim.bite_lunge, anim.stagger, anim.collapse];\n  surface contract Skin { chart body box { coverage = opaque; } material = opaque; }\n  surface skin: Skin { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart body box { fill = tone; } } }\n  component Body {\n    requires rig s: rig.BipedRig; requires surface u: Skin;\n    bind bone root to s.root; bind bone pelvis to s.pelvis; bind bone spine to s.spine; bind bone chest to s.chest; bind bone neck to s.neck; bind bone head to s.head; bind bone left_arm to s.left_arm; bind bone left_forearm to s.left_forearm; bind bone left_hand to s.left_hand; bind bone right_arm to s.right_arm; bind bone right_forearm to s.right_forearm; bind bone right_hand to s.right_hand; bind bone weapon to s.weapon; bind bone left_leg to s.left_leg; bind bone left_shin to s.left_shin; bind bone left_foot to s.left_foot; bind bone right_leg to s.right_leg; bind bone right_shin to s.right_shin; bind bone right_foot to s.right_foot;\n    geometry { bone root { cube r { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone pelvis { cube p { origin = (-1u, 11u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone spine { cube sp { origin = (-1u, 14u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone chest { cube t { origin = (-1u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone neck { cube nk { origin = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone head { cube h { origin = (-1u, 25u, -1u); size = (2u, 2u, 2u); surface = u.body; } } } bone left_arm { cube la { origin = (-6u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_forearm { cube lfa { origin = (-6u, 13u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_hand { cube lh { origin = (-6u, 10u, -1u); size = (2u, 2u, 2u); surface = u.body; } } } } bone right_arm { cube ra { origin = (4u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_forearm { cube rfa { origin = (4u, 13u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_hand { cube rh { origin = (4u, 10u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone weapon { cube w { origin = (4u, 10u, -3u); size = (2u, 2u, 2u); surface = u.body; } } } } } } } bone left_leg { cube ll { origin = (-3u, 6u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_shin { cube ls { origin = (-3u, 2u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_foot { cube lf { origin = (-3u, 0u, -2u); size = (2u, 2u, 2u); surface = u.body; } } } } bone right_leg { cube rl { origin = (1u, 6u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_shin { cube rs { origin = (1u, 2u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_foot { cube rf { origin = (1u, 0u, -2u); size = (2u, 2u, 2u); surface = u.body; } } } } } } }\n  }\n  use Body as main { s = rig.BipedRig; u = skin; }\n}`,
);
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
    [
      'std/model/nature/survival',
      'PropRig',
      'PropSkeleton',
      'CampfireSurface',
      'Campfire',
      'double',
      ['ash', 'stone', 'log', 'ember'],
    ],
    [
      'std/model/nature/survival',
      'PropRig',
      'PropSkeleton',
      'GeneratorSurface',
      'Generator',
      'double',
      ['skid', 'engine', 'tank', 'panel', 'exhaust'],
    ],
    [
      'std/model/nature/survival',
      'PropRig',
      'PropSkeleton',
      'BarricadeSurface',
      'Barricade',
      'double',
      ['post', 'plank', 'brace'],
    ],
    [
      'std/model/nature/survival',
      'PropRig',
      'PropSkeleton',
      'CrateSurface',
      'SupplyCrate',
      'double',
      ['body', 'lid', 'strap', 'latch'],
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

const truckCharts = [
  'underbody',
  'axle',
  'rocker',
  'bumper',
  'flare',
  'exhaust',
  'hood',
  'hood_bulge',
  'fender',
  'grille',
  'front_cheek',
  'bezel',
  'light',
  'interior',
  'firewall',
  'cowl',
  'windshield',
  'rear_window',
  'a_pillar',
  'b_pillar',
  'bulkhead',
  'rear_post',
  'cab',
  'cab_crown',
  'dashboard',
  'gauge',
  'console',
  'shifter',
  'steering_col',
  'steering_spoke',
  'steering_h',
  'steering_v',
  'trim',
  'door_handle',
  'mirror',
  'seat',
  'seat_back',
  'headrest',
  'bed_floor',
  'bed_wall',
  'tailgate',
  'rollbar_post',
  'rollbar_top',
  'tire',
  'rim',
  'hub',
  'door',
  'door_pillar',
  'door_top',
]
  .map((c) => `chart ${c} box { fill = tone; }`)
  .join(' ');
assertOk(
  'std/model/motion/vehicle',
  'veh',
  'models/veh.ashfox',
  `ashfox 1\nmodel veh {\n  import "std/model/rig/vehicle" as vr;\n  import "std/model/motion/vehicle" as vm;\n  import "std/model/nature/survival" as surv;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = vr.VehicleSkeleton;\n  motions = [vm.drive_spin, vm.suspension_bump, vm.door_open];\n  surface skin: surv.TruckSurface { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${truckCharts} } }\n  use surv.PickupTruck as main { skeleton = vr.VehicleRig; skin = skin; }\n}`,
);
assertOk(
  'std/model/motion/firearm',
  'fps',
  'models/fps.ashfox',
  `ashfox 1\nmodel fps {\n  import "std/model/rig/fps_arms" as fr;\n  import "std/model/motion/firearm" as fm;\n  import "std/model/weapon/firearm_kit" as fk;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = fr.FpsArmsSkeleton;\n  motions = [fm.idle_ready, fm.ads_aim, fm.fire_recoil, fm.reload_mag, fm.melee_bash, fm.weapon_draw, fm.weapon_holster, fm.weapon_swap, fm.reload_shotgun_shell];\n  surface arms_skin: fr.FpsArmsSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart upper_sleeve box { fill = tone; } chart sleeve box { fill = tone; } chart forearm box { fill = tone; } chart cuff box { fill = tone; } chart glove box { fill = tone; } chart palm box { fill = tone; } chart thumb box { fill = tone; } chart fingers box { fill = tone; } } }\n  surface skin: fk.RifleSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart receiver box { fill = tone; } chart lower box { fill = tone; } chart magwell box { fill = tone; } chart handguard box { fill = tone; } chart barrel box { fill = tone; } chart muzzle box { fill = tone; } chart stock box { fill = tone; } chart grip box { fill = tone; } chart rail box { fill = tone; } chart mag box { fill = tone; } chart bolt box { fill = tone; } } }\n  use fr.FpsArmsBody as arms { skeleton = fr.FpsArmsRig; skin = arms_skin; }\n  use fk.AssaultRifle as main { skin = skin; }\n  use fk.RifleMag as mag { skin = skin; }\n  use fk.RifleBolt as bolt { skin = skin; }\n  connect arms.weapon_socket -> main.mount;\n  connect main.mag_well -> mag.mount;\n  connect main.bolt_slot -> bolt.mount;\n}`,
);
assertOk(
  'std/model/motion/humanoid/rifle#biped',
  'biped_fps',
  'models/biped_fps.ashfox',
  `ashfox 1\nmodel biped_fps {\n  import "std/model/rig/biped" as rig;\n  import "std/model/rig/fps_arms" as fps;\n  import "std/model/weapon/firearm_kit" as fk;\n  import "std/model/motion/humanoid/rifle" as fm;\n  settings { density = 16; forward = north; profile = creature; }\n  skeleton = rig.BipedSkeleton;\n  motions = [fm.biped_rifle_idle, fm.biped_rifle_walk, fm.biped_rifle_aim];\n  surface contract Skin { chart body box { coverage = opaque; } material = opaque; }\n  surface skin: Skin { material = opaque; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart body box { fill = tone; } } }\n  surface wpn_skin: fk.RifleSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart receiver box { fill = tone; } chart lower box { fill = tone; } chart magwell box { fill = tone; } chart handguard box { fill = tone; } chart barrel box { fill = tone; } chart muzzle box { fill = tone; } chart stock box { fill = tone; } chart grip box { fill = tone; } chart rail box { fill = tone; } chart mag box { fill = tone; } chart bolt box { fill = tone; } } }\n  component Body {\n    requires rig s: rig.BipedRig; requires surface u: Skin; provides socket wpn_mount: fps.WeaponMount capacity = one;\n    bind bone root to s.root; bind bone pelvis to s.pelvis; bind bone spine to s.spine; bind bone chest to s.chest; bind bone neck to s.neck; bind bone head to s.head; bind bone left_arm to s.left_arm; bind bone left_forearm to s.left_forearm; bind bone left_hand to s.left_hand; bind bone right_arm to s.right_arm; bind bone right_forearm to s.right_forearm; bind bone right_hand to s.right_hand; bind bone weapon to s.weapon; bind bone left_leg to s.left_leg; bind bone left_shin to s.left_shin; bind bone left_foot to s.left_foot; bind bone right_leg to s.right_leg; bind bone right_shin to s.right_shin; bind bone right_foot to s.right_foot;\n    bind socket wpn_mount to bone weapon { frame { origin = (0.5u, 0u, 1u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }\n    geometry { bone root { cube r { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone pelvis { cube p { origin = (-1u, 11u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone spine { cube sp { origin = (-1u, 14u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone chest { cube t { origin = (-1u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone neck { cube nk { origin = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone head { cube h { origin = (-1u, 25u, -1u); size = (2u, 2u, 2u); surface = u.body; } } } bone left_arm { cube la { origin = (-6u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_forearm { cube lfa { origin = (-6u, 13u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_hand { cube lh { origin = (-6u, 10u, -1u); size = (2u, 2u, 2u); surface = u.body; } } } } bone right_arm { cube ra { origin = (4u, 17u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_forearm { cube rfa { origin = (4u, 13u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_hand { cube rh { origin = (4u, 10u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone weapon {} } } } } } bone left_leg { cube ll { origin = (-3u, 6u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_shin { cube ls { origin = (-3u, 2u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone left_foot { cube lf { origin = (-3u, 0u, -2u); size = (2u, 2u, 2u); surface = u.body; } } } } bone right_leg { cube rl { origin = (1u, 6u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_shin { cube rs { origin = (1u, 2u, -1u); size = (2u, 2u, 2u); surface = u.body; } bone right_foot { cube rf { origin = (1u, 0u, -2u); size = (2u, 2u, 2u); surface = u.body; } } } } } } }\n  }\n  use Body as main { s = rig.BipedRig; u = skin; }\n  use fk.AssaultRifle as rifle { skin = wpn_skin; }\n  use fk.RifleMag as mag { skin = wpn_skin; }\n  use fk.RifleBolt as bolt { skin = wpn_skin; }\n  connect main.wpn_mount -> rifle.mount;\n  connect rifle.mag_well -> mag.mount;\n  connect rifle.bolt_slot -> bolt.mount;\n}`,
);
assertOk(
  'std/model/motion/mech',
  'mech_mot',
  'models/mech_mot.ashfox',
  `ashfox 1\nmodel mech_mot {\n  import "std/model/rig/mech" as mr;\n  import "std/model/motion/mech" as mm;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = mr.MechSkeleton;\n  motions = [mm.mech_stomp];\n  surface contract S { chart b box { coverage = opaque; } material = opaque; }\n  surface skin: S { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart b box { fill = tone; } } }\n  component C { requires rig s: mr.MechRig; requires surface u: S; bind bone root to s.root; geometry { bone root { cube c { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.b; } } } }\n  use C as main { s = mr.MechRig; u = skin; }\n}`,
);
for (const [comp, surf, charts] of [
  [
    'OakTree',
    'OakSurface',
    [
      'root',
      'root_flare',
      'bark',
      'bark_upper',
      'bough',
      'twig',
      'canopy_low',
      'canopy_mid',
      'canopy_top',
      'canopy_crown',
    ],
  ],
  [
    'PineTree',
    'TreeSurface',
    [
      'root',
      'root_flare',
      'bark',
      'bark_upper',
      'bough',
      'twig',
      'canopy_low',
      'canopy_mid',
      'canopy_top',
      'canopy_crown',
      'leaf_card',
    ],
  ],
  ['DeadTree', 'DeadTreeSurface', ['root', 'root_flare', 'bark', 'bark_upper', 'bough', 'twig']],
] as const) {
  const fills = charts
    .map((c) => `chart ${c} ${c === 'leaf_card' ? 'flat' : 'box'} { fill = tone; }`)
    .join(' ');
  assertOk(
    `std/model/nature/tree#${comp}`,
    'tree_test',
    'models/tree_test.ashfox',
    `ashfox 1\nmodel tree_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/tree" as tree;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: tree.${surf} { material = ${surf === 'TreeSurface' ? 'cutout' : 'double'}; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${fills} } }\n  use tree.${comp} as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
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
assertOk(
  'std/model/nature/foliage#BerryBush',
  'bush_test',
  'models/bush_test.ashfox',
  `ashfox 1\nmodel bush_test {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.BushSurface { material = cutout; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart stem box { fill = tone; } chart mound_main box { fill = tone; } chart mound_mid box { fill = tone; } chart mound_low box { fill = tone; } chart berry box { fill = tone; } chart leaf_card flat { fill = tone; } } }\n  use fol.BerryBush as main { skeleton = nat.FoliageRig; skin = skin; }\n}`,
);
