import { eyePalette, wideEyeStamp, eyeFace } from '../support/eyes';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  evaluateAssetQuality,
  virtualLibrarySpecifierFromPath,
} from '../../src';

const repoRoot = path.resolve(__dirname, '../../../..');

const loadStdLibs = (): Map<string, string> => {
  const stdDir = path.join(repoRoot, 'packages/library/std');
  const out = new Map<string, string>();
  for (const rel of fs.readdirSync(stdDir, { recursive: true }) as string[]) {
    if (!rel.endsWith('.ashfox')) continue;
    const spec = virtualLibrarySpecifierFromPath(`library/std/${rel.replaceAll(path.sep, '/')}`);
    if (spec) out.set(spec, fs.readFileSync(path.join(stdDir, rel), 'utf8'));
  }
  return out;
};

const virtualLibs = loadStdLibs();

const compileModel = (source: string) => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'pbr-gates-test',
    packages: [
      {
        name: 'test',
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
  const compiled = compileDirectoryWorkspace(
    cfg,
    [{ path: 'assets/models/main.ashfox', source }],
    virtualLibs,
  );
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const prod = compiled.products[0];
  assert.equal(prod?.kind, 'model');
  return prod;
};

const sampleChartCenterMr = (
  model: ReturnType<typeof compileModel>['model'],
  nodeId: string,
): { readonly rough: number; readonly metal: number } => {
  const node = model.scene.nodes[nodeId];
  assert.ok(node && node.kind === 'cube', `Missing cube ${nodeId}`);
  const face = node.faces.north;
  assert.ok(face.textureId && face.uv);
  const tex = model.textures[face.textureId]!;
  assert.ok(tex.pbr?.metallicRoughness, 'Expected synthesized ORM raster');
  const orm = tex.pbr.metallicRoughness;
  const cx = Math.floor((face.uv[0] + face.uv[2]) * 0.5);
  const cy = Math.floor((face.uv[1] + face.uv[3]) * 0.5);
  const o = (cy * orm.width + cx) * 4;
  return { rough: orm.rgba[o + 1]! / 255, metal: orm.rgba[o + 2]! / 255 };
};

// 1. Style-based PBR synthesis separates bright metal, dark metal, leather, fur, and skin.
const roleSource = `ashfox 1
model main {
  import "std/core/material/finish" as finish;
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Kit : surface_contract {
    chart coat { layout = box; coverage = opaque; }
    chart leather_belt { layout = box; coverage = opaque; }
    chart steel_blade { layout = box; coverage = opaque; }
    chart iron_dark_trim { layout = box; coverage = opaque; }
    chart skin_face { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface s: Kit {
    material = opaque;
    texture atlas {
      density = 2;
      background = bg; background_alpha = 255;
      palette {
        bg = #1a1c20;
        fur_orange = (#b85525, #cf622d, #e3723b);
        fur_deep = (#8a3d19, #9e471e, #b35325);
        leather = (#4d321f, #5e3d27, #70492f);
        steel = (#9ba6b2, #b3bec9, #cbd5e0);
        dark_iron = (#262a30, #2e333b, #383e47);
        warm_skin = (#d4a185, #e3b398, #f0c5ad);
        trim = (#6b4831, #7d543a, #8f6245);
      }
      chart coat:finish.fur_finish { layout = box; fill = fur_orange; pattern gradient { to = fur_deep; axis = y; space = local; soft = 0.15; } pattern ao { strength = 0.25; radius = 0.6u; } }
      chart leather_belt:finish.leather_finish { layout = box; fill = leather; pattern border { paint = trim; width = 1px; edges = all; } }
      chart steel_blade:finish.metal_finish { layout = box; fill = steel; pattern gradient { to = dark_iron; axis = y; space = local; soft = 0.1; } }
      chart iron_dark_trim:finish.metal_finish { layout = box; fill = dark_iron; pattern gradient { to = steel; axis = y; space = local; soft = 0.15; } }
      chart skin_face:finish.skin_finish { layout = box; fill = warm_skin; pattern gradient { to = trim; axis = y; space = local; soft = 0.1; } }
      tone painterly;
    }
  }
  component KitComp {
    requires rig skeleton: R;
    requires surface skin: Kit;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube coat_b { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.coat; }
        cube belt_b { origin = (3u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.leather_belt; }
        cube blade_b { origin = (8u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.steel_blade; }
        cube iron_b { origin = (13u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.iron_dark_trim; }
        cube skin_b { origin = (18u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.skin_face; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use k : KitComp { skeleton = R; skin = s; }
}`;
const finishedModel = compileModel(roleSource);
const controlModel = compileModel(roleSource.replace('tone painterly;', ''));
const controlTex = Object.values(controlModel.model.textures)[0]!;

const roleTex = Object.values(finishedModel.model.textures)[0]!;
assert.notDeepEqual(roleTex.raster?.canvasDetails, controlTex.raster?.canvasDetails);
assert.deepEqual(roleTex.pbr?.metallicRoughness, controlTex.pbr?.metallicRoughness);
assert.deepEqual(roleTex.pbr?.normal, controlTex.pbr?.normal);
assert.ok(roleTex.pbr?.normal, 'Declared finishes must synthesize shared normal map');
const coatMr = sampleChartCenterMr(finishedModel.model, 'k/root/coat_b');
const leatherMr = sampleChartCenterMr(finishedModel.model, 'k/root/belt_b');
const bladeMr = sampleChartCenterMr(finishedModel.model, 'k/root/blade_b');
const darkIronMr = sampleChartCenterMr(finishedModel.model, 'k/root/iron_b');
const skinMr = sampleChartCenterMr(finishedModel.model, 'k/root/skin_b');
assert.ok(
  coatMr.rough > leatherMr.rough && leatherMr.rough > bladeMr.rough,
  'fur > leather > metal roughness separation',
);
assert.ok(
  bladeMr.metal >= 0.8 && coatMr.metal < 0.05 && skinMr.metal < 0.05,
  'metallic separation',
);
assert.ok(darkIronMr.metal < 0.6, 'dark iron auto-calibrates metallic below headroom crush');
const roleAudit = evaluateAssetQuality({
  model: finishedModel.model,
  telemetry: finishedModel.telemetry,
});
assert.equal(roleAudit.hardGates.find((g) => g.id === 'pre_grain_authored_floor')?.passed, true);

// 2. Detached / dislocated lateral shoulder cube on a quadruped fails articulated_joint_integrity.
const dislocatedQuad = compileModel(`ashfox 1
model main {
  import "std/model/rig/quadruped" as quad;
  motion quad_walk_chk : quad.QuadrupedRig {
    duration = 0.6s; fps = 24; loop = loop; rest_relative = true;
    track front_left_upper.rotation { key 0s = (0deg,0deg,0deg) linear; key 0.3s = (25deg,0deg,0deg) linear; key 0.6s = (0deg,0deg,0deg) linear; }
  }
  resource S : surface_contract {
    chart skull { layout = box; coverage = opaque; } chart torso { layout = box; coverage = opaque; }
    chart limb { layout = box; coverage = opaque; }
    chart shoulder { layout = box; coverage = opaque; }
    chart lower { layout = box; coverage = opaque; }
    chart paw { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface surf: S {
    material = opaque;
    texture t {
      density = 2; background = bg; background_alpha = 255;
      palette { ${eyePalette} bg = #22252b; coat = (#596373, #6d788c, #828fa6); trim = (#cfd5de, #dde2ea, #edf0f5); }
      ${wideEyeStamp} chart skull { layout = box; fill = coat; ${eyeFace(0, 2)} } chart torso { layout = box; fill = coat; pattern ao { strength = 0.3; radius = 0.8u; } }
      chart limb { layout = box; fill = coat; pattern gradient { to = trim; axis = y; space = local; soft = 0.15; } }
      chart shoulder { layout = box; fill = trim; pattern ao { strength = 0.3; radius = 0.6u; } }
      chart lower { layout = box; fill = trim; pattern ao { strength = 0.3; radius = 0.6u; } }
      chart paw { layout = box; fill = trim; pattern border { paint = coat; width = 1px; edges = top; } }
      tone painterly;
    }
  }
  component Body {
    requires rig skeleton: quad.QuadrupedRig; requires surface skin: S;
    bind bone root to skeleton.root; bind bone pelvis to skeleton.pelvis; bind bone spine to skeleton.spine;
    bind bone chest to skeleton.chest; bind bone neck to skeleton.neck; bind bone head to skeleton.head;
    bind bone jaw to skeleton.jaw; bind bone ear_l to skeleton.ear_l; bind bone ear_r to skeleton.ear_r;
    bind bone tail_base to skeleton.tail_base; bind bone tail_mid to skeleton.tail_mid; bind bone tail_tip to skeleton.tail_tip;
    bind bone front_left_upper to skeleton.front_left_upper; bind bone front_left_lower to skeleton.front_left_lower; bind bone front_left_paw to skeleton.front_left_paw;
    bind bone front_right_upper to skeleton.front_right_upper; bind bone front_right_lower to skeleton.front_right_lower; bind bone front_right_paw to skeleton.front_right_paw;
    bind bone back_left_thigh to skeleton.back_left_thigh; bind bone back_left_hock to skeleton.back_left_hock; bind bone back_left_paw to skeleton.back_left_paw;
    bind bone back_right_thigh to skeleton.back_right_thigh; bind bone back_right_hock to skeleton.back_right_hock; bind bone back_right_paw to skeleton.back_right_paw;
    geometry {
      bone root { bone pelvis {
        cube p { origin = (-3u, 8u, 2u); size = (6u, 5u, 6u); surface = skin.torso; }
        bone spine { cube s { origin = (-3u, 8u, -4u); size = (6u, 5u, 6u); surface = skin.torso; }
          bone chest {
            cube c { origin = (-3u, 8u, -10u); size = (6u, 5u, 6u); surface = skin.torso; }
            bone neck { bone head { cube skull { origin = (-2u,13u,-10u); size = (4u,4u,4u); surface = skin.skull; } bone jaw {} bone ear_l {} bone ear_r {} } }
            bone front_left_upper {
              cube fl_u { origin = (-3.5u, 4u, -7u); size = (2u, 5u, 2u); surface = skin.limb; }
              cube detached_shoulder { origin = (-6.2u, 9.2u, -7.2u); size = (2u, 3u, 3u); surface = skin.shoulder; }
              bone front_left_lower { cube fl_l { origin = (-3.5u, 2u, -7u); size = (2u, 2u, 2u); surface = skin.lower; }
                bone front_left_paw { cube fl_p { origin = (-3.5u, 0u, -7.2u); size = (2u, 2u, 2u); surface = skin.paw; } }
              }
            }
            bone front_right_upper { cube fr_u { origin = (1.5u, 4u, -7u); size = (2u, 5u, 2u); surface = skin.limb; }
              bone front_right_lower { cube fr_l { origin = (1.5u, 2u, -7u); size = (2u, 2u, 2u); surface = skin.lower; }
                bone front_right_paw { cube fr_p { origin = (1.5u, 0u, -7.2u); size = (2u, 2u, 2u); surface = skin.paw; } }
              }
            }
          }
        }
        bone tail_base { bone tail_mid { bone tail_tip {} } }
        bone back_left_thigh { cube bl_t { origin = (-3.5u, 4u, 4u); size = (2u, 5u, 2u); surface = skin.limb; }
          bone back_left_hock { cube bl_h { origin = (-3.5u, 2u, 4u); size = (2u, 2u, 2u); surface = skin.lower; }
            bone back_left_paw { cube bl_p { origin = (-3.5u, 0u, 3.8u); size = (2u, 2u, 2u); surface = skin.paw; } }
          }
        }
        bone back_right_thigh { cube br_t { origin = (1.5u, 4u, 4u); size = (2u, 5u, 2u); surface = skin.limb; }
          bone back_right_hock { cube br_h { origin = (1.5u, 2u, 4u); size = (2u, 2u, 2u); surface = skin.lower; }
            bone back_right_paw { cube br_p { origin = (1.5u, 0u, 3.8u); size = (2u, 2u, 2u); surface = skin.paw; } }
          }
        }
      } }
    }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = quad.QuadrupedSkeleton;
  motions = [quad_walk_chk];
  use b : Body { skeleton = quad.QuadrupedRig; skin = surf; }
}`);
const dislocatedAudit = evaluateAssetQuality({
  model: dislocatedQuad.model,
  telemetry: dislocatedQuad.telemetry,
});
assert.equal(
  dislocatedAudit.hardGates.find((g) => g.id === 'articulated_joint_integrity')?.passed,
  false,
  'Dislocated shoulder block detached from torso must fail articulated_joint_integrity',
);

// 3. Moderate ~12% blotchy checkerboard stamp fails tightened anti_noise_coherence (<= 8% / 10%).
const blotchyModel = compileModel(`ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101010; w = #f4f4f4; k = #121212; kramp = (#181a1f, #22252b, #2c3038); }
      stamp half_chk { size = (4px, 4px); dot ink_w { at = (0px, 0px); fill = w; } dot ink_k { at = (1px, 0px); fill = k; } dot ink_w_2 { at = (2px, 0px); fill = w; } dot ink_k_2 { at = (3px, 0px); fill = k; } dot ink_k_3 { at = (0px, 1px); fill = k; } dot ink_w_3 { at = (1px, 1px); fill = w; } dot ink_k_4 { at = (2px, 1px); fill = k; } dot ink_w_4 { at = (3px, 1px); fill = w; } dot ink_w_5 { at = (0px, 2px); fill = w; } dot ink_k_5 { at = (1px, 2px); fill = k; } dot ink_w_6 { at = (2px, 2px); fill = w; } dot ink_k_6 { at = (3px, 2px); fill = k; } dot ink_k_7 { at = (0px, 3px); fill = k; } dot ink_w_7 { at = (1px, 3px); fill = w; } dot ink_k_8 { at = (2px, 3px); fill = k; } dot ink_w_8 { at = (3px, 3px); fill = w; } }
      chart body { layout = box;
        fill = kramp; grain = none;
        face north { stamp half_chk { at = (1px, 1px); } }
        face south { stamp half_chk { at = (1px, 1px); } }
      }
    }
  }
  component C {
    requires rig skeleton: R; requires surface skin: Skin; bind bone root to skeleton.root;
    geometry { bone root { cube c0 { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } }
  }
  settings { density = 16; forward = north; profile = prop; } skeleton = S; use c : C { skeleton = R; skin = s; }
}`);
const blotchAudit = evaluateAssetQuality({
  model: blotchyModel.model,
  telemetry: blotchyModel.telemetry,
});
assert.equal(
  blotchAudit.hardGates.find((g) => g.id === 'anti_noise_coherence')?.passed,
  false,
  'Moderate ~11% checker blotches must fail tightened anti_noise_coherence',
);

// 4. Multi-bone creature with flat pedestal base_plate at Y = 0 fails ground_contact;
//    and chalky high-metal + diffuse roughness fails craft.pbrHeadroom.
const basePlateAndChalkyMetal = compileModel(`ashfox 1
model main {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint pelvis { parent = root; role=chest; channels = rotation; }
    joint chest { parent = pelvis; role=chest; channels = rotation; }
    joint head { parent = chest; role = head; channels = rotation; }
    joint leg_l { parent = pelvis; role=upper_limb;limb=leg;side=left; channels = rotation; }
    joint leg_r { parent = pelvis; role=upper_limb;limb=leg;side=right; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind pelvis { parent_origin = (0u, 12u, 0u); }
    bind chest { parent_origin = (0u, 4u, 0u); }
    bind head { parent_origin = (0u, 8u, 0u); }
    bind leg_l { parent_origin = (-2u, 0u, 0u); }
    bind leg_r { parent_origin = (2u, 0u, 0u); }
  }
  resource Surf : surface_contract {
    chart hip { layout = box; coverage = opaque; }
    chart body { layout = box; coverage = opaque; }
    chart head { layout = box; coverage = opaque; }
    chart leg { layout = box; coverage = opaque; }
    chart plate { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface surf: Surf {
    material = opaque;
    texture t {
      density = 2; background = bg; background_alpha = 255;
      palette { ${eyePalette} bg = #22252b; steel = (#a0acb8, #bcc7d4, #d6e0eb); cloth = (#3e5442, #4d6952, #5f8065); }
      chart body { layout = box; fill = steel; roughness = 0.88; metallic = 0.90; pattern ao { strength = 0.3; radius = 0.6u; } }
      chart hip { layout = box; fill = cloth; pattern ao { strength = 0.25; radius = 0.5u; } }
      ${wideEyeStamp} chart head { layout = box; fill = cloth; pattern ao { strength = 0.25; radius = 0.5u; } ${eyeFace(4, 6)} }
      chart leg { layout = box; fill = cloth; pattern ao { strength = 0.25; radius = 0.5u; } }
      chart plate { layout = box; fill = cloth; pattern ao { strength = 0.25; radius = 0.5u; } }
      tone painterly;
    }
  }
  component Char {
    requires rig skeleton: R; requires surface skin: Surf;
    bind bone root to skeleton.root; bind bone pelvis to skeleton.pelvis;
    bind bone chest to skeleton.chest; bind bone head to skeleton.head;
    bind bone leg_l to skeleton.leg_l; bind bone leg_r to skeleton.leg_r;
    geometry {
      bone root {
        cube base_plate { origin = (-5u, 0u, -5u); size = (10u, 1u, 10u); surface = skin.plate; }
        bone pelvis {
          cube hip { origin = (-4u, 12u, -2u); size = (8u, 4u, 4u); surface = skin.hip; }
          bone chest { cube torso { origin = (-4u, 16u, -2u); size = (8u, 8u, 4u); surface = skin.body; }
            bone head { cube skull { origin = (-4u, 24u, -4u); size = (8u, 8u, 8u); surface = skin.head; } } }
          bone leg_l { cube ll { origin = (-4u, 1u, -2u); size = (4u, 11u, 4u); surface = skin.leg; } }
          bone leg_r { cube lr { origin = (0u, 1u, -2u); size = (4u, 11u, 4u); surface = skin.leg; } }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = S;
  use c : Char { skeleton = R; skin = surf; }
}`);
const baseAudit = evaluateAssetQuality({
  model: basePlateAndChalkyMetal.model,
  telemetry: basePlateAndChalkyMetal.telemetry,
});
assert.equal(
  baseAudit.hardGates.find((g) => g.id === 'ground_contact')?.passed,
  false,
  'Creature on flat base_plate must fail ground_contact',
);
assert.equal(
  baseAudit.hardGates.find((g) => g.id === 'pre_grain_authored_floor')?.passed,
  false,
  'Chalky high-metallic with diffuse roughness (0.88) must fail craft.pbrHeadroom',
);

// 4. Pinprick 2x1 eyes fail readable_expression_eye_size while crisp 3x3 expressive eyes pass.
const eyeSource = (cov: string, layers: string) =>
  `ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } joint head { parent = root; role = head; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } bind head { parent_origin = (0u, 10u, 0u); } }
  resource Kit : surface_contract { chart fur { layout = box; coverage = opaque; } chart head_fur { layout = box; coverage = opaque; } chart eye_n { layout = flat; coverage = binary; } material = cutout; }
  surface s: Kit {
    material = cutout;
    texture t {
      density = 2; atlas = (128px, 128px); background = bg; background_alpha = 0;
      palette { bg = #000000; coat = (#9b3b1e, #d9642c, #f49b56); k = #1f1414; w = #f0e8da; a = #6b3b1c; neon = #00ffff; }
      stamp e { ${layers} }
      chart fur { layout = box; fill = coat; pattern ao { strength = 0.28; radius = 0.6u; } }
      chart head_fur { layout = box; fill = coat; pattern ao { strength = 0.28; radius = 0.6u; } }
      chart eye_n { layout = flat; ${cov} fill = coat; stamp e { at = (1px, 2px); protect = true; } }
      tone painterly;
    }
  }
  component Char {
    requires rig skeleton: R; requires surface skin: Kit;
    bind bone root to skeleton.root; bind bone head to skeleton.head;
    geometry { bone root { cube body { origin = (-4u, 0u, -3u); size = (8u, 10u, 6u); surface = skin.fur; } bone head { cube skull { origin = (-4u, 10u, -4u); size = (8u, 7u, 7u); surface = skin.head_fur; } expression_slot face { origin = (3u, 12u, -4.08u); size = (6u, 4u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = skin.eye_n; } } } }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = S;
  use c : Char { skeleton = R; skin = s; }
}`;
const eyeGatePassed = (cov: string, layers: string, id: string) => {
  const m = compileModel(eyeSource(boldCov, boldEye('a')));
  const invalid = cov === pinCov || layers === boldEye('neon');
  if (invalid) {
    assert.throws(() => compileModel(eyeSource(cov, layers)), /asset.missing-visible-eyes/);
  }
  const textures = Object.fromEntries(
    Object.entries(m.model.textures).map(([key, tex]) => {
      const raster = tex.raster!;
      const alphaMasks = raster.alphaMasks?.map((mask) =>
        cov === pinCov ? { ...mask, bits: '1'.padEnd(mask.bits.length, '0') } : mask,
      );
      const canvasDetails = raster.canvasDetails.map((d) =>
        invalid && cov === boldCov && d.color.toLowerCase() === '#6b3b1c'
          ? { ...d, color: '#00ffff' }
          : d,
      );
      return [key, { ...tex, raster: { ...raster, alphaMasks, canvasDetails } }];
    }),
  );
  return evaluateAssetQuality({
    model: { ...m.model, textures },
    telemetry: m.telemetry,
  }).hardGates.find((g) => g.id === id)?.passed;
};
const boldEye = (iris: string) =>
  `size = (10px, 3px); rect ink_k { x = 0px; y = 0px; width = 1px; height = 3px; mirror = x; fill = k; } dot ink_w { at = (1px, 0px); mirror = x; fill = w; } rect iris { x = 2px; y = 0px; width = 1px; height = 2px; mirror = x; fill = ${iris}; } dot iris_2 { at = (1px, 1px); mirror = x; fill = ${iris}; } rect ink_k_2 { x = 1px; y = 2px; width = 2px; height = 1px; mirror = x; fill = k; }`;
const boldCov =
  'mask { rect panel1 { mirror = x; x = 0.5px; y = 1px; width = 1.5px; height = 1.5px; } }';
const pinCov =
  'mask { rect panel1 { mirror = x; x = 0.5px; y = 1.5px; width = 1px; height = 0.5px; } }';
assert.equal(
  eyeGatePassed(
    pinCov,
    'size = (10px, 1px); dot ink_w { at = (0px, 0px); mirror = x; fill = w; } dot ink_k { at = (1px, 0px); mirror = x; fill = k; }',
    'readable_expression_eye_size',
  ),
  false,
);
assert.equal(eyeGatePassed(boldCov, boldEye('a'), 'readable_expression_eye_size'), true);
assert.equal(eyeGatePassed(boldCov, boldEye('a'), 'natural_eye_chromaticity'), true);
assert.equal(eyeGatePassed(boldCov, boldEye('neon'), 'natural_eye_chromaticity'), false);

// 5. Compiler-baked 3D proximity contact AO: single-owner overhangs bake into ORM R; shared charts skip owner-specific AO.
const overhangHeadMinAo = (bodyCubes: string): number => {
  const compiled = compileModel(`ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Kit : surface_contract { chart cloth_head { layout = box; coverage = opaque; } chart cloth_brim { layout = box; coverage = opaque; } material = opaque; }
  surface s: Kit { material = opaque; texture t { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #000000; skin = (#c89a7e, #d4a68a, #deb296); cap = (#2c4c34, #3d6647, #52825e); } chart cloth_head { layout = box; fill = skin; } chart cloth_brim { layout = box; fill = cap; } tone painterly; } }
  component Char { requires rig skeleton: R; requires surface skin: Kit; bind bone root to skeleton.root; geometry { bone root { ${bodyCubes} cube brim { origin = (-5u, 7u, -5u); size = (10u, 2u, 10u); surface = skin.cloth_brim; } } } }
  settings { density = 16; forward = north; profile = prop; } skeleton = S; use c : Char { skeleton = R; skin = s; }
}`);
  const node = Object.values(compiled.model.scene.nodes).find(
    (n) => n.kind === 'cube' && n.id.includes('head'),
  );
  assert.ok(node && node.kind === 'cube' && node.faces.north.textureId && node.faces.north.uv);
  const orm = compiled.model.textures[node.faces.north.textureId!]!.pbr!.metallicRoughness!;
  const [x0, y0, x1, y1] = node.faces.north.uv!;
  let lo = 255;
  for (let py = Math.floor(y0); py < Math.ceil(y1); py += 1) {
    for (let px = Math.floor(x0); px < Math.ceil(x1); px += 1) {
      lo = Math.min(lo, orm.rgba[(py * orm.width + px) * 4]!);
    }
  }
  return lo;
};
const HEAD_CUBE =
  'cube head { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.cloth_head; }';
const STRAY_CUBE =
  'cube stray { origin = (20u, 0u, 20u); size = (8u, 8u, 8u); surface = skin.cloth_head; }';
const minAoByte = overhangHeadMinAo(HEAD_CUBE);
assert.ok(
  minAoByte < 200,
  `Expected baked 3D overhang contact AO < 200 in ORM.r, got ${minAoByte}`,
);
assert.equal(overhangHeadMinAo(`${HEAD_CUBE} ${STRAY_CUBE}`), 255, 'Shared chart skips owner AO');
assert.equal(
  overhangHeadMinAo(`${STRAY_CUBE} ${HEAD_CUBE}`),
  255,
  'Shared chart AO order-invariant',
);

console.log(
  'anatomy_pbr_gates: role PBR, dislocated shoulder, blotch noise, base plate, chalky metal, eye scale, natural OKLCH eye, 3D contact AO ok',
);
