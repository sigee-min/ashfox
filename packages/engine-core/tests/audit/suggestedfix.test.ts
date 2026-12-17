import assert from 'node:assert/strict';
import { evaluateAssetQuality, type AuditSuggestedFix } from '../../src';
import { compileDirModel, modelGate, simpleModelSource } from './harness';

const compileModel = (source: string, displace = false) => {
  const product = compileDirModel(source, { name: 'suggested-fix-test' });
  const { model } = product;
  if (!displace) return evaluateAssetQuality({ model, telemetry: product.telemetry });
  const plane = model.scene.nodes['b/root/head/face/neutral']!;
  const moved = { ...plane, transform: { ...plane.transform, position: [3, 10, -7.52] as const } };
  return evaluateAssetQuality({
    model: {
      ...model,
      scene: { ...model.scene, nodes: { ...model.scene.nodes, [plane.id]: moved } },
    },
    telemetry: product.telemetry,
  });
};

const assertFix = (fix: AuditSuggestedFix | undefined): AuditSuggestedFix => {
  assert.ok(fix && fix.target.length > 0 && fix.field.length > 0 && fix.hint.length > 0);
  if (fix.delta !== undefined) {
    assert.equal(fix.delta.length, 3);
    for (const v of fix.delta) assert.equal(typeof v, 'number');
  }
  return fix;
};

// 1. Overhanging expression slot suggestedFix is deterministic and fixes the gate.
const exprSource = simpleModelSource({
  joints:
    'joint root { parent = none; role = root; channels = rotation; } joint head { parent = root; role = head; channels = rotation; }',
  binds: 'bind root { parent_origin = (0u, 0u, 0u); } bind head { parent_origin = (0u, 8u, -5u); }',
  charts: ['body'],
  extraChartDecls: 'chart eye { layout = flat; coverage = opaque; }',
  material: 'cutout',
  palette:
    'bg = #000000; dark = (#202020, #383838, #505050); light = (#a0a0a0, #d0d0d0, #f0f0f0); iris = (#1d6c78, #30a0b0, #6bd2e0);',
  chartRules:
    'chart body { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } } chart eye { layout = flat; fill = light; grain = none; pattern border { paint = iris; width = 1px; edges = all; } }',
  bindBones: 'bind bone root to skeleton.root; bind bone head to skeleton.head;',
  geometry:
    'bone root { cube base { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } bone head { cube skull { at = (-4u, 8u, -5u); size = (8u, 8u, 8u); surface = skin.body; } expression_slot face { at = (3u, 10u, -5u); size = (6u, 4u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = skin.eye; } } }',
});
const exprFirst = compileModel(exprSource, true);
assert.equal(JSON.stringify(exprFirst), JSON.stringify(compileModel(exprSource, true)));
const overhangGate = modelGate(exprFirst, 'no_overhanging_expression_slots');
assert.equal(overhangGate.passed, false);
const exprFix = assertFix(overhangGate.suggestedFix);
assert.equal(exprFix.target, 'b/root/head/face/neutral');
assert.equal(exprFix.field, 'at');
assert.deepEqual(exprFix.delta, [0, 0, 2.52]);
assert.equal(modelGate(compileModel(exprSource), 'no_overhanging_expression_slots').passed, true);

