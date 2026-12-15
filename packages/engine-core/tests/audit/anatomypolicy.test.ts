import assert from 'node:assert/strict';
import { canonicalJsonString, evaluateAssetQuality } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { analyzeAnatomy } from '../../src/audit/model/anatomy';
import { findOccludedExpressionDetails } from '../../src/audit/model/exprAudit';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';

const workspaceConfig = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'anatomy-policy-test',
    packages: [
      {
        name: 'anatomy-policy-test',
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

const compileSource = (source: string) => {
  const compiled = compileDirectoryWorkspace(workspaceConfig(), [
    { path: 'assets/models/main.ashfox', source },
  ]);
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const product = compiled.products[0];
  assert.equal(product?.kind, 'model');
  return product;
};

const makeOverlapModel = (opts: {
  readonly childOrigin: string;
  readonly childSize: string;
  readonly siblingExtra?: string;
}): string => `ashfox 1
model main {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint chest { parent = root; role=chest; channels = rotation; }
    joint shoulder { parent = chest; role=upper_limb;limb=leg;side=none; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind chest { parent_origin = (0u, 6u, 0u); }
    bind shoulder { parent_origin = (-2.5u, 2u, 0u); }
  }
  resource Skin : surface_contract {
    chart base { layout = box; coverage = opaque; }
    chart torso { layout = box; coverage = opaque; }
    ${opts.siblingExtra ? 'chart inner { layout = box; coverage = opaque; }' : ''}
    chart limb { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface s: Skin {
    material = opaque;
    texture t {
      density = 2;
      background = bg;
      background_alpha = 255;
      palette {
        bg = #121418;
        coat = (#485260, #707d91, #9aa8bf);
        trim = (#2c323b, #454d59, #667282);
      }
      chart base { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }
      chart torso { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }
      ${opts.siblingExtra ? 'chart inner { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }' : ''}
      chart limb { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }
      tone painterly;
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone chest to skeleton.chest;
    bind bone shoulder to skeleton.shoulder;
    geometry {
      bone root {
        cube base { origin = (-2u, 0u, -2u); size = (4u, 5u, 4u); surface = skin.base; }
        bone chest {
          cube chest_core { origin = (-4u, 5u, -3u); size = (8u, 7u, 6u); surface = skin.torso; }
          ${opts.siblingExtra ?? ''}
          bone shoulder {
            cube limb_upper { origin = ${opts.childOrigin}; size = ${opts.childSize}; surface = skin.limb; }
          }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
}`;

// 1. Direct parent-child socket insertion (~44% containment) is allowed with zero penalty.
const socketInserted = compileSource(
  makeOverlapModel({
    childOrigin: '(-4.5u, 3u, -1.5u)',
    childSize: '(3u, 6u, 3u)',
  }),
);
const socketScene = analyzeSceneGeometry(socketInserted.model.scene, socketInserted.model.textures);
const socketReport = analyzeAnatomy(socketScene, socketInserted.model);
assert.equal(
  socketReport.overlapPenalty,
  0,
  `Expected socket insertion allowed, got penalty=${socketReport.overlapPenalty}: ${socketReport.overlapSuggestedFix?.hint}`,
);

// 2. Extreme engulfment (> 72%) on direct parent-child pair is still flagged.
const engulfed = compileSource(
  makeOverlapModel({
    childOrigin: '(-2u, 6u, -1.5u)',
    childSize: '(3u, 4u, 3u)',
  }),
);
const engulfedReport = analyzeAnatomy(
  analyzeSceneGeometry(engulfed.model.scene, engulfed.model.textures),
  engulfed.model,
);
assert.ok(engulfedReport.overlapPenalty > 0, 'Expected extreme engulfment (> 72%) to be flagged');
assert.ok(engulfedReport.overlapSuggestedFix?.delta);

// 3. Same-bone / sibling severe overlap (> 25%) is still flagged with deterministic suggestedFix.
const siblingOverlap = compileSource(
  makeOverlapModel({
    childOrigin: '(-4.5u, 3u, -1.5u)',
    childSize: '(3u, 6u, 3u)',
    siblingExtra:
      'cube chest_inner { origin = (-2u, 6u, -1u); size = (4u, 5u, 3u); surface = skin.inner; }',
  }),
);
const siblingReport = analyzeAnatomy(
  analyzeSceneGeometry(siblingOverlap.model.scene, siblingOverlap.model.textures),
  siblingOverlap.model,
);
assert.ok(
  siblingReport.overlapPenalty > 0,
  'Expected same-bone severe overlap (> 25%) to be flagged',
);
assert.equal(siblingReport.overlapSuggestedFix?.target, 'b/root/chest/chest_inner');

// 4. Expression front-occlusion audit catches front-occluding muzzle and eye-blocking brim, passes clean separation.
const makeExprFaceModel = (opts: {
  readonly headExtra: string;
  readonly accessoryExtra?: string;
}): string => `ashfox 1
model main {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint head { parent = root; role = head; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind head { parent_origin = (0u, 8u, 0u); }
  }
  ${opts.accessoryExtra ? 'resource HeadWear : socket_contract {}' : ''}
  resource Skin : surface_contract {
    chart base { layout = box; coverage = opaque; }
    chart skull { layout = box; coverage = opaque; }
    ${opts.headExtra ? 'chart muzzle { layout = box; coverage = opaque; }' : ''}
    ${opts.accessoryExtra ? 'chart brim { layout = box; coverage = opaque; }' : ''}
    chart eye { layout = flat; coverage = binary; }
    material = double;
  }
  surface s: Skin {
    material = double;
    texture t {
      density = 2;
      background = bg;
      background_alpha = 0;
      palette {
        bg = #000000;
        coat = (#485260, #707d91, #9aa8bf);
        trim = (#2c323b, #454d59, #667282);
        eye = #dfd0b0;
      }
      stamp eyes { size = (8px, 2px); rect eye { x = 0px; y = 0px; width = 2px; height = 2px; mirror = x; fill = eye; } }
      chart base { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }
      chart skull { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }
      ${opts.headExtra ? 'chart muzzle { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }' : ''}
      ${opts.accessoryExtra ? 'chart brim { layout = box; fill = coat; pattern border { paint = trim; width = 1px; edges = all; } }' : ''}
      chart eye { layout = flat;
        mask { rect panel1 { mirror = x; x = 1px; y = 0.5px; width = 2px; height = 2px; } }
        fill = coat;
        stamp eyes { at = (2px, 1px); protect = true; }
      }
      tone painterly;
    }
  }
  ${
    opts.accessoryExtra
      ? `component BrimHat {
    requires socket mount: HeadWear;
    requires surface skin: Skin;
    bind socket mount to bone root { frame { origin = (0u, 0u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }
    geometry { bone root { ${opts.accessoryExtra} } }
  }`
      : ''
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    ${opts.accessoryExtra ? 'provides socket head_wear: HeadWear capacity = one;' : ''}
    bind bone root to skeleton.root;
    bind bone head to skeleton.head;
    ${
      opts.accessoryExtra
        ? 'bind socket head_wear to bone head { frame { origin = (0u, 7u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }'
        : ''
    }
    geometry {
      bone root {
        cube base { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.base; }
        bone head {
          cube skull { origin = (-4u, 8u, -4u); size = (8u, 7u, 8u); surface = skin.skull; }
          expression_slot face {
            origin = (3u, 11u, -4.08u);
            size = (6u, 3u);
            u_axis = (-1u, 0u, 0u);
            v_axis = (0u, 1u, 0u);
            neutral = skin.eye;
          }
          ${opts.headExtra}
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
  ${opts.accessoryExtra ? 'use hat : BrimHat { skin = s; } connect b.head_wear -> hat.mount;' : ''}
}`;

const clearFace = compileSource(
  makeExprFaceModel({
    headExtra:
      'cube muzzle { origin = (-2u, 9u, -8u); size = (4u, 2u, 4u); surface = skin.muzzle; }',
    accessoryExtra:
      'cube brim { origin = (-4.5u, -0.5u, -5.5u); size = (9u, 1u, 3u); surface = skin.brim; }',
  }),
);

// The compiler now rejects occluded expressions. Exercise direct audit on
// independently repositioned solids from the successfully compiled clear rig.
const obstruct = (id: string, dy: number) => {
  const { model } = clearFace;
  const { nodes } = model.scene;
  const solid = nodes[id]!;
  const moved = { ...solid, transform: { ...solid.transform, position: [0, dy, 0] as const } };
  return {
    ...clearFace,
    model: { ...model, scene: { ...model.scene, nodes: { ...nodes, [id]: moved } } },
  };
};
const occludedMuzzle = obstruct('b/root/head/muzzle', 2);
const muzzleAudit = evaluateAssetQuality({
  model: occludedMuzzle.model,
  telemetry: occludedMuzzle.telemetry,
});
const muzzleGate = muzzleAudit.hardGates.find((g) => g.id === 'no_occluded_expression_slots')!;
assert.equal(muzzleGate.passed, false);
assert.equal(muzzleGate.suggestedFix?.target, 'b/root/head/muzzle');
assert.ok(muzzleGate.suggestedFix?.delta && muzzleGate.suggestedFix.delta[1] < 0);

const occludedMuzzleRepeat = evaluateAssetQuality({
  model: occludedMuzzle.model,
  telemetry: occludedMuzzle.telemetry,
});
assert.equal(canonicalJsonString(muzzleAudit), canonicalJsonString(occludedMuzzleRepeat));

const occludedBrim = obstruct('hat/root/brim', -2);
const brimAudit = evaluateAssetQuality({
  model: occludedBrim.model,
  telemetry: occludedBrim.telemetry,
});
const brimGate = brimAudit.hardGates.find((g) => g.id === 'no_occluded_expression_slots')!;
assert.equal(brimGate.passed, false);
assert.equal(brimGate.suggestedFix?.target, 'hat/root/brim');
assert.ok(brimGate.suggestedFix?.delta && brimGate.suggestedFix.delta[1] > 0);

const clearScene = analyzeSceneGeometry(clearFace.model.scene, clearFace.model.textures);
assert.equal(findOccludedExpressionDetails(clearScene).length, 0);
const clearAudit = evaluateAssetQuality({
  model: clearFace.model,
  telemetry: clearFace.telemetry,
});
assert.equal(
  clearAudit.hardGates.find((g) => g.id === 'no_occluded_expression_slots')?.passed,
  true,
);

console.log('anatomypolicy: socket insertion, sibling overlap, and expression front-occlusion ok');
