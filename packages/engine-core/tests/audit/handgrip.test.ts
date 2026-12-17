import assert from 'node:assert/strict';
import { evaluateAssetQuality } from '../../src';
import { eyeFace, eyePalette, eyeStamp } from '../support/eyes';
import { compileAndAuditDirModel, compileDirModel, modelGate } from './harness';

const gripGate = (source: string) =>
  modelGate(compileAndAuditDirModel(source, { name: 'audit-handgrip' }), 'handheld_grip_alignment');

const boxes = (names: string, fill: string) =>
  names
    .split(' ')
    .map((c) => `chart ${c} { layout = box; fill = ${fill}; }`)
    .join(' ');

const makeBipedModel = (opts: {
  readonly handFrame?: string;
  readonly weaponBlock: string;
  readonly motionBlock?: string;
}): string => `ashfox 1
model main {
  import "std/model/rig/biped" as biped;
  resource BodySkin : surface_contract {
    ${'hips waist chest neck head arm forearm hand leg shin foot'
      .split(' ')
      .map((c) => `chart ${c} { layout = box; coverage = opaque; }`)
      .join(' ')}
    material = opaque;
  }
  surface body_surf: BodySkin {
    material = opaque;
    texture atlas {
      density = 1; atlas = (128px, 128px); background = bg; background_alpha = 255;
      palette { ${eyePalette} bg = #101218; steel = (#485260, #788496, #adbacc); cloth = (#283850, #40587a, #6888b0); }
      ${'hips waist chest neck leg shin foot'
        .split(' ')
        .map(
          (c) =>
            `chart ${c} { layout = box; fill = cloth; pattern border { paint = steel; width = 1px; edges = all; } }`,
        )
        .join(' ')}
      ${eyeStamp} chart head { layout = box; fill = cloth; pattern border { paint = steel; width = 1px; edges = all; } ${eyeFace(2, 3)} }
      ${'arm forearm hand'
        .split(' ')
        .map(
          (c) =>
            `chart ${c} { layout = box; fill = steel; pattern border { paint = cloth; width = 1px; edges = all; } }`,
        )
        .join(' ')}
    }
  }
  resource GunSkin : surface_contract {
    chart receiver { layout = box; coverage = opaque; }
    chart grip { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface gun_surf: GunSkin {
    material = opaque;
    texture atlas {
      density = 1; atlas = (128px, 128px); background = bg; background_alpha = 255;
      palette { bg = #101218; metal = (#505868, #808ca0, #b8c6dc); wood = (#4a3020, #7a5238, #a87656); }
      chart receiver { layout = box; fill = metal; pattern border { paint = wood; width = 1px; edges = all; } }
      chart grip { layout = box; fill = wood; pattern border { paint = metal; width = 1px; edges = all; } }
    }
  }
  component Actor {
    requires rig skeleton: biped.BipedRig;
    requires surface skin: BodySkin;
    provides socket main_hand: biped.HandGrip capacity = one;
    ${'root pelvis spine chest neck head left_arm left_forearm left_hand right_arm right_forearm right_hand weapon left_leg left_shin left_foot right_leg right_shin right_foot'
      .split(' ')
      .map((b) => `bind bone ${b} to skeleton.${b};`)
      .join(' ')}
    bind socket main_hand to bone weapon { frame { ${opts.handFrame ?? 'at = (0u, 0u, 1u); x_axis = (1,0,0); y_axis = (0,1,0); z_axis = (0,0,1);'} } }
    geometry {
      bone root {
        bone pelvis {
          cube hips { at = (-4u, 11u, -2u); size = (8u, 3u, 4u); surface = skin.hips; }
          bone spine {
            cube waist { at = (-4u, 14u, -2.5u); size = (8u, 4u, 5u); surface = skin.waist; }
            bone chest {
              cube chest { at = (-4.5u, 17.2u, -3u); size = (9u, 6u, 6u); surface = skin.chest; }
              bone neck {
                cube neck_col { at = (-2u, 23u, -2u); size = (4u, 2u, 4u); surface = skin.neck; }
                bone head { cube skull { at = (-4u, 24.6u, -4u); size = (8u, 8u, 8u); surface = skin.head; } }
              }
              bone left_arm {
                cube arm_l { at = (-7u, 18u, -2u); size = (3u, 6u, 4u); surface = skin.arm; }
                bone left_forearm {
                  cube forearm_l { at = (-7u, 12u, -2u); size = (3u, 6u, 4u); surface = skin.forearm; }
                  bone left_hand { cube hand_l { at = (-7u, 9u, -2u); size = (3u, 3u, 4u); surface = skin.hand; } }
                }
              }
              bone right_arm {
                cube arm_r { at = (4u, 18u, -2u); size = (3u, 6u, 4u); surface = skin.arm; }
                bone right_forearm {
                  cube forearm_r { at = (4u, 12u, -2u); size = (3u, 6u, 4u); surface = skin.forearm; }
                  bone right_hand {
                    cube hand_r { at = (4u, 9u, -2u); size = (3u, 3u, 4u); surface = skin.hand; }
                    bone weapon {}
                  }
                }
              }
            }
          }
          bone left_leg {
            cube leg_l { at = (-4u, 6u, -2u); size = (4u, 5u, 4u); surface = skin.leg; }
            bone left_shin {
              cube shin_l { at = (-4u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.shin; }
              bone left_foot { cube foot_l { at = (-4u, 0u, -3u); size = (4u, 2u, 5u); surface = skin.foot; } }
            }
          }
          bone right_leg {
            cube leg_r { at = (0u, 6u, -2u); size = (4u, 5u, 4u); surface = skin.leg; }
            bone right_shin {
              cube shin_r { at = (0u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.shin; }
              bone right_foot { cube foot_r { at = (0u, 0u, -3u); size = (4u, 2u, 5u); surface = skin.foot; } }
            }
          }
        }
      }
    }
  }
  component Weapon {
    requires socket grip: biped.HandGrip;
    requires surface skin: GunSkin;
    bind socket grip to bone root { frame { at = (0u, 0u, 0u); x_axis = (1,0,0); y_axis = (0,1,0); z_axis = (0,0,1); } }
    geometry { bone root { ${opts.weaponBlock} } }
  }
  ${opts.motionBlock ?? ''}
  settings { density = 16; forward = north; profile = creature; }
  skeleton = biped.BipedSkeleton;
  ${opts.motionBlock ? 'motions = [pierce_test];' : ''}
  use actor : Actor { skeleton = biped.BipedRig; skin = body_surf; }
  use wpn : Weapon { skin = gun_surf; }
  connect actor.main_hand -> wpn.grip;
}`;

