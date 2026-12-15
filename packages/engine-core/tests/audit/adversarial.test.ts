import { compileActors } from '../support/actors';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  canonicalJsonString,
  evaluateAssetQuality,
  virtualLibrarySpecifierFromPath,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';

const workspaceConfig = (entryName = 'main', fileName = 'main.ashfox'): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'audit-adv',
    packages: [
      {
        name: 'audit-adv',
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

const compile = (source: string) => {
  const res = compileDirectoryWorkspace(workspaceConfig(), [
    { path: 'assets/models/main.ashfox', source },
  ]);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const product = res.products[0];
  assert.equal(product?.kind, 'model');
  return product;
};

const gateFailed = (source: string, gateId: string): boolean => {
  const product = compile(source);
  const report = evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
  assert.equal(report.passed, false);
  const gate = report.hardGates.find((g) => g.id === gateId);
  assert.ok(gate, `missing gate ${gateId}`);
  return !gate.passed;
};

const baseSkeleton = `
  resource R : rig_contract {
    handedness = right;
    frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
  }
`;

// 1. Grain-only illusion fails pre_grain_authored_floor
const grainOnly = `ashfox 1
model main {
  ${baseSkeleton}
  resource Skin : surface_contract { chart a { layout = box; coverage = opaque; } chart b { layout = box; coverage = opaque; } chart c { layout = box; coverage = opaque; } material = opaque; }
  surface s: Skin {
    material = opaque;
    texture t {
      background = x; background_alpha = 255;
      palette { x = #202020; coat = (#503020, #885030, #c87848); trim = (#203050, #406088, #7098c8); foot = (#303030, #606060, #909090); }
      chart a { layout = box; fill = coat; }
      chart b { layout = box; fill = trim; }
      chart c { layout = box; fill = foot; }
      grain clustered { seed = 1; }
      tone painterly;
    }
  }
  component C {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube p0 { origin = (-4u, 0u, -4u); size = (8u, 6u, 8u); surface = skin.a; }
        cube p1 { origin = (-2u, 6u, -2u); size = (4u, 4u, 4u); surface = skin.b; }
        cube p2 { origin = (-3u, 0u, 4u); size = (6u, 4u, 4u); surface = skin.c; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; } skeleton = S; use c : C { skeleton = R; skin = s; }
}`;
assert.equal(gateFailed(grainOnly, 'pre_grain_authored_floor'), true);

// 2. High-frequency 1px checkerboard stamp spam fails anti_noise_coherence
const confetti = `ashfox 1
model main {
  ${baseSkeleton}
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101010; w = #f4f4f4; k = #121212; kramp = (#0e0e0e, #121212, #1c1c1c); }
      stamp chk { size = (8px, 8px); dot ink_w { at = (0px, 0px); fill = w; } dot ink_k { at = (1px, 0px); fill = k; } dot ink_w_2 { at = (2px, 0px); fill = w; } dot ink_k_2 { at = (3px, 0px); fill = k; } dot ink_w_3 { at = (4px, 0px); fill = w; } dot ink_k_3 { at = (5px, 0px); fill = k; } dot ink_w_4 { at = (6px, 0px); fill = w; } dot ink_k_4 { at = (7px, 0px); fill = k; } dot ink_k_5 { at = (0px, 1px); fill = k; } dot ink_w_5 { at = (1px, 1px); fill = w; } dot ink_k_6 { at = (2px, 1px); fill = k; } dot ink_w_6 { at = (3px, 1px); fill = w; } dot ink_k_7 { at = (4px, 1px); fill = k; } dot ink_w_7 { at = (5px, 1px); fill = w; } dot ink_k_8 { at = (6px, 1px); fill = k; } dot ink_w_8 { at = (7px, 1px); fill = w; } dot ink_w_9 { at = (0px, 2px); fill = w; } dot ink_k_9 { at = (1px, 2px); fill = k; } dot ink_w_10 { at = (2px, 2px); fill = w; } dot ink_k_10 { at = (3px, 2px); fill = k; } dot ink_w_11 { at = (4px, 2px); fill = w; } dot ink_k_11 { at = (5px, 2px); fill = k; } dot ink_w_12 { at = (6px, 2px); fill = w; } dot ink_k_12 { at = (7px, 2px); fill = k; } dot ink_k_13 { at = (0px, 3px); fill = k; } dot ink_w_13 { at = (1px, 3px); fill = w; } dot ink_k_14 { at = (2px, 3px); fill = k; } dot ink_w_14 { at = (3px, 3px); fill = w; } dot ink_k_15 { at = (4px, 3px); fill = k; } dot ink_w_15 { at = (5px, 3px); fill = w; } dot ink_k_16 { at = (6px, 3px); fill = k; } dot ink_w_16 { at = (7px, 3px); fill = w; } dot ink_w_17 { at = (0px, 4px); fill = w; } dot ink_k_17 { at = (1px, 4px); fill = k; } dot ink_w_18 { at = (2px, 4px); fill = w; } dot ink_k_18 { at = (3px, 4px); fill = k; } dot ink_w_19 { at = (4px, 4px); fill = w; } dot ink_k_19 { at = (5px, 4px); fill = k; } dot ink_w_20 { at = (6px, 4px); fill = w; } dot ink_k_20 { at = (7px, 4px); fill = k; } dot ink_k_21 { at = (0px, 5px); fill = k; } dot ink_w_21 { at = (1px, 5px); fill = w; } dot ink_k_22 { at = (2px, 5px); fill = k; } dot ink_w_22 { at = (3px, 5px); fill = w; } dot ink_k_23 { at = (4px, 5px); fill = k; } dot ink_w_23 { at = (5px, 5px); fill = w; } dot ink_k_24 { at = (6px, 5px); fill = k; } dot ink_w_24 { at = (7px, 5px); fill = w; } dot ink_w_25 { at = (0px, 6px); fill = w; } dot ink_k_25 { at = (1px, 6px); fill = k; } dot ink_w_26 { at = (2px, 6px); fill = w; } dot ink_k_26 { at = (3px, 6px); fill = k; } dot ink_w_27 { at = (4px, 6px); fill = w; } dot ink_k_27 { at = (5px, 6px); fill = k; } dot ink_w_28 { at = (6px, 6px); fill = w; } dot ink_k_28 { at = (7px, 6px); fill = k; } dot ink_k_29 { at = (0px, 7px); fill = k; } dot ink_w_29 { at = (1px, 7px); fill = w; } dot ink_k_30 { at = (2px, 7px); fill = k; } dot ink_w_30 { at = (3px, 7px); fill = w; } dot ink_k_31 { at = (4px, 7px); fill = k; } dot ink_w_31 { at = (5px, 7px); fill = w; } dot ink_k_32 { at = (6px, 7px); fill = k; } dot ink_w_32 { at = (7px, 7px); fill = w; } }
      chart body { layout = box;
        fill = kramp;
        grain = none;
        face north { stamp chk { at = (0px, 0px); } }
        face south { stamp chk { at = (0px, 0px); } }
        face east { stamp chk { at = (0px, 0px); } }
        face west { stamp chk { at = (0px, 0px); } }
        face up { stamp chk { at = (0px, 0px); } }
        face down { stamp chk { at = (0px, 0px); } }
      }
    }
  }
  component C {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry { bone root { cube c0 { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } }
  }
  settings { density = 16; forward = north; profile = block; } skeleton = S; use c : C { skeleton = R; skin = s; }
}`;
assert.equal(gateFailed(confetti, 'anti_noise_coherence'), true);

// 3. Buried inner cube fails no_buried_hidden_cubes
const buried = `ashfox 1
model main {
  ${baseSkeleton}
  resource Skin : surface_contract { chart a { layout = box; coverage = opaque; } chart b { layout = box; coverage = opaque; } material = opaque; }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101010; dark = (#202020, #383838, #505050); light = (#a0a0a0, #d0d0d0, #f0f0f0); }
      chart a { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } }
      chart b { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } }
    }
  }
  component C {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube outer { origin = (-5u, 0u, -5u); size = (10u, 10u, 10u); surface = skin.a; }
        cube secret { origin = (-2u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.b; }
      }
    }
  }
  settings { density = 16; forward = north; profile = block; } skeleton = S; use c : C { skeleton = R; skin = s; }
}`;
assert.equal(gateFailed(buried, 'no_buried_hidden_cubes'), true);

// 4. Floating detached part fails no_disconnected_floating_parts (tightened 0.15u threshold)
const floatingPart = buried.replace(
  'cube secret { origin = (-2u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.b; }',
  'cube detached { origin = (-2u, 16u, -2u); size = (4u, 4u, 4u); surface = skin.b; }',
);
assert.equal(gateFailed(floatingPart, 'no_disconnected_floating_parts'), true);
const narrowGapPart = buried.replace(
  'cube secret { origin = (-2u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.b; }',
  'cube gap03 { origin = (-2u, 10.30u, -2u); size = (4u, 4u, 4u); surface = skin.b; }',
);
assert.equal(gateFailed(narrowGapPart, 'no_disconnected_floating_parts'), true);
const tightOffsetPart = buried.replace(
  'cube secret { origin = (-2u, 2u, -2u); size = (4u, 4u, 4u); surface = skin.b; }',
  'cube offset008 { origin = (-2u, 10.08u, -2u); size = (4u, 4u, 4u); surface = skin.b; }',
);
const tightReport = evaluateAssetQuality({
  model: compile(tightOffsetPart).model,
  telemetry: compile(tightOffsetPart).telemetry,
});
assert.equal(
  tightReport.hardGates.find((g) => g.id === 'no_disconnected_floating_parts')?.passed,
  true,
);

// 5. Elevated model fails ground_contact
const ungrounded = buried
  .replace('origin = (-5u, 0u, -5u)', 'origin = (-5u, 6u, -5u)')
  .replace('origin = (-2u, 2u, -2u)', 'origin = (-2u, 16u, -2u)');
assert.equal(gateFailed(ungrounded, 'ground_contact'), true);

// 6. Byte-stable deterministic report
const pA = compile(buried);
const pB = compile(buried);
const rA = evaluateAssetQuality({ model: pA.model, telemetry: pA.telemetry });
const rB = evaluateAssetQuality({ model: pB.model, telemetry: pB.telemetry });
assert.equal(canonicalJsonString(rA), canonicalJsonString(rB));

// 7. Overhanging expression_slot (front & socketed lateral_pair) fails no_overhanging_expression_slots
const exprModel = (slotDecl: string, headExtras = ''): string => `ashfox 1
model main {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint head { parent = root; role = head; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind head { parent_origin = (0u, 8u, -5u); }
  }
  resource HeadSocket : socket_contract {}
  resource Skin : surface_contract {
    chart body { layout = box; coverage = opaque; }
    ${headExtras ? 'chart jaw { layout = box; coverage = opaque; }' : ''}
    chart eye { layout = flat; coverage = opaque; }
    material = cutout;
  }
  surface s: Skin {
    material = cutout;
    texture t {
      background = bg; background_alpha = 0;
      palette { bg = #000000; dark = (#202020, #383838, #505050); light = (#a0a0a0, #d0d0d0, #f0f0f0); iris = (#1d6c78, #30a0b0, #6bd2e0); }
      chart body { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } }
      ${headExtras ? 'chart jaw { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } }' : ''}
      chart eye { layout = flat; fill = light; grain = none; pattern border { paint = iris; width = 1px; edges = all; } }
    }
  }
  component HeadComp {
    requires socket mount: HeadSocket;
    requires surface skin: Skin;
    bind socket mount to bone root { frame { origin = (0u, 0u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }
    geometry { bone root { cube skull { origin = (-4u, 0u, -5u); size = (8u, 8u, 8u); surface = skin.body; } ${headExtras} } }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    provides socket head_mount: HeadSocket capacity = one;
    bind bone root to skeleton.root;
    bind bone head to skeleton.head;
    bind socket head_mount to bone head { frame { origin = (0u, 0u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }
    geometry {
      bone root {
        cube base { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; }
        bone head { ${slotDecl} }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
  use hc : HeadComp { skin = s; }
  connect b.head_mount -> hc.mount;
}`;

const checkOverhang = (source: string) => {
  const res = compileDirectoryWorkspace(workspaceConfig(), [
    { path: 'assets/models/main.ashfox', source },
  ]);
  assert.ok(
    !res.ok && res.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'),
    JSON.stringify(res.ok ? null : res.diagnostics),
  );
};
checkOverhang(
  exprModel(
    `expression_slot face { origin = (3u, 10u, -12.5u); size = (6u, 4u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = skin.eye; }`,
  ),
);
checkOverhang(
  exprModel(
    `expression_slot face { origin = (-4.05u, 10u, -4u); size = (5u, 4u); u_axis = (0u,0u,1u); v_axis = (0u,1u,0u); placement = lateral_pair; neutral = skin.eye; }`,
  ),
);
const flushExpr = compile(
  exprModel(
    `expression_slot face { origin = (-4.06u, 10.5u, -9.5u); size = (5u, 4u); u_axis = (0u,0u,1u); v_axis = (0u,1u,0u); placement = lateral_pair; neutral = skin.eye; }`,
  ),
);
assert.equal(
  evaluateAssetQuality({ model: flushExpr.model, telemetry: flushExpr.telemetry }).hardGates.find(
    (g) => g.id === 'no_overhanging_expression_slots',
  )?.passed,
  true,
);
const siblingSpanExpr = compile(
  exprModel(
    `expression_slot face { origin = (2u, 10u, -10.08u); size = (4u, 4u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = skin.eye; }`,
    `cube jaw { origin = (-3u, -2u, -5u); size = (6u, 2u, 4u); surface = skin.jaw; }`,
  ),
);
// Slide the valid panel down across the skull/jaw seam for the direct support audit.

const { scene } = siblingSpanExpr.model;
const slot = scene.nodes['b/root/head/face/neutral']!;
const span = { ...slot, transform: { ...slot.transform, position: [2, 6.5, -10.1] as const } };
assert.equal(
  evaluateAssetQuality({
    model: {
      ...siblingSpanExpr.model,
      scene: { ...scene, nodes: { ...scene.nodes, [slot.id]: span } },
    },
    telemetry: siblingSpanExpr.telemetry,
  }).hardGates.find((g) => g.id === 'no_overhanging_expression_slots')?.passed,
  true,
);
const nestedHeadExpr = compile(
  exprModel(
    `expression_slot face { origin = (-4.06u, 10.5u, -9.5u); size = (5u, 4u); u_axis = (0u,0u,1u); v_axis = (0u,1u,0u); placement = lateral_pair; neutral = skin.eye; }`,
  ).replace(
    'bone root { cube skull { origin = (-4u, 0u, -5u); size = (8u, 8u, 8u); surface = skin.body; }  }',
    'bone root { bone shell { cube skull { origin = (-4u, 0u, -5u); size = (8u, 8u, 8u); surface = skin.body; } } }',
  ),
);
assert.equal(
  evaluateAssetQuality({
    model: nestedHeadExpr.model,
    telemetry: nestedHeadExpr.telemetry,
  }).hardGates.find((g) => g.id === 'no_overhanging_expression_slots')?.passed,
  true,
);
const cornerWrapExpr = compile(
  exprModel(
    `expression_slot face { placement = corner_wrap; size = (3u, 3u); neutral = skin.eye; }`,
  ).replace(
    'bone head { expression_slot face',
    'bone head { cube local_skull { origin = (-4u, 16u, -5u); size = (8u, 8u, 8u); surface = skin.body; } expression_slot face',
  ),
);
assert.equal(
  evaluateAssetQuality({
    model: cornerWrapExpr.model,
    telemetry: cornerWrapExpr.telemetry,
  }).hardGates.find((g) => g.id === 'no_overhanging_expression_slots')?.passed,
  true,
);
checkOverhang(
  exprModel(
    `expression_slot face { placement = corner_wrap; size = (3u, 3u); position = (0u, 4u, 0u); neutral = skin.eye; }`,
  ).replace(
    'bone head { expression_slot face',
    'bone head { cube local_skull { origin = (-4u, 16u, -5u); size = (8u, 8u, 8u); surface = skin.body; } expression_slot face',
  ),
);

// 8. Standard articulated bodies with expression slots pass the full audit.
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
const bodies = compileActors().filter((p) =>
  Object.values(p.model.animations).some((c) => c.name === 'quad_walk'),
);
assert.equal(bodies.length, 3);
for (const product of bodies) {
  const report = evaluateAssetQuality(product);
  assert.equal(
    report.hardGates.find((g) => g.id === 'no_overhanging_expression_slots')?.passed,
    true,
  );
  assert.ok(report.passed, JSON.stringify(report.hardGates.filter((g) => !g.passed)));
}

// Rotated joint floating-part suggestedFix transforms world delta into authored coordinates
const buildRotatedFloat = (fx: number, fy: number, fz: number): string => `ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Skin : surface_contract {
    chart b1 { layout = box; coverage = opaque; }
    chart b2 { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#404048, #686874, #90909e); trim = (#24242a, #484854, #707080); }
      chart b1 { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
      chart b2 { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        bone swung {
          pivot = (0u, 4u, 0u);
          rotation = (0deg, 0deg, 90deg);
          cube main_box { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.b1; }
          cube floating_bit { origin = (${Number(fx.toFixed(2))}u, ${Number(fy.toFixed(2))}u, ${Number(fz.toFixed(2))}u); size = (2u, 2u, 2u); surface = skin.b2; }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
}`;
const rotFloatLibs = loadStdLibs();
const evalRot = (source: string) => {
  const cfg = workspaceConfig('main', 'main.ashfox');
  const res = compileDirectoryWorkspace(
    cfg,
    [{ path: 'assets/models/main.ashfox', source }],
    rotFloatLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const prod = res.products[0];
  assert.equal(prod?.kind, 'model');
  return evaluateAssetQuality({ model: prod.model, telemetry: prod.telemetry });
};
const gateById = (src: string, id: string) => evalRot(src).hardGates.find((g) => g.id === id)!;
const rfDelta = gateById(buildRotatedFloat(6, 1, -1), 'no_disconnected_floating_parts').suggestedFix
  ?.delta;
assert.ok(rfDelta && Math.abs(rfDelta[0] + 4) < 0.05 && Math.abs(rfDelta[1]) < 0.05);
const rfFixed = buildRotatedFloat(6 + rfDelta[0], 1 + rfDelta[1], -1 + rfDelta[2]);
assert.equal(gateById(rfFixed, 'no_disconnected_floating_parts').passed, true);
const rgDelta = gateById(buildRotatedFloat(6, 1, -1), 'ground_contact').suggestedFix?.delta;
assert.ok(rgDelta && Math.abs(rgDelta[0] + 2) < 0.05 && Math.abs(rgDelta[1]) < 0.05);
const shiftedMain = `(${Number((-2 + rgDelta[0]).toFixed(2))}u, ${Number(rgDelta[1].toFixed(2))}u, ${Number((-2 + rgDelta[2]).toFixed(2))}u)`;
const shiftedRotGround = buildRotatedFloat(6 + rgDelta[0], 1 + rgDelta[1], -1 + rgDelta[2]);
assert.equal(
  gateById(shiftedRotGround.replace('(-2u, 0u, -2u)', shiftedMain), 'ground_contact').passed,
  true,
);
const buildSelfRotGround = (ox: number, oy: number, oz: number): string =>
  buildRotatedFloat(ox, oy, oz)
    .replace('90deg', '0deg')
    .replace('pivot = (0u, 4u, 0u);', 'pivot = (0u, 0u, 0u);')
    .replace('(-2u, 0u, -2u)', '(0u, 5u, 0u)')
    .replace('surface = skin.b2;', 'rotation = (0deg, 0deg, 45deg); surface = skin.b2;');
const srD = gateById(buildSelfRotGround(0, 4, 0), 'ground_contact').suggestedFix?.delta;
assert.ok(srD && Math.abs(srD[0] + 2) < 0.05 && Math.abs(srD[1] + 2) < 0.05, JSON.stringify(srD));
assert.equal(
  gateById(buildSelfRotGround(srD[0], 4 + srD[1], srD[2]), 'ground_contact').passed,
  true,
);

// Rotated joint overlap suggestedFix transforms world separation delta into authored coordinates
const buildRotatedOverlap = (sx: number, sy: number, sz: number): string =>
  buildRotatedFloat(sx, sy, sz)
    .replace('rotation = (0deg, 0deg, 90deg);', 'rotation = (0deg, 180deg, 0deg);')
    .replace('pivot = (0u, 4u, 0u);', 'pivot = (0u, 0u, 0u);')
    .replace('profile = prop;', 'profile = block;')
    // Give the gradient enough value range to keep the geometry fix in the top five.
    .replace('#404048, #686874, #90909e', '#686874, #b0b0bc, #e4e4ee')
    .replace('texture t {', 'texture t { density = 2; tone painterly; grain soft { seed = 707; }')
    .replaceAll(
      'fill = tone; pattern border { paint = trim; width = 1px; edges = all; }',
      'fill = tone; grain = brushed; pattern gradient { from = trim; to = tone; axis = y; space = model; soft = 0.25; } pattern ao { strength = 0.25; radius = 0.5u; }',
    )
    .replace('size = (4u, 4u, 4u);', 'size = (8u, 8u, 8u);')
    .replace('origin = (-2u, 0u, -2u);', 'origin = (-4u, 0u, -4u);')
    .replace('size = (2u, 2u, 2u);', 'size = (4u, 4u, 4u);')
    .replace('cube floating_bit', 'cube small_box');
const ovBefore = evalRot(buildRotatedOverlap(2.5, 1, -2));
const ovDed = ovBefore.topDeductions.find((d) => d.metricId === 'form.silhouette');
const ovDelta = ovDed?.suggestedFix?.delta;
assert.ok(
  ovDelta && ovDelta[0] > 1.0 && Math.abs(ovDelta[1]) < 0.05,
  JSON.stringify(ovBefore.topDeductions),
);
const ovAfter = evalRot(buildRotatedOverlap(2.5 + ovDelta[0], 1 + ovDelta[1], -2 + ovDelta[2]));
assert.equal(
  ovAfter.topDeductions.find((d) => d.metricId === 'form.silhouette')?.suggestedFix,
  undefined,
);

console.log('adversarial audit gates and deterministic scoring passed');
