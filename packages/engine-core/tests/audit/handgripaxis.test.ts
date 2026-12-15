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
  dir = path.join(repoRoot, 'packages/library/std'),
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

const workspaceConfig = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'audit-handgrip-axis',
    packages: [
      {
        name: 'audit-handgrip-axis',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'main', path: 'main.ashfox' }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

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

// Canonical -Z HandGrip weapon axis gate catches +Z-reversed standalone staves and backward aim poses
const standaloneStaff = (dirSign: 1 | -1) => `ashfox 1
model main {
  import "std/model/weapon/staff" as stf;
  import "std/model/rig/biped" as biped;
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } socket grip: biped.HandGrip { joint = root; capacity = one; } anchor tip { joint = root; offset = (0u, 0u, ${dirSign * 16}u); } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  surface skin: stf.MageStaffSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${'shaft wrap ferrule cradle orb ring'
    .split(' ')
    .map((c) => `chart ${c} { layout = box; fill = tone; }`)
    .join(' ')} } }
  component Body {
    requires rig s: R;
    requires surface u: stf.MageStaffSurface;
    bind bone root to s.root;
    geometry { bone root {
      cube handle { origin = (-1u, -1u, -2u); size = (2u, 2u, 4u); surface = u.wrap; }
      cube ferrule { origin = (-1u, -1u, ${dirSign === -1 ? 2 : -4}u); size = (2u, 2u, 2u); surface = u.ferrule; }
      cube shaft { origin = (-1u, -1u, ${dirSign === -1 ? -10 : 2}u); size = (2u, 2u, 8u); surface = u.shaft; }
      cube ring { origin = (-1u, -1u, ${dirSign === -1 ? -12 : 10}u); size = (2u, 2u, 2u); surface = u.ring; }
      cube cradle { origin = (-1u, -1u, ${dirSign === -1 ? -14 : 12}u); size = (2u, 2u, 2u); surface = u.cradle; }
      cube head { origin = (-2u, -2u, ${dirSign === -1 ? -18 : 14}u); size = (4u, 4u, 4u); surface = u.orb; }
    } }
  }
  use main : Body { s = R; u = skin; }
}`;
assert.equal(gateResult(standaloneStaff(-1)).passed, true, '-Z standalone staff should pass');
assert.equal(gateResult(standaloneStaff(1)).passed, false, '+Z standalone staff must fail');

const viaHook = (sign: number) =>
  standaloneStaff(-1)
    .replace('import "std/model/rig/biped" as biped;', 'import "std/core/hook/combat" as hooks;')
    .replace('socket grip: biped.HandGrip { joint = root; capacity = one; }', '')
    .replace(
      'skeleton = S;',
      'skeleton = S; anchor opal : hooks.WeaponGripAnchor { bone = root; at = (0u,0u,0u); normal = (0,0,' +
        sign +
        '); }',
    );
assert.equal(gateResult(viaHook(1)).passed, true);
assert.equal(gateResult(viaHook(-1)).passed, false);
assert.throws(() => gateResult(viaHook(0)), /nonzero axis/);

const rotatedGripStaff = (mode: 'modelNegZ' | 'gripNegZ') => `ashfox 1
model main {
  import "std/model/weapon/staff" as stf;
  import "std/model/rig/biped" as biped;
  settings { density = 16; forward = north; profile = prop; }
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    socket grip: biped.HandGrip { joint = root; capacity = one; frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 0, -1); z = (0, 1, 0); } }
    anchor tip { joint = root; offset = ${mode === 'gripNegZ' ? '(0u, -16u, 0u)' : '(0u, 0u, -16u)'}; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 4u, 0u); frame { x = (0, 0, 1); y = (0, 1, 0); z = (-1, 0, 0); } } }
  skeleton = S;
  surface skin: stf.MageStaffSurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${'shaft wrap ferrule cradle orb ring'
    .split(' ')
    .map((c) => `chart ${c} { layout = box; fill = tone; }`)
    .join(' ')} } }
  component Body {
    requires rig s: R;
    requires surface u: stf.MageStaffSurface;
    bind bone root to s.root;
    geometry { bone root {
      cube handle { origin = (-1u, -1u, -1u); size = (2u, 2u, 2u); surface = u.wrap; }
      cube ferrule { origin = ${mode === 'gripNegZ' ? '(-1u, 1u, -1u)' : '(-1u, -1u, 1u)'}; size = (2u, 2u, 2u); surface = u.ferrule; }
      cube shaft { origin = ${mode === 'gripNegZ' ? '(-1u, -10u, -1u); size = (2u, 9u, 2u)' : '(-1u, -1u, -10u); size = (2u, 2u, 9u)'}; surface = u.shaft; }
      cube ring { origin = ${mode === 'gripNegZ' ? '(-1u, -12u, -1u)' : '(-1u, -1u, -12u)'}; size = (2u, 2u, 2u); surface = u.ring; }
      cube cradle { origin = ${mode === 'gripNegZ' ? '(-1u, -14u, -1u)' : '(-1u, -1u, -14u)'}; size = (2u, 2u, 2u); surface = u.cradle; }
      cube head { origin = ${mode === 'gripNegZ' ? '(-2u, -18u, -2u)' : '(-2u, -2u, -18u)'}; size = (4u, 4u, 4u); surface = u.orb; }
    } }
  }
  use main : Body { s = R; u = skin; }
}`;
assert.equal(
  gateResult(rotatedGripStaff('modelNegZ')).passed,
  false,
  'model-space -Z shaft extending along rotated HandGrip +Y must fail',
);
assert.equal(
  gateResult(rotatedGripStaff('gripNegZ')).passed,
  true,
  'rotated weapon extending along HandGrip -Z under posed owning joint passes',
);

const boxes = (names: string, fill: string) =>
  names
    .split(' ')
    .map((c) => `chart ${c} { layout = box; fill = ${fill}; }`)
    .join(' ');
const wpnSurf = `resource WpnSurf : surface_contract { chart body { layout = box; coverage = opaque; } chart tip { layout = box; coverage = opaque; } material = double; } surface wpn_s: WpnSurf { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; wood = (#4a3020, #7a5238, #a87656); } chart body { layout = box; fill = wood; } chart tip { layout = box; fill = wood; } } }`;
const bowComp = `component TestBow { requires surface skin: WpnSurf; requires socket grip: biped.HandGrip; bind socket grip to bone root { frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } } geometry { bone root { cube riser { origin = (-1u, -4u, -1u); size = (2u, 8u, 2u); surface = skin.body; } cube arrow { origin = (-0.5u, -0.5u, -12u); size = (1u, 1u, 12u); surface = skin.tip; } } } }`;
const xbowComp = `component TestCrossbow { requires surface skin: WpnSurf; requires socket grip: biped.HandGrip; bind socket grip to bone root { frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } } geometry { bone root { cube stock { origin = (-0.5u, -0.5u, -10u); size = (1u, 1u, 11u); surface = skin.body; } cube prod { origin = (-6u, 0u, -9u); size = (12u, 1u, 1u); surface = skin.tip; } } } }`;
const staffComp = `component TestStaff { requires surface skin: WpnSurf; requires socket grip: biped.HandGrip; bind socket grip to bone root { frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } } geometry { bone root { cube shaft { origin = (-0.5u, -0.5u, -14u); size = (1u, 1u, 24u); surface = skin.body; } cube orb { origin = (-1.5u, -1.5u, -19u); size = (3u, 3u, 3u); surface = skin.tip; } } } }`;
const humanSurfs = `surface body_surf: body_kit.HumanBodySurface { material = double; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #101218; tone = (#3c4252, #6f7991, #abb6cf); } ${boxes('pelvis belt waist chest chest_detail shoulder neck head jaw brow ear upper_arm forearm hand thumb thigh shin boot_cuff boot sole', 'tone')} } }
  surface face_s: body_kit.HumanFaceSurface { material = cutout; texture atlas { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 0; palette { bg = #000000; glint = ramp(#e1dec4, warm); ink = (#101218, #20242c, #303642); } ${'neutral blink happy angry hurt'
    .split(' ')
    .map(
      (c) =>
        `chart ${c} { layout = flat; mask { rect full { x = 0px; y = 0px; width = 6px; height = 4px; } } fill = ink; pattern border { paint = glint; width = 1px; edges = top; } }`,
    )
    .join(' ')} } }`;

for (const [label, extraSurf, imp, motions, wpn] of [
  [
    'biped bow',
    `${wpnSurf} ${bowComp}`,
    'import "std/model/motion/humanoid/bow" as archery;',
    'archery.biped_bow_draw, archery.biped_bow_aim_hold, archery.biped_bow_release',
    'use w : TestBow { skin = wpn_s; } connect body.off_hand -> w.grip;',
  ],
  [
    'biped crossbow',
    `${wpnSurf} ${xbowComp}`,
    'import "std/model/motion/humanoid/crossbow" as archery;',
    'archery.biped_crossbow_aim, archery.biped_crossbow_fire, archery.biped_crossbow_reload',
    'use w : TestCrossbow { skin = wpn_s; } connect body.main_hand -> w.grip;',
  ],
] as const) {
  const g = gateResult(
    `ashfox 1\nmodel main { import "std/model/rig/biped" as biped; import "std/model/anatomy/human_body" as body_kit; ${imp} ${humanSurfs} ${extraSurf} settings { density = 16; forward = north; profile = creature; } skeleton = biped.BipedSkeleton; motions = [${motions}]; use body : body_kit.HumanBody { skeleton = biped.BipedRig; skin = body_surf; face_surf = face_s; } ${wpn} }`,
  );
  assert.equal(g.passed, true, `${label} failed: ${g.message}`);
}

const staffMotionCase = (xDeg: number): string => `ashfox 1
model main {
  import "std/model/rig/biped" as biped;
  import "std/model/anatomy/human_body" as body_kit;
  ${humanSurfs}
  ${wpnSurf}
  ${staffComp}
  settings { density = 16; forward = north; profile = creature; }
  skeleton = biped.BipedSkeleton;
  motion staff_cast : biped.BipedRig {
    purpose = aim;
    duration = 0.6s; fps = 24; loop = once; rest_relative = true;
    track right_arm.rotation { key 0s = (${xDeg}deg, 0deg, 0deg) smooth; key 0.6s = (${xDeg}deg, 0deg, 0deg) smooth; }
  }
  motions = [staff_cast];
  use body : body_kit.HumanBody { skeleton = biped.BipedRig; skin = body_surf; face_surf = face_s; }
  use staff : TestStaff { skin = wpn_s; }
  connect body.main_hand -> staff.grip;
}`;
assert.equal(gateResult(staffMotionCase(65)).passed, true, 'forward-pointing staff_cast passes');
assert.equal(
  gateResult(staffMotionCase(-125)).passed,
  false,
  'backward-pointing staff_cast (+Z dir > 0.20) must fail',
);

for (const [ok, extraImp, extraUse] of [
  [true, '', ''],
  [
    false,
    '',
    `${wpnSurf} ${bowComp} use w : TestBow { skin = wpn_s; } connect body.off_hand -> w.grip;`,
  ],
] as const) {
  const rep = compileAndAudit(
    `ashfox 1\nmodel main { import "std/model/rig/biped" as biped; import "std/model/anatomy/human_body" as body_kit; ${extraImp} ${humanSurfs} settings { density = 16; forward = north; profile = creature; } skeleton = biped.BipedSkeleton; use body : body_kit.HumanBody { skeleton = biped.BipedRig; skin = body_surf; face_surf = face_s; } ${extraUse} }`,
  );
  assert.equal(rep.hardGates.find((g) => g.id === 'no_baked_handheld_weapons')?.passed, ok);
}

console.log('handheld grip canonical -Z axis checks passed');