// 2. Ground contact, floating part, and buried hidden cube suggestedFix contracts.
const ungroundedSrc = simpleModelSource({
  charts: ['b1', 'b2', 'b3'],
  palette: 'bg = #101014; tone = (#404048, #686874, #90909e); trim = (#24242a, #484854, #707080);',
  chartRules: ['b1', 'b2', 'b3']
    .map(
      (c) =>
        `chart ${c} { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }`,
    )
    .join(' '),
  geometry: `bone root {
    cube decoy_slab { at = (-6u, 4u, -1u); size = (2u, 2u, 2u); surface = skin.b2; }
    cube main_box { at = (-4u, 3u, -4u); size = (8u, 8u, 8u); surface = skin.b1; }
    cube inner_buried { at = (-1u, 5u, -1u); size = (2u, 2u, 2u); surface = skin.b2; }
    cube floating_bit { at = (8u, 5u, -1u); size = (2u, 2u, 2u); surface = skin.b3; }
  }`,
});
const ungrounded = compileModel(ungroundedSrc);
const groundGate = modelGate(ungrounded, 'ground_contact');
assert.equal(groundGate.passed, false);
const groundFix = assertFix(groundGate.suggestedFix);
assert.equal(groundFix.target, 'geometry');
assert.equal(groundFix.field, 'at');
assert.deepEqual(groundFix.delta, [0, -3, 0]);
assert.equal(
  modelGate(
    compileModel(
      ungroundedSrc.replace(
        /\bat = \(([^,]+), ([^u]+)u,/g,
        (_, x: string, y: string) => `at = (${x}, ${Number(y) + groundFix.delta![1]}u,`,
      ),
    ),
    'ground_contact',
  ).passed,
  true,
);
const floatGate = modelGate(ungrounded, 'no_disconnected_floating_parts');
assert.equal(floatGate.passed, false);
assert.deepEqual(assertFix(floatGate.suggestedFix).delta, [-4, 0, 0]);
const buriedGate = modelGate(ungrounded, 'no_buried_hidden_cubes');
assert.equal(buriedGate.passed, false);
const buriedFix = assertFix(buriedGate.suggestedFix);
assert.equal(buriedFix.delta?.[1], 6.1);
assert.match(buriedFix.hint, /main_box/);

// 3. Handheld weapon grip suggestedFix contract.
const gripSrc = `ashfox 1
model main {
  resource PalmPort : socket_contract { role=grip; }
  resource HRig : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint hand_r { parent = root; role=end_limb;limb=arm;side=right; channels = rotation; }
    socket weapon_mount: PalmPort { joint = hand_r; capacity = one; frame { at = (0u, 0u, 0u); x_axis = (1,0,0); y_axis = (0,1,0); z_axis = (0,0,1); } }
  }
  skeleton HSkel : HRig { bind root { parent_origin = (0u, 0u, 0u); } bind hand_r { parent_origin = (0u, 8u, 0u); } }
  resource Skin : surface_contract { chart p { layout = box; coverage = opaque; } chart h { layout = box; coverage = opaque; } material = opaque; }
  surface s: Skin { material = opaque; texture t { background = bg; background_alpha = 255; palette { bg = #101014; tone = (#404048, #686874, #90909e); trim = (#24242a, #484854, #707080); } chart p { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } } chart h { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } } } }
  component Holder { requires rig skeleton: HRig; requires surface skin: Skin; bind bone root to skeleton.root; bind bone hand_r to skeleton.hand_r; geometry { bone root { bone hand_r { cube palm { at = (-1u, 7u, -1u); size = (2u, 2u, 2u); surface = skin.p; } } } } }
  component Sword { requires socket grip: PalmPort; requires surface skin: Skin; bind socket grip to bone root { frame { at = (0u, 0u, 0u); x_axis = (1,0,0); y_axis = (0,1,0); z_axis = (0,0,1); } } geometry { bone root { cube hilt { at = (-0.5u, 4u, -0.5u); size = (1u, 6u, 1u); surface = skin.h; } } } }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = HSkel;
  use h : Holder { skeleton = HRig; skin = s; }
  use w : Sword { skin = s; }
  connect skeleton.weapon_mount -> w.grip;
}`;
const gripGate = modelGate(compileModel(gripSrc), 'handheld_grip_alignment');
assert.equal(gripGate.passed, false);
const gripFix = assertFix(gripGate.suggestedFix);
assert.equal(gripFix.field, 'at');
assert.match(gripFix.target, /hilt$/);
assert.deepEqual(gripFix.delta, [0, -4, 0]);
assert.equal(
  modelGate(
    compileModel(
      gripSrc.replace('(-0.5u, 4u, -0.5u)', `(-0.5u, ${4 + gripFix.delta![1]}u, -0.5u)`),
    ),
    'handheld_grip_alignment',
  ).passed,
  true,
);
console.log('ashfox suggestedFix contract & auditor tests ok');