const testGripClearanceAndPosing = (): void => {
  const validWeapon = `
    cube grip { grip_contact=true; at = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; }
    cube receiver { at = (-1u, 2u, -8u); size = (2u, 3u, 10u); surface = skin.receiver; }
  `;
  const longSword = `
    cube grip { grip_contact=true; at = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; }
    cube blade { at = (-1u, 2u, -1u); size = (2u, 12u, 2u); surface = skin.receiver; }
  `;
  const zeroDeltaPosMotion = `
    motion pierce_test : biped.BipedRig {
      duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
      track pelvis.position { key 0s = (0u, 0u, 0u) linear; key 1.0s = (0u, 0u, 0u) linear; }
      track right_arm.rotation { key 0s = (18deg, 0deg, 0deg) linear; key 1.0s = (18deg, 0deg, 0deg) linear; }
    }
  `;

  const cases: readonly {
    readonly label: string;
    readonly opts: Parameters<typeof makeBipedModel>[0];
    readonly expected: boolean;
  }[] = [
    { label: 'canonical grip', opts: { weaponBlock: validWeapon }, expected: true },
    {
      label: 'offset pistol grip',
      opts: {
        weaponBlock: `cube receiver { at = (-1u, -2u, -8u); size = (2u, 2u, 10u); surface = skin.receiver; } cube grip { grip_contact=true; at = (-1u, -5u, 1u); size = (2u, 3u, 2u); surface = skin.grip; }`,
      },
      expected: false,
    },
    {
      label: '90deg sideways socket roll',
      opts: {
        handFrame: 'at = (0u, 0u, 1u); x_axis = (0,1,0); y_axis = (-1,0,0); z_axis = (0,0,1);',
        weaponBlock: validWeapon,
      },
      expected: false,
    },
    {
      label: 'rest body-piercing barrel',
      opts: {
        weaponBlock: `cube grip { grip_contact=true; at = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; } cube barrel { at = (-12u, 2u, -1u); size = (13u, 2u, 2u); surface = skin.receiver; }`,
      },
      expected: false,
    },
    {
      label: 'mid-motion smooth body-piercing swing',
      opts: {
        weaponBlock: longSword,
        motionBlock: `motion pierce_test : biped.BipedRig { duration = 1.0s; fps = 24; loop = loop; rest_relative = true; track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 0deg, -70deg) smooth; key 1.0s = (0deg, 0deg, 0deg) smooth; } track weapon.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 0deg, 0deg) smooth; key 1.0s = (0deg, 0deg, 0deg) smooth; } }`,
      },
      expected: false,
    },
    {
      label: 'diagonal 45deg inward blade swing',
      opts: {
        weaponBlock: longSword,
        motionBlock: `motion pierce_test : biped.BipedRig { duration = 1.0s; fps = 24; loop = loop; rest_relative = true; track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (25deg, 0deg, -45deg) smooth; key 1.0s = (0deg, 0deg, 0deg) smooth; } }`,
      },
      expected: false,
    },
    {
      label: 'zero delta position preserves rest-local translation',
      opts: { weaponBlock: validWeapon, motionBlock: zeroDeltaPosMotion },
      expected: true,
    },
    {
      label: 'linear-only piercing swing',
      opts: {
        weaponBlock: longSword,
        motionBlock: `motion pierce_test : biped.BipedRig { duration = 1.0s; fps = 24; loop = loop; rest_relative = true; track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.5s = (0deg, 0deg, -70deg) linear; key 1.0s = (0deg, 0deg, 0deg) linear; } }`,
      },
      expected: false,
    },
    {
      label: 'SAT torso-bridging spear shaft',
      opts: {
        weaponBlock: `cube grip { grip_contact=true; at = (-1u, -2u, -1u); size = (2u, 4u, 2u); surface = skin.grip; } cube spear_shaft { at = (-8u, 2u, -1u); size = (40u, 2u, 2u); surface = skin.receiver; }`,
      },
      expected: false,
    },
    {
      label: 'brief off-grid strike',
      opts: {
        weaponBlock: longSword,
        motionBlock: `motion pierce_test : biped.BipedRig { duration = 1.0s; fps = 30; loop = once; rest_relative = true; track right_arm.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.06s = (0deg, 0deg, -70deg) linear; key 0.12s = (0deg, 0deg, 0deg) linear; key 1.0s = (0deg, 0deg, 0deg) linear; } }`,
      },
      expected: false,
    },
  ];
  for (const { label, opts, expected } of cases) {
    assert.equal(gripGate(makeBipedModel(opts)).passed, expected, label);
  }

  // Animated weapon scale expanding OBB into core body fails; rotated rest-pose ancestor passes.
  const prod = compileDirModel(makeBipedModel({ weaponBlock: validWeapon }), {
    name: 'audit-handgrip',
  });
  const weaponBoneId = prod.telemetry?.sockets?.[0]?.boneId;
  const rootBone = Object.values(prod.model.scene.nodes).find(
    (n): n is Extract<typeof n, { kind: 'bone' }> => n.kind === 'bone' && n.parentId === null,
  );
  assert.ok(weaponBoneId && rootBone);
  const scaledGate = modelGate(
    evaluateAssetQuality({
      model: {
        ...prod.model,
        animations: {
          scale_clip: {
            id: 'scale_clip',
            name: 'scale_clip',
            durationSeconds: 1,
            loop: 'loop',
            fps: 24,
            channels: {
              scale_ch: {
                id: 'scale_ch',
                targetNodeId: weaponBoneId,
                property: 'scale',
                keys: [
                  { id: 'k0', timeSeconds: 0, value: [1, 1, 1], interpolation: 'linear' },
                  { id: 'k1', timeSeconds: 0.5, value: [8, 8, 8], interpolation: 'linear' },
                  { id: 'k2', timeSeconds: 1, value: [1, 1, 1], interpolation: 'linear' },
                ],
              },
            },
            triggers: {},
            cues: [],
          },
        },
      },
      telemetry: prod.telemetry,
    }),
    'handheld_grip_alignment',
  );
  assert.equal(scaledGate.passed, false, scaledGate.message);

  const rotatedGate = modelGate(
    evaluateAssetQuality({
      model: {
        ...prod.model,
        scene: {
          ...prod.model.scene,
          nodes: {
            ...prod.model.scene.nodes,
            [rootBone.id]: {
              ...rootBone,
              transform: { ...rootBone.transform, rotation: [0, 0, 90] },
            },
          },
        },
      },
      telemetry: prod.telemetry,
    }),
    'handheld_grip_alignment',
  );
  assert.equal(rotatedGate.passed, true, rotatedGate.message);

  // Skeleton mismatch moves socket away from hand solid.
  for (const [rig, expected] of [
    ['BipedSkeleton', true],
    ['DwarfBipedSkeleton', false],
  ] as const) {
    const source = makeBipedModel({
      weaponBlock: validWeapon,
      motionBlock: zeroDeltaPosMotion,
    }).replace('biped.BipedSkeleton', `biped.${rig}`);
    const gate = gripGate(source);
    assert.equal(gate.passed, expected, `${rig}: ${gate.message}`);
    if (!expected) assert.match(gate.message, /from hand solid/);
  }
};

