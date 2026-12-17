import assert from 'node:assert/strict';
import { canonicalJsonString, evaluateAssetQuality } from '../../src';
import { analyzeAnatomy } from '../../src/audit/model/anatomy';
import { findOccludedExpressionDetails } from '../../src/audit/model/exprAudit';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { eyeFace, eyePalette, wideEyeStamp } from '../support/eyes';
import { compileDirModel, simpleModelSource } from './harness';

const compileModel = (source: string) => compileDirModel(source, { name: 'pbr-gates-test' });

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
        cube coat_b { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.coat; }
        cube belt_b { at = (3u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.leather_belt; }
        cube blade_b { at = (8u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.steel_blade; }
        cube iron_b { at = (13u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.iron_dark_trim; }
        cube skin_b { at = (18u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.skin_face; }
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
assert.deepEqual(roleTex.raster?.canvasDetails, controlTex.raster?.canvasDetails);
assert.deepEqual(roleTex.pbr?.metallicRoughness, controlTex.pbr?.metallicRoughness);
assert.deepEqual(roleTex.pbr?.normal, controlTex.pbr?.normal);
assert.ok(roleTex.pbr?.normal, 'Declared finishes synthesize shared surfaceField normal map');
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
assert.ok(
  darkIronMr.metal >= 0.85 && darkIronMr.rough <= 0.3,
  'explicit metallic and roughness survive dark albedo',
);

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
        cube p { at = (-3u, 8u, 2u); size = (6u, 5u, 6u); surface = skin.torso; }
        bone spine { cube s { at = (-3u, 8u, -4u); size = (6u, 5u, 6u); surface = skin.torso; }
          bone chest {
            cube c { at = (-3u, 8u, -10u); size = (6u, 5u, 6u); surface = skin.torso; }
            bone neck { bone head { cube skull { at = (-2u,13u,-10u); size = (4u,4u,4u); surface = skin.skull; } bone jaw {} bone ear_l {} bone ear_r {} } }
            bone front_left_upper {
              cube fl_u { at = (-3.5u, 4u, -7u); size = (2u, 5u, 2u); surface = skin.limb; }
              cube detached_shoulder { at = (-6.2u, 9.2u, -7.2u); size = (2u, 3u, 3u); surface = skin.shoulder; }
              bone front_left_lower { cube fl_l { at = (-3.5u, 2u, -7u); size = (2u, 2u, 2u); surface = skin.lower; }
                bone front_left_paw { cube fl_p { at = (-3.5u, 0u, -7.2u); size = (2u, 2u, 2u); surface = skin.paw; } }
              }
            }
            bone front_right_upper { cube fr_u { at = (1.5u, 4u, -7u); size = (2u, 5u, 2u); surface = skin.limb; }
              bone front_right_lower { cube fr_l { at = (1.5u, 2u, -7u); size = (2u, 2u, 2u); surface = skin.lower; }
                bone front_right_paw { cube fr_p { at = (1.5u, 0u, -7.2u); size = (2u, 2u, 2u); surface = skin.paw; } }
              }
            }
          }
        }
        bone tail_base { bone tail_mid { bone tail_tip {} } }
        bone back_left_thigh { cube bl_t { at = (-3.5u, 4u, 4u); size = (2u, 5u, 2u); surface = skin.limb; }
          bone back_left_hock { cube bl_h { at = (-3.5u, 2u, 4u); size = (2u, 2u, 2u); surface = skin.lower; }
            bone back_left_paw { cube bl_p { at = (-3.5u, 0u, 3.8u); size = (2u, 2u, 2u); surface = skin.paw; } }
          }
        }
        bone back_right_thigh { cube br_t { at = (1.5u, 4u, 4u); size = (2u, 5u, 2u); surface = skin.limb; }
          bone back_right_hock { cube br_h { at = (1.5u, 2u, 4u); size = (2u, 2u, 2u); surface = skin.lower; }
            bone back_right_paw { cube br_p { at = (1.5u, 0u, 3.8u); size = (2u, 2u, 2u); surface = skin.paw; } }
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
    geometry { bone root { cube c0 { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } }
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

// 4. Compiler-baked 3D proximity contact AO: single-owner overhangs bake into ORM R; shared charts skip owner-specific AO.
const overhangHeadMinAo = (bodyCubes: string): number => {
  const compiled = compileModel(`ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Kit : surface_contract { chart cloth_head { layout = box; coverage = opaque; } chart cloth_brim { layout = box; coverage = opaque; } material = opaque; }
  surface s: Kit { material = opaque; texture t { density = 2; atlas = (128px, 128px); background = bg; background_alpha = 255; palette { bg = #000000; skin = (#c89a7e, #d4a68a, #deb296); cap = (#2c4c34, #3d6647, #52825e); } chart cloth_head { layout = box; fill = skin; } chart cloth_brim { layout = box; fill = cap; } tone painterly; } }
  component Char { requires rig skeleton: R; requires surface skin: Kit; bind bone root to skeleton.root; geometry { bone root { ${bodyCubes} cube brim { at = (-5u, 7u, -5u); size = (10u, 2u, 10u); surface = skin.cloth_brim; } } } }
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
  'cube head { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.cloth_head; }';
const STRAY_CUBE =
  'cube stray { at = (20u, 0u, 20u); size = (8u, 8u, 8u); surface = skin.cloth_head; }';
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

// Anatomy policy: socket insertion, sibling overlap, and expression front-occlusion.
const testAnatomyPolicyAndExpressionOcclusion = (): void => {
  const makeOverlap = (childOrigin: string, childSize: string, siblingExtra = '') =>
    simpleModelSource({
      joints: `joint root { parent = none; role = root; channels = rotation; }
    joint chest { parent = root; role=chest; channels = rotation; }
    joint shoulder { parent = chest; role=upper_limb;limb=leg;side=none; channels = rotation; }`,
      binds: `bind root { parent_origin = (0u, 0u, 0u); }
    bind chest { parent_origin = (0u, 6u, 0u); }
    bind shoulder { parent_origin = (-2.5u, 2u, 0u); }`,
      charts: siblingExtra ? ['base', 'torso', 'inner', 'limb'] : ['base', 'torso', 'limb'],
      textureHead: 'density = 2;',
      palette:
        'bg = #121418; coat = (#485260, #707d91, #9aa8bf); trim = (#2c323b, #454d59, #667282);',
      chartRules: (siblingExtra ? ['base', 'torso', 'inner', 'limb'] : ['base', 'torso', 'limb'])
        .map(
          (c) =>
            `chart ${c} { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }`,
        )
        .join(' '),
      textureTail: 'tone painterly;',
      bindBones:
        'bind bone root to skeleton.root; bind bone chest to skeleton.chest; bind bone shoulder to skeleton.shoulder;',
      geometry: `bone root { cube base { at = (-2u, 0u, -2u); size = (4u, 5u, 4u); surface = skin.base; } bone chest { cube chest_core { at = (-4u, 5u, -3u); size = (8u, 7u, 6u); surface = skin.torso; } ${siblingExtra} bone shoulder { cube limb_upper { at = ${childOrigin}; size = ${childSize}; surface = skin.limb; } } } }`,
    });
  const analyze = (src: string) => {
    const prod = compileModel(src);
    return analyzeAnatomy(analyzeSceneGeometry(prod.model.scene, prod.model.textures), prod.model);
  };
  assert.equal(analyze(makeOverlap('(-4.5u, 3u, -1.5u)', '(3u, 6u, 3u)')).overlapPenalty, 0);
  const engulfed = analyze(makeOverlap('(-2u, 6u, -1.5u)', '(3u, 4u, 3u)'));
  assert.ok(engulfed.overlapPenalty > 0 && engulfed.overlapSuggestedFix?.delta);
  const sibling = analyze(
    makeOverlap(
      '(-4.5u, 3u, -1.5u)',
      '(3u, 6u, 3u)',
      'cube chest_inner { at = (-2u, 6u, -1u); size = (4u, 5u, 3u); surface = skin.inner; }',
    ),
  );
  assert.ok(sibling.overlapPenalty > 0);
  assert.equal(sibling.overlapSuggestedFix?.target, 'b/root/chest/chest_inner');

  const clearFace = compileModel(`ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } joint head { parent = root; role = head; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } bind head { parent_origin = (0u, 8u, 0u); } }
  resource HeadWear : socket_contract {}
  resource Skin : surface_contract { chart base { layout = box; coverage = opaque; } chart skull { layout = box; coverage = opaque; } chart muzzle { layout = box; coverage = opaque; } chart brim { layout = box; coverage = opaque; } chart eye { layout = flat; coverage = binary; } material = double; }
  surface s: Skin {
    material = double;
    texture t {
      density = 2; background = bg; background_alpha = 0;
      palette { bg = #000000; coat = (#485260, #707d91, #9aa8bf); trim = (#2c323b, #454d59, #667282); eye = #dfd0b0; }
      stamp eyes { size = (8px, 2px); rect eye { at = (0px, 0px); size = (2px, 2px); mirror = x; fill = eye; } }
      ${['base', 'skull', 'muzzle', 'brim'].map((c) => `chart ${c} { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }`).join(' ')}
      chart eye { layout = flat; mask { rect panel1 { mirror = x; at = (1px, 0.5px); size = (2px, 2px); } } fill = coat; stamp eyes { at = (2px, 1px); protect = true; } }
      tone painterly;
    }
  }
  component BrimHat {
    requires socket mount: HeadWear; requires surface skin: Skin;
    bind socket mount to bone root { frame { at = (0u, 0u, 0u); x_axis = (1,0,0); y_axis = (0,1,0); z_axis = (0,0,1); } }
    geometry { bone root { cube brim { at = (-4.5u, -0.5u, -5.5u); size = (9u, 1u, 3u); surface = skin.brim; } } }
  }
  component Body {
    requires rig skeleton: R; requires surface skin: Skin; provides socket head_wear: HeadWear capacity = one;
    bind bone root to skeleton.root; bind bone head to skeleton.head;
    bind socket head_wear to bone head { frame { at = (0u, 7u, 0u); x_axis = (1,0,0); y_axis = (0,1,0); z_axis = (0,0,1); } }
    geometry { bone root { cube base { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.base; } bone head { cube skull { at = (-4u, 8u, -4u); size = (8u, 7u, 8u); surface = skin.skull; } expression_slot face { at = (3u, 11u, -4.08u); size = (6u, 3u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = skin.eye; } cube muzzle { at = (-2u, 9u, -8u); size = (4u, 2u, 4u); surface = skin.muzzle; } } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
  use hat : BrimHat { skin = s; }
  connect b.head_wear -> hat.mount;
}`);
  const obstruct = (id: string, dy: number) => {
    const solid = clearFace.model.scene.nodes[id]!;
    return evaluateAssetQuality({
      model: {
        ...clearFace.model,
        scene: {
          ...clearFace.model.scene,
          nodes: {
            ...clearFace.model.scene.nodes,
            [id]: { ...solid, transform: { ...solid.transform, position: [0, dy, 0] as const } },
          },
        },
      },
      telemetry: clearFace.telemetry,
    });
  };
  const muzzleAudit = obstruct('b/root/head/muzzle', 2);
  const muzzleGate = muzzleAudit.hardGates.find((g) => g.id === 'no_occluded_expression_slots')!;
  assert.equal(muzzleGate.passed, false);
  assert.equal(muzzleGate.suggestedFix?.target, 'b/root/head/muzzle');
  assert.ok(muzzleGate.suggestedFix?.delta && muzzleGate.suggestedFix.delta[1] < 0);
  assert.equal(
    canonicalJsonString(muzzleAudit),
    canonicalJsonString(obstruct('b/root/head/muzzle', 2)),
  );

  const brimGate = obstruct('hat/root/brim', -2).hardGates.find(
    (g) => g.id === 'no_occluded_expression_slots',
  )!;
  assert.equal(brimGate.passed, false);
  assert.equal(brimGate.suggestedFix?.target, 'hat/root/brim');
  assert.ok(brimGate.suggestedFix?.delta && brimGate.suggestedFix.delta[1] > 0);

  assert.equal(
    findOccludedExpressionDetails(
      analyzeSceneGeometry(clearFace.model.scene, clearFace.model.textures),
    ).length,
    0,
  );
  assert.equal(
    evaluateAssetQuality({ model: clearFace.model, telemetry: clearFace.telemetry }).hardGates.find(
      (g) => g.id === 'no_occluded_expression_slots',
    )?.passed,
    true,
  );
};
testAnatomyPolicyAndExpressionOcclusion();

console.log(
  'anatomy_pbr_gates & policy: role PBR, dislocated shoulder, blotch noise, base plate, chalky metal, eye scale, vivid eye, 3D contact AO, socket/overlap/occlusion ok',
);
