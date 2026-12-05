import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  compileDirectoryWorkspace,
  evaluateAssetQuality,
  virtualLibrarySpecifierFromPath,
} from '../../src';

const repoRoot = path.resolve(__dirname, '../../../..');

const loadStdLibs = (
  dir = path.join(repoRoot, 'library/std'),
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) loadStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const virtualLibs = loadStdLibs();

const workspaceConfig = (
  entryName = 'main',
  fileName = 'main.ashfox',
  withGoblinShared = false,
): string => {
  const packages: Record<string, unknown>[] = [
    {
      name: 'audit-handgrip',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: withGoblinShared ? [{ name: 'shared_modules' }] : [],
        entries: [{ name: entryName, path: fileName }],
        modules: [],
      },
    },
  ];
  if (withGoblinShared) {
    packages.push({
      name: 'shared_modules',
      root: 'assets/module/goblin',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [],
        modules: [
          { subpath: './goblin_kit', path: 'goblin_kit.ashfox' },
          { subpath: './goblin_skins', path: 'goblin_skins.ashfox' },
        ],
      },
    });
  }
  return JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'audit-handgrip',
    packages,
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
};

const compileAndAudit = (source: string) => {
  const res = compileDirectoryWorkspace(
    workspaceConfig(),
    [{ path: 'assets/models/main.ashfox', source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const product = res.products[0];
  assert.equal(product?.kind, 'model');
  return evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
};

const gateResult = (source: string) => {
  const report = compileAndAudit(source);
  const gate = report.hardGates.find((g) => g.id === 'handheld_grip_alignment');
  assert.ok(gate, 'missing handheld_grip_alignment gate');
  return gate;
};

const makeBipedModel = (opts: {
  readonly handFrame?: string;
  readonly weaponBlock: string;
  readonly motionBlock?: string;
}): string => `ashfox 1
model main {
  import "std/model/rig/biped" as biped;
  surface contract BodySkin {
    chart hips box { coverage = opaque; }
    chart waist box { coverage = opaque; }
    chart chest box { coverage = opaque; }
    chart neck box { coverage = opaque; }
    chart head box { coverage = opaque; }
    chart arm box { coverage = opaque; }
    chart forearm box { coverage = opaque; }
    chart hand box { coverage = opaque; }
    chart leg box { coverage = opaque; }
    chart shin box { coverage = opaque; }
    chart foot box { coverage = opaque; }
    material = opaque;
  }
  surface body_surf: BodySkin {
    material = opaque;
    texture atlas {
      density = 1; atlas = (128px, 128px); background = bg; background_alpha = 255;
      palette { bg = #101218; steel = (#485260, #788496, #adbacc); cloth = (#283850, #40587a, #6888b0); }
      chart hips box { fill = cloth; pattern border { paint = steel; width = 1px; edges = all; } }
      chart waist box { fill = cloth; pattern border { paint = steel; width = 1px; edges = all; } }
      chart chest box { fill = cloth; pattern border { paint = steel; width = 1px; edges = all; } }
      chart neck box { fill = cloth; pattern border { paint = steel; width = 1px; edges = all; } }
      chart head box { fill = cloth; pattern border { paint = steel; width = 1px; edges = all; } }
      chart arm box { fill = steel; pattern border { paint = cloth; width = 1px; edges = all; } }
      chart forearm box { fill = steel; pattern border { paint = cloth; width = 1px; edges = all; } }
      chart hand box { fill = steel; pattern border { paint = cloth; width = 1px; edges = all; } }
      chart leg box { fill = steel; pattern border { paint = cloth; width = 1px; edges = all; } }
      chart shin box { fill = steel; pattern border { paint = cloth; width = 1px; edges = all; } }
      chart foot box { fill = steel; pattern border { paint = cloth; width = 1px; edges = all; } }
    }
  }
  surface contract GunSkin {
    chart receiver box { coverage = opaque; }
    chart grip box { coverage = opaque; }
    material = opaque;
  }
  surface gun_surf: GunSkin {
    material = opaque;
    texture atlas {
      density = 1; atlas = (128px, 128px); background = bg; background_alpha = 255;
      palette { bg = #101218; metal = (#505868, #808ca0, #b8c6dc); wood = (#4a3020, #7a5238, #a87656); }
      chart receiver box { fill = metal; pattern border { paint = wood; width = 1px; edges = all; } }
      chart grip box { fill = wood; pattern border { paint = metal; width = 1px; edges = all; } }
    }
  }
  component Actor {
    requires rig skeleton: biped.BipedRig;
    requires surface skin: BodySkin;
    provides socket main_hand: biped.HandGrip capacity = one;
    bind bone root to skeleton.root; bind bone pelvis to skeleton.pelvis; bind bone spine to skeleton.spine;
    bind bone chest to skeleton.chest; bind bone neck to skeleton.neck; bind bone head to skeleton.head;
    bind bone left_arm to skeleton.left_arm; bind bone left_forearm to skeleton.left_forearm; bind bone left_hand to skeleton.left_hand;
    bind bone right_arm to skeleton.right_arm; bind bone right_forearm to skeleton.right_forearm; bind bone right_hand to skeleton.right_hand;
    bind bone weapon to skeleton.weapon;
    bind bone left_leg to skeleton.left_leg; bind bone left_shin to skeleton.left_shin; bind bone left_foot to skeleton.left_foot;
    bind bone right_leg to skeleton.right_leg; bind bone right_shin to skeleton.right_shin; bind bone right_foot to skeleton.right_foot;
    bind socket main_hand to bone weapon { frame { ${opts.handFrame ?? 'origin = (0u, 0u, 1u); x = (1,0,0); y = (0,1,0); z = (0,0,1);'} } }
    geometry {
      bone root {
        bone pelvis {
          cube hips { origin = (-4u, 11u, -2.5u); size = (8u, 3u, 5u); surface = skin.hips; }
          bone spine {
            cube waist { origin = (-4u, 13.7u, -2.5u); size = (8u, 4u, 5u); surface = skin.waist; }
            bone chest {
              cube chest { origin = (-4.5u, 17.2u, -3u); size = (9u, 6u, 6u); surface = skin.chest; }
              bone neck {
                cube neck_col { origin = (-2u, 23u, -2u); size = (4u, 2u, 4u); surface = skin.neck; }
                bone head { cube skull { origin = (-4u, 24.6u, -4u); size = (8u, 8u, 8u); surface = skin.head; } }
              }
              bone left_arm {
                cube arm_l { origin = (-7u, 16.2u, -1.5u); size = (3u, 6u, 3u); surface = skin.arm; }
                bone left_forearm {
                  cube forearm_l { origin = (-7u, 12.1u, -1.5u); size = (3u, 5u, 3u); surface = skin.forearm; }
                  bone left_hand { cube hand_l { origin = (-7u, 9.5u, -1.5u); size = (3u, 3u, 3u); surface = skin.hand; } }
                }
              }
              bone right_arm {
                cube arm_r { origin = (4u, 16.2u, -1.5u); size = (3u, 6u, 3u); surface = skin.arm; }
                bone right_forearm {
                  cube forearm_r { origin = (4u, 12.1u, -1.5u); size = (3u, 5u, 3u); surface = skin.forearm; }
                  bone right_hand {
                    cube hand_r { origin = (4u, 9.5u, -1.5u); size = (3u, 3u, 3u); surface = skin.hand; }
                    bone weapon {}
                  }
                }
              }
            }
          }
          bone left_leg {
            cube leg_l { origin = (-4u, 5.9u, -2u); size = (4u, 6u, 4u); surface = skin.leg; }
            bone left_shin {
              cube shin_l { origin = (-4u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.shin; }
              bone left_foot { cube foot_l { origin = (-4u, 0u, -3u); size = (4u, 2u, 5u); surface = skin.foot; } }
            }
          }
          bone right_leg {
            cube leg_r { origin = (0u, 5.9u, -2u); size = (4u, 6u, 4u); surface = skin.leg; }
            bone right_shin {
              cube shin_r { origin = (0u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.shin; }
              bone right_foot { cube foot_r { origin = (0u, 0u, -3u); size = (4u, 2u, 5u); surface = skin.foot; } }
            }
          }
        }
      }
    }
  }
  component Weapon {
    requires socket grip: biped.HandGrip;
    requires surface skin: GunSkin;
    bind socket grip to bone root { frame { origin = (0u, 0u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }
    geometry { bone root { ${opts.weaponBlock} } }
  }
  ${opts.motionBlock ?? ''}
  settings { density = 16; forward = north; profile = creature; }
  skeleton = biped.BipedSkeleton;
  ${opts.motionBlock ? 'motions = [pierce_test];' : ''}
  use Actor as actor { skeleton = biped.BipedRig; skin = body_surf; }
  use Weapon as wpn { skin = gun_surf; }
  connect actor.main_hand -> wpn.grip;
}`;

// 1. Canonical grip centered in handle & palm passes
const validWeapon = `
  cube grip { origin = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; }
  cube receiver { origin = (-1u, 1u, -8u); size = (2u, 3u, 10u); surface = skin.receiver; }
`;
assert.equal(gateResult(makeBipedModel({ weaponBlock: validWeapon })).passed, true);

// 2. Unaligned pistol grip (receiver at origin, grip 3u below) fails handheld_grip_alignment
const offsetGripWeapon = `
  cube receiver { origin = (-1u, -2u, -8u); size = (2u, 3u, 10u); surface = skin.receiver; }
  cube grip { origin = (-1u, -5u, 1u); size = (2u, 3u, 2u); surface = skin.grip; }
`;
assert.equal(gateResult(makeBipedModel({ weaponBlock: offsetGripWeapon })).passed, false);

// 3. Severe 90deg sideways socket roll fails handheld_grip_alignment
assert.equal(
  gateResult(
    makeBipedModel({
      handFrame: 'origin = (0u, 0u, 1u); x = (0,1,0); y = (-1,0,0); z = (0,0,1);',
      weaponBlock: validWeapon,
    }),
  ).passed,
  false,
);

// 4. Severe rest body-piercing weapon hold fails handheld_grip_alignment
const piercingRestWeapon = `
  cube grip { origin = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; }
  cube barrel { origin = (-12u, 0u, -1u); size = (13u, 2u, 2u); surface = skin.receiver; }
`;
assert.equal(gateResult(makeBipedModel({ weaponBlock: piercingRestWeapon })).passed, false);

// 5. Severe mid-motion body-piercing hold fails handheld_grip_alignment
const piercingMotion = `
  motion pierce_test for biped.BipedRig {
    duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
    track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 0deg, -70deg) smooth; key 1.0s = (0deg, 0deg, 0deg) smooth; }
    track weapon.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 0deg, 0deg) smooth; key 1.0s = (0deg, 0deg, 0deg) smooth; }
  }
`;
const longSword = `
  cube grip { origin = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; }
  cube blade { origin = (-1u, 2u, -1u); size = (2u, 12u, 2u); surface = skin.receiver; }
`;
assert.equal(
  gateResult(makeBipedModel({ weaponBlock: longSword, motionBlock: piercingMotion })).passed,
  false,
);

// 5b. Diagonal 45deg inward blade swing fails handheld_grip_alignment via OBB basis columns
const diagonalPierceMotion = `
  motion pierce_test for biped.BipedRig {
    duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
    track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (25deg, 0deg, -45deg) smooth; key 1.0s = (0deg, 0deg, 0deg) smooth; }
  }
`;
assert.equal(
  gateResult(makeBipedModel({ weaponBlock: longSword, motionBlock: diagonalPierceMotion })).passed,
  false,
);

// 5c. Constant zero delta position track preserves bone rest-local translation
const zeroDeltaPosMotion = `
  motion pierce_test for biped.BipedRig {
    duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
    track pelvis.position { key 0s = (0u, 0u, 0u) linear; key 1.0s = (0u, 0u, 0u) linear; }
    track right_arm.rotation { key 0s = (18deg, 0deg, 0deg) linear; key 1.0s = (18deg, 0deg, 0deg) linear; }
  }
`;
assert.equal(
  gateResult(makeBipedModel({ weaponBlock: validWeapon, motionBlock: zeroDeltaPosMotion })).passed,
  true,
);

// 5d. Animated weapon scale expanding OBB into core body fails handheld_grip_alignment
const compiledValid = compileDirectoryWorkspace(
  workspaceConfig(),
  [{ path: 'assets/models/main.ashfox', source: makeBipedModel({ weaponBlock: validWeapon }) }],
  virtualLibs,
);
assert.equal(compiledValid.ok, true);
if (compiledValid.ok && compiledValid.products[0]?.kind === 'model') {
  const prod = compiledValid.products[0];
  const weaponBoneId = prod.telemetry?.sockets?.[0]?.boneId;
  const rootBone = Object.values(prod.model.scene.nodes).find(
    (n): n is Extract<typeof n, { kind: 'bone' }> => n.kind === 'bone' && n.parentId === null,
  );
  assert.ok(weaponBoneId && rootBone);
  const scaledModel = {
    ...prod.model,
    animations: {
      scale_clip: {
        id: 'scale_clip',
        name: 'scale_clip',
        durationSeconds: 1,
        loop: 'loop' as const,
        fps: 24,
        channels: {
          scale_ch: {
            id: 'scale_ch',
            targetNodeId: weaponBoneId,
            property: 'scale' as const,
            keys: [
              {
                id: 'k0',
                timeSeconds: 0,
                value: [1, 1, 1] as const,
                interpolation: 'linear' as const,
              },
              {
                id: 'k1',
                timeSeconds: 0.5,
                value: [8, 8, 8] as const,
                interpolation: 'linear' as const,
              },
              {
                id: 'k2',
                timeSeconds: 1,
                value: [1, 1, 1] as const,
                interpolation: 'linear' as const,
              },
            ],
          },
        },
        triggers: {},
        cues: [],
      },
    },
  };
  const scaledGate = evaluateAssetQuality({
    model: scaledModel,
    telemetry: prod.telemetry,
  }).hardGates.find((g) => g.id === 'handheld_grip_alignment');
  assert.equal(scaledGate?.passed, false, scaledGate?.message);

  // 5e. Socket under rotated rest-pose ancestor uses rest-world position (not untransformed bind pivot)
  const rotatedRootScene = {
    ...prod.model.scene,
    nodes: {
      ...prod.model.scene.nodes,
      [rootBone.id]: {
        ...rootBone,
        transform: { ...rootBone.transform, rotation: [0, 0, 90] as const },
      },
    },
  };
  const rotatedGate = evaluateAssetQuality({
    model: { ...prod.model, scene: rotatedRootScene },
    telemetry: prod.telemetry,
  }).hardGates.find((g) => g.id === 'handheld_grip_alignment');
  assert.equal(rotatedGate?.passed, true, rotatedGate?.message);
}

// 5f-h. Linear-only tracks, SAT torso bridge, and brief off-grid strikes still caught
for (const opts of [
  {
    weaponBlock: longSword,
    motionBlock: `motion pierce_test for biped.BipedRig { duration = 1.0s; fps = 24; loop = loop; rest_relative = true; track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.5s = (0deg, 0deg, -70deg) linear; key 1.0s = (0deg, 0deg, 0deg) linear; } }`,
  },
  {
    weaponBlock: `cube grip { origin = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; } cube spear_shaft { origin = (-8u, 0u, -1u); size = (40u, 2u, 2u); surface = skin.receiver; }`,
  },
  {
    weaponBlock: longSword,
    motionBlock: `motion pierce_test for biped.BipedRig { duration = 1.0s; fps = 30; loop = once; rest_relative = true; track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.06s = (0deg, 0deg, -70deg) linear; key 0.12s = (0deg, 0deg, 0deg) linear; key 1.0s = (0deg, 0deg, 0deg) linear; } }`,
  },
]) {
  assert.equal(gateResult(makeBipedModel(opts)).passed, false);
}

// 6. All armed showcase models pass handheld_grip_alignment
const showcaseTargets =
  'adventurer_ranger chibi_ranger coop_medic knight_paladin tactical_arms goblin_sapper goblin_raider goblin_pyromancer iron_brute'.split(
    ' ',
  );
const showcaseDir = path.join(repoRoot, 'showcase/assets/models');
const goblinKit = fs.readFileSync(
  path.join(repoRoot, 'showcase/assets/module/goblin/goblin_kit.ashfox'),
  'utf8',
);
const goblinSkins = fs.readFileSync(
  path.join(repoRoot, 'showcase/assets/module/goblin/goblin_skins.ashfox'),
  'utf8',
);
for (const name of showcaseTargets) {
  const raw = fs.readFileSync(path.join(showcaseDir, `${name}.ashfox`), 'utf8');
  const shared = raw.includes('shared_modules/');
  const files = [
    { path: `assets/models/${name}.ashfox`, source: raw },
    ...(shared
      ? [
          { path: 'assets/module/goblin/goblin_kit.ashfox', source: goblinKit },
          { path: 'assets/module/goblin/goblin_skins.ashfox', source: goblinSkins },
        ]
      : []),
  ];
  const compiled = compileDirectoryWorkspace(
    workspaceConfig(name, `${name}.ashfox`, shared),
    files,
    virtualLibs,
  );
  assert.equal(
    compiled.ok,
    true,
    `${name}: ${compiled.ok ? '' : JSON.stringify(compiled.diagnostics)}`,
  );
  const prod = compiled.products[0];
  assert.equal(prod?.kind, 'model');
  const gate = evaluateAssetQuality({
    model: prod.model,
    telemetry: prod.telemetry,
  }).hardGates.find((g) => g.id === 'handheld_grip_alignment');
  assert.equal(gate?.passed, true, `${name} failed handheld_grip_alignment: ${gate?.message}`);
}

// 7. Biped & FPS archery clips with ShortBow and Crossbow pass handheld_grip_alignment
const boxes = (names: string, fill: string) =>
  names
    .split(' ')
    .map((c) => `chart ${c} box { fill = ${fill}; }`)
    .join(' ');
const bowSurf = `surface bow_s: bow.ShortBowSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; wood = (#4a3020, #7a5238, #a87656); } ${boxes('grip riser limb tip string shaft fletch head', 'wood')} } }`;
const xbowSurf = `surface xbow_s: bow.CrossbowSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; wood = (#4a3020, #7a5238, #a87656); } ${boxes('stock buttstock grip rail stirrup prod string bolt', 'wood')} } }`;
const humanSurfs = `surface body_surf: body_kit.HumanBodySurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${boxes('pelvis belt waist chest chest_detail shoulder neck head jaw brow ear upper_arm forearm hand thumb thigh shin boot_cuff boot sole', 'tone')} } }
  surface face_s: body_kit.HumanFaceSurface { material = cutout; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 0; palette { bg = #000000; ink = (#101218, #20242c, #303642); } ${'neutral blink happy angry hurt'
    .split(' ')
    .map((c) => `chart ${c} flat { coverage = ${'1'.repeat(96)}; fill = ink; }`)
    .join(' ')} } }`;
for (const [label, extraSurf, imp, motions, wpn] of [
  [
    'biped bow',
    bowSurf,
    'import "std/model/motion/humanoid/bow" as archery;',
    'archery.biped_bow_draw, archery.biped_bow_aim_hold, archery.biped_bow_release',
    'use bow.ShortBow as w { skin = bow_s; } connect body.off_hand -> w.grip;',
  ],
  [
    'biped crossbow',
    xbowSurf,
    'import "std/model/motion/humanoid/crossbow" as archery;',
    'archery.biped_crossbow_aim, archery.biped_crossbow_fire, archery.biped_crossbow_reload',
    'use bow.Crossbow as w { skin = xbow_s; } connect body.main_hand -> w.grip;',
  ],
] as const) {
  const g = gateResult(
    `ashfox 1\nmodel main { import "std/model/rig/biped" as biped; import "std/model/anatomy/human_body" as body_kit; import "std/model/weapon/bow" as bow; ${imp} ${humanSurfs} ${extraSurf} settings { density = 16; forward = north; profile = creature; } skeleton = biped.BipedSkeleton; motions = [${motions}]; use body_kit.HumanBody as body { skeleton = biped.BipedRig; skin = body_surf; face_surf = face_s; } ${wpn} }`,
  );
  assert.equal(g.passed, true, `${label} failed: ${g.message}`);
}
const fpsBowGate = gateResult(
  `ashfox 1\nmodel main { import "std/model/rig/fps_arms" as fps; import "std/model/weapon/bow" as bow; import "std/model/motion/archery" as archery; surface arms_s: fps.FpsArmsSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${boxes('upper_sleeve sleeve forearm cuff glove palm thumb fingers', 'tone')} } } ${bowSurf} settings { density = 16; forward = north; profile = prop; } skeleton = fps.FpsArmsSkeleton; motions = [archery.fps_bow_draw, archery.fps_bow_aim_hold, archery.fps_bow_release]; use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_s; } use bow.FpsShortBow as fps_bow { skin = bow_s; } connect arms.weapon_socket -> fps_bow.mount; }`,
);
assert.equal(fpsBowGate.passed, true, `fps archery failed: ${fpsBowGate.message}`);

for (const [ok, extraImp, extraUse] of [
  [true, '', ''],
  [
    false,
    'import "std/model/weapon/bow" as bow;',
    `${bowSurf} use bow.ShortBow as w { skin = bow_s; } connect body.off_hand -> w.grip;`,
  ],
] as const) {
  const rep = compileAndAudit(
    `ashfox 1\nmodel main { import "std/model/rig/biped" as biped; import "std/model/anatomy/human_body" as body_kit; ${extraImp} ${humanSurfs} settings { density = 16; forward = north; profile = creature; } skeleton = biped.BipedSkeleton; use body_kit.HumanBody as body { skeleton = biped.BipedRig; skin = body_surf; face_surf = face_s; } ${extraUse} }`,
  );
  assert.equal(rep.hardGates.find((g) => g.id === 'no_baked_handheld_weapons')?.passed, ok);
}

console.log('handheld grip and weapon clearance audit checks passed');