const testCanonicalNegZAxis = (): void => {
  const standaloneStaff = (dirSign: 1 | -1) => `ashfox 1
model main {
  import "std/model/weapon/staff" as stf;
  import "std/model/rig/biped" as biped;
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } socket grip: biped.HandGrip { joint = root; capacity = one; } anchor tip { joint = root; offset = (0u, 0u, ${dirSign * 16}u); } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  surface skin: stf.MageStaffSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${boxes('shaft wrap ferrule cradle orb ring', 'tone')} } }
  component Body {
    requires rig s: R; requires surface u: stf.MageStaffSurface;
    bind bone root to s.root;
    geometry { bone root {
      cube handle { at = (-1u, -1u, -2u); size = (2u, 2u, 4u); surface = u.wrap; }
      cube ferrule { at = (-1u, -1u, ${dirSign === -1 ? 2 : -4}u); size = (2u, 2u, 2u); surface = u.ferrule; }
      cube shaft { at = (-1u, -1u, ${dirSign === -1 ? -10 : 2}u); size = (2u, 2u, 8u); surface = u.shaft; }
      cube ring { at = (-1u, -1u, ${dirSign === -1 ? -12 : 10}u); size = (2u, 2u, 2u); surface = u.ring; }
      cube cradle { at = (-1u, -1u, ${dirSign === -1 ? -14 : 12}u); size = (2u, 2u, 2u); surface = u.cradle; }
      cube head { at = (-2u, -2u, ${dirSign === -1 ? -18 : 14}u); size = (4u, 4u, 4u); surface = u.orb; }
    } }
  }
  use main : Body { s = R; u = skin; }
}`;
  assert.equal(gripGate(standaloneStaff(-1)).passed, true, '-Z standalone staff passes');
  assert.equal(gripGate(standaloneStaff(1)).passed, false, '+Z standalone staff fails');

  const viaHook = (sign: number) =>
    standaloneStaff(-1)
      .replace('import "std/model/rig/biped" as biped;', 'import "std/core/hook/combat" as hooks;')
      .replace('socket grip: biped.HandGrip { joint = root; capacity = one; }', '')
      .replace(
        'skeleton = S;',
        `skeleton = S; anchor opal : hooks.WeaponGripAnchor { bone = root; at = (0u,0u,0u); normal = (0,0,${sign}); }`,
      );
  assert.equal(gripGate(viaHook(1)).passed, true);
  assert.equal(gripGate(viaHook(-1)).passed, false);
  assert.throws(() => gripGate(viaHook(0)), /nonzero axis/);

  const rotatedGripStaff = (mode: 'modelNegZ' | 'gripNegZ') => `ashfox 1
model main {
  import "std/model/weapon/staff" as stf;
  import "std/model/rig/biped" as biped;
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    socket grip: biped.HandGrip { joint = root; capacity = one; frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 0, -1); z_axis = (0, 1, 0); } }
    anchor tip { joint = root; offset = ${mode === 'gripNegZ' ? '(0u, -16u, 0u)' : '(0u, 0u, -16u)'}; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 4u, 0u); frame { x_axis = (0, 0, 1); y_axis = (0, 1, 0); z_axis = (-1, 0, 0); } } }
  skeleton = S;
  surface skin: stf.MageStaffSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${boxes('shaft wrap ferrule cradle orb ring', 'tone')} } }
  component Body {
    requires rig s: R; requires surface u: stf.MageStaffSurface;
    bind bone root to s.root;
    geometry { bone root {
      cube handle { at = (-1u, -1u, -1u); size = (2u, 2u, 2u); surface = u.wrap; }
      cube ferrule { at = ${mode === 'gripNegZ' ? '(-1u, 1u, -1u)' : '(-1u, -1u, 1u)'}; size = (2u, 2u, 2u); surface = u.ferrule; }
      cube shaft { at = ${mode === 'gripNegZ' ? '(-1u, -10u, -1u); size = (2u, 9u, 2u)' : '(-1u, -1u, -10u); size = (2u, 2u, 9u)'}; surface = u.shaft; }
      cube ring { at = ${mode === 'gripNegZ' ? '(-1u, -12u, -1u)' : '(-1u, -1u, -12u)'}; size = (2u, 2u, 2u); surface = u.ring; }
      cube cradle { at = ${mode === 'gripNegZ' ? '(-1u, -14u, -1u)' : '(-1u, -1u, -14u)'}; size = (2u, 2u, 2u); surface = u.cradle; }
      cube head { at = ${mode === 'gripNegZ' ? '(-2u, -18u, -2u)' : '(-2u, -2u, -18u)'}; size = (4u, 4u, 4u); surface = u.orb; }
    } }
  }
  use main : Body { s = R; u = skin; }
}`;
  assert.equal(gripGate(rotatedGripStaff('modelNegZ')).passed, false);
  assert.equal(gripGate(rotatedGripStaff('gripNegZ')).passed, true);

  const wpnSurf = `resource WpnSurf : surface_contract { chart body { layout = box; coverage = opaque; } chart tip { layout = box; coverage = opaque; } material = double; } surface wpn_s: WpnSurf { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; wood = (#4a3020, #7a5238, #a87656); } chart body { layout = box; fill = wood; } chart tip { layout = box; fill = wood; } } }`;
  const humanSurfs = `surface body_surf: body_kit.HumanBodySurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${boxes('pelvis belt waist chest chest_detail shoulder neck head jaw brow ear upper_arm forearm hand thumb thigh shin boot_cuff boot sole', 'tone')} } }
  surface face_s: body_kit.HumanFaceSurface { material = cutout; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 0; palette { bg = #000000; glint = ramp(#e1dec4, warm); ink = (#101218, #20242c, #303642); } ${'neutral blink happy angry hurt'
    .split(' ')
    .map(
      (c) =>
        `chart ${c} { layout = flat; mask { rect full { at = (0px, 0px); size = (6px, 4px); } } fill = ink; pattern border { paint = glint; width = 1px; edges = top; } }`,
    )
    .join(' ')} } }`;
  const wpnComp = (name: string, body: string) =>
    `component ${name} { requires surface skin: WpnSurf; requires socket grip: biped.HandGrip; bind socket grip to bone root { frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } } geometry { bone root { ${body} } } }`;

  for (const [label, comp, imp, motions, wpn] of [
    [
      'biped bow',
      wpnComp(
        'TestBow',
        `cube riser { at = (-1u, -4u, -1u); size = (2u, 8u, 2u); surface = skin.body; } cube arrow { at = (-0.5u, -0.5u, -12u); size = (1u, 1u, 12u); surface = skin.tip; }`,
      ),
      'import "std/model/motion/humanoid/bow" as archery;',
      'archery.biped_bow_draw, archery.biped_bow_aim_hold, archery.biped_bow_release',
      'use w : TestBow { skin = wpn_s; } connect body.off_hand -> w.grip;',
    ],
    [
      'biped crossbow',
      wpnComp(
        'TestCrossbow',
        `cube stock { at = (-0.5u, -0.5u, -10u); size = (1u, 1u, 11u); surface = skin.body; } cube prod { at = (-6u, 0u, -9u); size = (12u, 1u, 1u); surface = skin.tip; }`,
      ),
      'import "std/model/motion/humanoid/crossbow" as archery;',
      'archery.biped_crossbow_aim, archery.biped_crossbow_fire, archery.biped_crossbow_reload',
      'use w : TestCrossbow { skin = wpn_s; } connect body.main_hand -> w.grip;',
    ],
  ] as const) {
    const g = gripGate(
      `ashfox 1\nmodel main { import "std/model/rig/biped" as biped; import "std/model/anatomy/human_body" as body_kit; ${imp} ${humanSurfs} ${wpnSurf} ${comp} settings { density = 16; forward = north; profile = creature; } skeleton = biped.BipedSkeleton; motions = [${motions}]; use body : body_kit.HumanBody { skeleton = biped.BipedRig; skin = body_surf; face_surf = face_s; } ${wpn} }`,
    );
    assert.equal(g.passed, true, `${label} failed: ${g.message}`);
  }

  const staffComp = wpnComp(
    'TestStaff',
    `cube shaft { at = (-0.5u, -0.5u, -14u); size = (1u, 1u, 24u); surface = skin.body; } cube orb { at = (-1.5u, -1.5u, -19u); size = (3u, 3u, 3u); surface = skin.tip; }`,
  );
  for (const [xDeg, expected] of [
    [65, true],
    [-125, false],
  ] as const) {
    const src = `ashfox 1
model main {
  import "std/model/rig/biped" as biped;
  import "std/model/anatomy/human_body" as body_kit;
  ${humanSurfs} ${wpnSurf} ${staffComp}
  settings { density = 16; forward = north; profile = creature; }
  skeleton = biped.BipedSkeleton;
  motion staff_cast : biped.BipedRig {
    purpose = aim; duration = 0.6s; fps = 24; loop = once; rest_relative = true;
    track right_arm.rotation { key 0s = (${xDeg}deg, 0deg, 0deg) smooth; key 0.6s = (${xDeg}deg, 0deg, 0deg) smooth; }
  }
  motions = [staff_cast];
  use body : body_kit.HumanBody { skeleton = biped.BipedRig; skin = body_surf; face_surf = face_s; }
  use staff : TestStaff { skin = wpn_s; }
  connect body.main_hand -> staff.grip;
}`;
    assert.equal(gripGate(src).passed, expected, `staff_cast ${xDeg}deg`);
  }
};

testGripClearanceAndPosing();
testCanonicalNegZAxis();
console.log('handheld grip, clearance and canonical -Z axis audit checks passed');
