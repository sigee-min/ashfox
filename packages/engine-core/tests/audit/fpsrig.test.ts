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

const workspaceConfig = (entryName = 'main', fileName = 'main.ashfox'): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'audit-fpsrig',
    packages: [
      {
        name: 'audit-fpsrig',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entryName, path: fileName }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const compileAndAudit = (source: string, entryName = 'main', fileName = 'main.ashfox') => {
  const res = compileDirectoryWorkspace(
    workspaceConfig(entryName, fileName),
    [{ path: `assets/models/${fileName}`, source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const product = res.products[0];
  assert.equal(product?.kind, 'model');
  return evaluateAssetQuality({
    model: product.model,
    telemetry: product.telemetry,
  });
};

const armsSurface = `
  surface arms_skin: fps.FpsArmsSurface {
    material = double;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = void; background_alpha = 255;
      palette { void = #20242c; olive = (#323d30, #4d5e4a, #738c6e); glove = (#1e2229, #313742, #4f5869); trim = (#63523b, #967e5c, #c4a880); }
      chart upper_sleeve box { fill = olive; pattern ao { strength = 0.3; radius = 0.6u; } }
      chart sleeve box { fill = olive; pattern ao { strength = 0.3; radius = 0.6u; } }
      chart forearm box { fill = olive; pattern gradient { to = glove; axis = z; space = local; soft = 0.25; } }
      chart cuff box { fill = trim; pattern border { paint = glove; width = 1px; edges = all; } }
      chart glove box { fill = glove; pattern border { paint = trim; width = 1px; edges = top; } }
      chart palm box { fill = glove; pattern border { paint = olive; width = 1px; edges = all; } }
      chart thumb box { fill = glove; pattern border { paint = trim; width = 1px; edges = top; } }
      chart fingers box { fill = glove; pattern border { paint = trim; width = 1px; edges = bottom; } }
    }
  }`;

const rifleSurface = `
  surface wpn_skin: fk.RifleSurface {
    material = double;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = void; background_alpha = 255;
      palette { void = #20242c; gun = (#667180, #96a4b8, #cad7eb); dark = (#5c6673, #8492a6, #b3c2d6); tan = (#63523b, #967e5c, #c4a880); brass = (#8c6422, #d4a13f, #fad575); }
      chart receiver box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
      chart lower box { fill = dark; pattern border { paint = gun; width = 1px; edges = all; } }
      chart magwell box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
      chart handguard box { fill = tan; pattern border { paint = dark; width = 1px; edges = all; } }
      chart barrel box { fill = dark; pattern gradient { to = gun; axis = z; space = local; soft = 0.25; } }
      chart muzzle box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
      chart stock box { fill = tan; pattern border { paint = dark; width = 1px; edges = bottom; } }
      chart grip box { fill = dark; pattern border { paint = tan; width = 1px; edges = top; } }
      chart rail box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
      chart mag box { fill = dark; pattern border { paint = brass; width = 1px; edges = top; } }
      chart bolt box { fill = brass; pattern border { paint = dark; width = 1px; edges = all; } }
    }
  }`;

// 1. Showcase coop_medic and tactical_arms pass all 14 hard gates including fpsRig gates
for (const name of ['coop_medic', 'tactical_arms']) {
  const src = fs.readFileSync(path.join(repoRoot, `showcase/assets/models/${name}.ashfox`), 'utf8');
  const rep = compileAndAudit(src, name, `${name}.ashfox`);
  const failed = rep.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, `${name} failed gates: ${JSON.stringify(failed)}`);
  assert.equal(rep.passed, true, `${name} score=${rep.score} failed`);
}

// 1b. tactical_arms upper_sleeve, sleeve, and forearm use distinct charts (patch_badge never cloned down arm)
const tacticalRes = compileDirectoryWorkspace(
  workspaceConfig('tactical_arms', 'tactical_arms.ashfox'),
  [
    {
      path: 'assets/models/tactical_arms.ashfox',
      source: fs.readFileSync(
        path.join(repoRoot, 'showcase/assets/models/tactical_arms.ashfox'),
        'utf8',
      ),
    },
  ],
  virtualLibs,
);
assert.equal(tacticalRes.ok, true);
if (tacticalRes.ok && tacticalRes.products[0]?.kind === 'model') {
  const nodes = tacticalRes.products[0].model.scene.nodes;
  const chartOf = (suffix: string) => {
    const n = Object.values(nodes).find((v) => v.kind === 'cube' && v.id.endsWith(suffix));
    assert.ok(n && n.kind === 'cube', `missing cube ${suffix}`);
    return n.faces.west.uv;
  };
  assert.notDeepEqual(chartOf('sleeve_l'), chartOf('forearm_l'));
  assert.notDeepEqual(chartOf('forearm_l'), chartOf('midarm_l'));
  assert.notDeepEqual(chartOf('sleeve_l'), chartOf('sleeve_r'));
}

// 2. Third-person biped with uncoupled left_arm hanging down fails two_handed_firearm_grip
const withBakedHandguard = (src: string): string =>
  src
    .replace(/hair_bang/g, 'handguard')
    .replace(/cube bang_c\{[^\n]+\n/, '')
    .replace(/cube bang_l\{[^\n]+\n/, '')
    .replace(
      'bone weapon{}',
      'bone weapon{cube handguard{origin=(4u,11u,-12u);size=(2u,2u,7u);surface=skin.handguard;}}',
    );

const uncoupledBiped = withBakedHandguard(
  fs
    .readFileSync(path.join(repoRoot, 'showcase/assets/models/coop_medic.ashfox'), 'utf8')
    .replace('import "std/model/motion/humanoid/rifle" as rifle_anim;\n', '')
    .replace('import "std/model/motion/humanoid/gesture" as gest;\n', '')
    .replace('import "std/model/motion/humanoid/locomotion" as loco;\n', ''),
).replace(
  '  motions = [loco.biped_idle, loco.biped_walk, rifle_anim.biped_rifle_idle, rifle_anim.biped_rifle_walk, rifle_anim.biped_rifle_aim, gest.incap_crawl, gest.revive_help, field_triage];',
  `motion bad_rifle_hold for biped.BipedRig {
      duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
      track right_arm.rotation { key 0s = (48deg, 0deg, -20deg) linear; key 1.0s = (48deg, 0deg, -20deg) linear; }
      track weapon.rotation { key 0s = (-46deg, 24deg, 12deg) linear; key 1.0s = (-46deg, 24deg, 12deg) linear; }
      track left_arm.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 1.0s = (0deg, 0deg, 0deg) linear; }
    }
    motions = [bad_rifle_hold, field_triage];`,
);
const badBipedRep = compileAndAudit(uncoupledBiped, 'coop_medic', 'coop_medic.ashfox');
assert.equal(badBipedRep.hardGates.find((g) => g.id === 'two_handed_firearm_grip')?.passed, false);

// 3. FpsArmsRig missing mag or bolt geometry with reload_mag & fire_recoil fails fps_rig_choreography
const missingMagFps = `ashfox 1
model main {
  import "std/model/rig/fps_arms" as fps;
  import "std/model/weapon/firearm_kit" as fk;
  import "std/model/motion/firearm" as fm;
  ${armsSurface}
  surface wpn_skin: fk.ShotgunSurface {
    material = double;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = void; background_alpha = 255;
      palette { void = #20242c; gun = (#667180, #96a4b8, #cad7eb); dark = (#5c6673, #8492a6, #b3c2d6); wood = (#63422a, #94643f, #c48c60); }
      chart receiver box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
      chart barrel box { fill = dark; pattern gradient { to = gun; axis = z; space = local; soft = 0.25; } }
      chart tube box { fill = dark; pattern border { paint = gun; width = 1px; edges = all; } }
      chart pump box { fill = wood; pattern border { paint = dark; width = 1px; edges = all; } }
      chart stock box { fill = wood; pattern border { paint = dark; width = 1px; edges = bottom; } }
      chart grip box { fill = wood; pattern border { paint = dark; width = 1px; edges = top; } }
      chart rail box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fps.FpsArmsSkeleton;
  motions = [fm.reload_mag];
  use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_skin; }
  use fk.PumpShotgun as wpn { skin = wpn_skin; }
  use fk.ShotgunPump as pump { skin = wpn_skin; }
  connect arms.weapon_socket -> wpn.mount;
  connect arms.bolt_socket -> pump.mount;
}`;
assert.equal(
  compileAndAudit(missingMagFps).hardGates.find((g) => g.id === 'fps_rig_choreography')?.passed,
  false,
);

const missingBoltFps = `ashfox 1
model main {
  import "std/model/rig/fps_arms" as fps;
  import "std/model/motion/firearm" as fm;
  ${armsSurface}
  surface contract GunOnlySkin {
    chart receiver box { coverage = opaque; }
    chart grip box { coverage = opaque; }
    material = double;
  }
  surface gun_skin: GunOnlySkin {
    material = double;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = void; background_alpha = 255;
      palette { void = #20242c; gun = (#667180, #96a4b8, #cad7eb); dark = (#5c6673, #8492a6, #b3c2d6); }
      chart receiver box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
      chart grip box { fill = dark; pattern border { paint = gun; width = 1px; edges = top; } }
    }
  }
  component GunOnly {
    requires socket mount: fps.WeaponMount;
    requires surface skin: GunOnlySkin;
    bind socket mount to bone root { frame { origin = (0u, 0u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }
    geometry {
      bone root {
        cube receiver { origin = (-1u, 1u, -8u); size = (2u, 2u, 10u); surface = skin.receiver; }
        cube grip { origin = (-1u, -2.5u, -1u); size = (2u, 4u, 2u); surface = skin.grip; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fps.FpsArmsSkeleton;
  motions = [fm.fire_recoil];
  use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_skin; }
  use GunOnly as wpn { skin = gun_skin; }
  connect arms.weapon_socket -> wpn.mount;
}`;
assert.equal(
  compileAndAudit(missingBoltFps).hardGates.find((g) => g.id === 'fps_rig_choreography')?.passed,
  false,
);

// 4. FpsArmsRig with uncoupled fire_recoil (floating hand_l) fails fps_rig_choreography
const floatingHandFps = `ashfox 1
model main {
  import "std/model/rig/fps_arms" as fps;
  import "std/model/weapon/firearm_kit" as fk;
  ${armsSurface}
  ${rifleSurface}
  motion fire_recoil for fps.FpsArmsRig {
    duration = 0.35s; fps = 60; loop = once; rest_relative = true;
    track arm_r.position { key 0s = (0u, 0u, 0u) linear; key 0.1s = (4u, 4u, 4u) linear; key 0.35s = (0u, 0u, 0u) linear; }
    track bolt.position { key 0s = (0u, 0u, 0u) linear; key 0.05s = (0u, 0u, 2.5u) linear; key 0.15s = (0u, 0u, 0u) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fps.FpsArmsSkeleton;
  motions = [fire_recoil];
  use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_skin; }
  use fk.AssaultRifle as rifle { skin = wpn_skin; }
  use fk.RifleMag as mag { skin = wpn_skin; }
  use fk.RifleBolt as bolt { skin = wpn_skin; }
  connect arms.weapon_socket -> rifle.mount;
  connect arms.mag_socket -> mag.mount;
  connect arms.bolt_socket -> bolt.mount;
}`;
assert.equal(
  compileAndAudit(floatingHandFps).hardGates.find((g) => g.id === 'fps_rig_choreography')?.passed,
  false,
);

// 5. FpsArmsRig reload_mag with static hand_l (never tracks mag or bolt) fails fps_rig_choreography
const badReloadFps = `ashfox 1
model main {
  import "std/model/rig/fps_arms" as fps;
  import "std/model/weapon/firearm_kit" as fk;
  ${armsSurface}
  ${rifleSurface}
  motion reload_mag for fps.FpsArmsRig {
    duration = 1.2s; fps = 30; loop = once; rest_relative = true;
    track mag.position { key 0s = (0u, 0u, 0u) linear; key 0.5s = (0u, -7u, 0u) linear; key 1.0s = (0u, 0u, 0u) linear; }
    track bolt.position { key 0s = (0u, 0u, 0u) linear; key 0.8s = (0u, 0u, 2.5u) linear; key 1.0s = (0u, 0u, 0u) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fps.FpsArmsSkeleton;
  motions = [reload_mag];
  use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_skin; }
  use fk.AssaultRifle as rifle { skin = wpn_skin; }
  use fk.RifleMag as mag { skin = wpn_skin; }
  use fk.RifleBolt as bolt { skin = wpn_skin; }
  connect arms.weapon_socket -> rifle.mount;
  connect arms.mag_socket -> mag.mount;
  connect arms.bolt_socket -> bolt.mount;
}`;
assert.equal(
  compileAndAudit(badReloadFps).hardGates.find((g) => g.id === 'fps_rig_choreography')?.passed,
  false,
);

// 6. Hot-swap SubmachineGun, Sidearm, and PumpShotgun onto the exact same FpsArmsBody
const swapCases: readonly [string, string][] = [
  [
    'SubmachineGun',
    `surface wpn_skin: fk.SmgSurface {
      material = double;
      texture atlas {
        density = 2; atlas = (128px, 128px); background = void; background_alpha = 255;
        palette { void = #20242c; gun = (#667180, #96a4b8, #cad7eb); dark = (#5c6673, #8492a6, #b3c2d6); brass = (#8c6422, #d4a13f, #fad575); }
        chart receiver box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
        chart lower box { fill = dark; pattern border { paint = gun; width = 1px; edges = all; } }
        chart magwell box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
        chart shroud box { fill = dark; pattern border { paint = gun; width = 1px; edges = all; } }
        chart barrel box { fill = gun; pattern gradient { to = dark; axis = z; space = local; soft = 0.25; } }
        chart stock box { fill = dark; pattern border { paint = gun; width = 1px; edges = all; } }
        chart grip box { fill = dark; pattern border { paint = brass; width = 1px; edges = top; } }
        chart foregrip box { fill = brass; pattern border { paint = dark; width = 1px; edges = all; } }
        chart rail box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
        chart mag box { fill = dark; pattern border { paint = brass; width = 1px; edges = top; } }
        chart bolt box { fill = brass; pattern border { paint = dark; width = 1px; edges = all; } }
      }
    }
    motions = [fm.idle_ready, fm.ads_aim, fm.fire_recoil, fm.reload_mag, fm.weapon_swap];
    use fk.SubmachineGun as wpn { skin = wpn_skin; }
    use fk.SmgMag as mag { skin = wpn_skin; }
    use fk.SmgBolt as bolt { skin = wpn_skin; }
    connect arms.weapon_socket -> wpn.mount;
    connect arms.mag_socket -> mag.mount;
    connect arms.bolt_socket -> bolt.mount;`,
  ],
  [
    'Sidearm',
    `surface wpn_skin: fk.SidearmSurface {
      material = double;
      texture atlas {
        density = 2; atlas = (128px, 128px); background = void; background_alpha = 255;
        palette { void = #20242c; gun = (#667180, #96a4b8, #cad7eb); dark = (#5c6673, #8492a6, #b3c2d6); brass = (#8c6422, #d4a13f, #fad575); }
        chart frame box { fill = dark; pattern border { paint = gun; width = 1px; edges = all; } }
        chart slide box { fill = gun; pattern border { paint = dark; width = 1px; edges = all; } }
        chart barrel box { fill = brass; pattern border { paint = dark; width = 1px; edges = all; } }
        chart grip box { fill = dark; pattern border { paint = gun; width = 1px; edges = top; } }
        chart sight box { fill = brass; pattern border { paint = dark; width = 1px; edges = all; } }
        chart mag box { fill = dark; pattern border { paint = brass; width = 1px; edges = top; } }
      }
    }
    motions = [fm.idle_ready, fm.ads_aim, fm.fire_recoil, fm.reload_sidearm, fm.weapon_draw];
    use fk.Sidearm as wpn { skin = wpn_skin; }
    use fk.SidearmMag as mag { skin = wpn_skin; }
    use fk.SidearmSlide as slide { skin = wpn_skin; }
    connect arms.weapon_socket -> wpn.mount;
    connect arms.mag_socket -> mag.mount;
    connect arms.bolt_socket -> slide.mount;`,
  ],
  [
    'PumpShotgun',
    `surface wpn_skin: fk.ShotgunSurface {
      material = double;
      texture atlas {
        density = 2; atlas = (128px, 128px); background = void; background_alpha = 255;
        palette { void = #20242c; gun = (#667180, #96a4b8, #cad7eb); dark = (#5c6673, #8492a6, #b3c2d6); wood = (#63422a, #94643f, #c48c60); }
        chart receiver box { fill = gun; roughness = 0.28; metallic = 0.88; grain = brushed; pattern border { paint = dark; width = 1px; edges = all; } pattern ao { strength = 0.35; radius = 0.6u; } }
        chart barrel box { fill = dark; roughness = 0.26; metallic = 0.88; grain = brushed; pattern gradient { to = gun; axis = z; space = local; soft = 0.25; } }
        chart tube box { fill = dark; roughness = 0.32; metallic = 0.84; grain = brushed; pattern border { paint = gun; width = 1px; edges = all; } }
        chart pump box { fill = wood; roughness = 0.68; grain = wood; pattern border { paint = dark; width = 1px; edges = all; } pattern ao { strength = 0.35; radius = 0.6u; } }
        chart stock box { fill = wood; roughness = 0.72; grain = wood; pattern border { paint = dark; width = 1px; edges = bottom; } pattern ao { strength = 0.35; radius = 0.6u; } }
        chart grip box { fill = wood; roughness = 0.74; grain = wood; pattern border { paint = dark; width = 1px; edges = top; } }
        chart rail box { fill = gun; roughness = 0.28; metallic = 0.88; grain = brushed; pattern border { paint = dark; width = 1px; edges = all; } }
        tone painterly;
      }
    }
    motions = [fm.idle_ready, fm.ads_aim, fm.fire_recoil, fm.reload_shotgun_shell, coop.shotgun_pump];
    use fk.PumpShotgun as wpn { skin = wpn_skin; }
    use fk.ShotgunPump as pump { skin = wpn_skin; }
    connect arms.weapon_socket -> wpn.mount;
    connect arms.bolt_socket -> pump.mount;`,
  ],
];

for (const [label, body] of swapCases) {
  const coopImport =
    label === 'PumpShotgun' ? '  import "std/model/motion/survivor_coop" as coop;\n' : '';
  const rep = compileAndAudit(
    `ashfox 1
model swap_test {
  import "std/model/rig/fps_arms" as fps;
  import "std/model/weapon/firearm_kit" as fk;
  import "std/model/motion/firearm" as fm;
${coopImport}  ${armsSurface}
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fps.FpsArmsSkeleton;
  use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_skin; }
  ${body}
}`,
    'swap_test',
  );
  const failed = rep.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, `${label} swap failed gates: ${JSON.stringify(failed)}`);
  assert.equal(rep.passed, true, `${label} swap audit failed score=${rep.score}`);
}

// 7. Static third-person biped without stance clips still checks rest-pose left_arm reach
const staticBiped = withBakedHandguard(
  fs
    .readFileSync(path.join(repoRoot, 'showcase/assets/models/coop_medic.ashfox'), 'utf8')
    .replace('import "std/model/motion/humanoid/rifle" as rifle_anim;\n', '')
    .replace('import "std/model/motion/humanoid/gesture" as gest;\n', '')
    .replace('import "std/model/motion/humanoid/locomotion" as loco;\n', ''),
)
  .replace(
    /  motion field_triage[\s\S]*?sound "medkit_(?:zip|use)" at (?:torso|chest);\n  \}\n/,
    '',
  )
  .replace(
    '  motions = [loco.biped_idle, loco.biped_walk, rifle_anim.biped_rifle_idle, rifle_anim.biped_rifle_walk, rifle_anim.biped_rifle_aim, gest.incap_crawl, gest.revive_help, field_triage];\n',
    '',
  );
const staticBipedRep = compileAndAudit(staticBiped, 'coop_medic', 'coop_medic.ashfox');
assert.equal(
  staticBipedRep.hardGates.find((g) => g.id === 'two_handed_firearm_grip')?.passed,
  false,
);

// 8. Moving camera_root without receiver-relative mag/bolt travel must fail fps_rig_choreography
const spoofedReloadFps = `ashfox 1
model main {
  import "std/model/rig/fps_arms" as fps;
  import "std/model/weapon/firearm_kit" as fk;
  ${armsSurface}
  ${rifleSurface}
  motion reload_mag for fps.FpsArmsRig {
    duration = 1.0s; fps = 30; loop = once; rest_relative = true;
    track camera_root.position { key 0s = (0u, 10u, 0u) linear; key 1.0s = (0u, 10u, 0u) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fps.FpsArmsSkeleton;
  motions = [reload_mag];
  use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_skin; }
  use fk.AssaultRifle as rifle { skin = wpn_skin; }
  use fk.RifleMag as mag { skin = wpn_skin; }
  use fk.RifleBolt as bolt { skin = wpn_skin; }
  connect arms.weapon_socket -> rifle.mount;
  connect arms.mag_socket -> mag.mount;
  connect arms.bolt_socket -> bolt.mount;
}`;
assert.equal(
  compileAndAudit(spoofedReloadFps).hardGates.find((g) => g.id === 'fps_rig_choreography')?.passed,
  false,
);

// 9. When multiple reload clips exist, invalid second reload clip must still fail fps_rig_choreography
const multiReloadFps = `ashfox 1
model main {
  import "std/model/rig/fps_arms" as fps;
  import "std/model/weapon/firearm_kit" as fk;
  import "std/model/motion/firearm" as fm;
  ${armsSurface}
  ${rifleSurface}
  motion reload_sidearm for fps.FpsArmsRig {
    duration = 1.0s; fps = 30; loop = once; rest_relative = true;
    track camera_root.position { key 0s = (0u, 0u, 0u) linear; key 1.0s = (0u, 0u, 0u) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fps.FpsArmsSkeleton;
  motions = [fm.reload_mag, reload_sidearm];
  use fps.FpsArmsBody as arms { skeleton = fps.FpsArmsRig; skin = arms_skin; }
  use fk.AssaultRifle as rifle { skin = wpn_skin; }
  use fk.RifleMag as mag { skin = wpn_skin; }
  use fk.RifleBolt as bolt { skin = wpn_skin; }
  connect arms.weapon_socket -> rifle.mount;
  connect arms.mag_socket -> mag.mount;
  connect arms.bolt_socket -> bolt.mount;
}`;
assert.equal(
  compileAndAudit(multiReloadFps).hardGates.find((g) => g.id === 'fps_rig_choreography')?.passed,
  false,
);

console.log('fpsRig two-handed grip, choreography, and 4-weapon hot-swap audit tests passed');
