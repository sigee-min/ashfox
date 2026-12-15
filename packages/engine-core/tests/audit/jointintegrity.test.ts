import { eyePalette, wideEyeStamp, eyeFace } from '../support/eyes';
import { compileActors } from '../support/actors';
import assert from 'node:assert/strict';
import {
  compileDirectoryWorkspace,
  evaluateAssetQuality,
  sampleComposedQuaternionChannel,
} from '../../src';
import { quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { buildChannelLookup, poseBonesAt } from '../../src/audit/model/poseObb';
import {
  loadStdLibsCached,
  showcaseEntryNames,
  sliceShowcaseWorkspaceCached,
} from '../support/showcasecache';

const virtualLibs = loadStdLibsCached();
const actors = compileActors();
const ARTICULATED_QUADRUPEDS = actors.filter((p) =>
  Object.values(p.model.animations).some((c) => c.name === 'quad_walk'),
);
assert.equal(ARTICULATED_QUADRUPEDS.length, 3);
const NON_ARTICULATED = [
  ...actors.filter((p) => !ARTICULATED_QUADRUPEDS.includes(p)),
  ...sliceShowcaseWorkspaceCached({ models: showcaseEntryNames('models') }).products,
];

// 1. Standard articulated quadrupeds pass articulated_joint_integrity and >= 85.
for (const product of ARTICULATED_QUADRUPEDS) {
  assert.equal(product.kind, 'model');
  const entryName = product.entry.entryName;
  const report = evaluateAssetQuality(product);
  const gate = report.hardGates.find((g) => g.id === 'articulated_joint_integrity');
  assert.equal(gate?.passed, true, `${entryName} joint gate failed: ${gate?.message}`);
  assert.equal(
    report.passed,
    true,
    `${entryName} failed audit (${report.score}): ${JSON.stringify(report.hardGates.filter((g) => !g.passed))}`,
  );
  assert.ok(report.score >= 85, `${entryName} expected score >= 85, got ${report.score}`);
}

// 2. Non-articulated creatures, bipeds, and props never false-positive.
for (const product of NON_ARTICULATED) {
  assert.equal(product.kind, 'model');
  const entryName = product.entry.entryName;
  const report = evaluateAssetQuality(product);
  const gate = report.hardGates.find((g) => g.id === 'articulated_joint_integrity');
  assert.equal(gate?.passed, true, `${entryName} false-positived: ${gate?.message}`);
}

const compileSingleModel = (source: string) => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'joint-integrity-test',
    packages: [
      {
        name: 'test',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'test_quad', path: 'test_quad.ashfox' }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const res = compileDirectoryWorkspace(
    cfg,
    [{ path: 'assets/models/test_quad.ashfox', source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const prod = res.products[0];
  assert.equal(prod?.kind, 'model');
  return evaluateAssetQuality({ model: prod.model, telemetry: prod.telemetry });
};

const makeBrokenQuadSource = (opts: {
  readonly lowerY?: number;
  readonly clipMotion?: string;
}): string => `ashfox 1
model test_quad {
  import "std/model/rig/quadruped" as quad;
  motion quad_test_walk : quad.QuadrupedRig {
    duration = 0.8s; fps = 24; loop = loop; rest_relative = true;
    ${
      opts.clipMotion ??
      `track front_left_upper.rotation { key 0s = (0deg, 0deg, 0deg) catmullrom; key 0.4s = (45deg, 0deg, 0deg) catmullrom; key 0.8s = (0deg, 0deg, 0deg) catmullrom; }
    track front_left_lower.rotation { key 0s = (0deg, 0deg, 0deg) catmullrom; key 0.4s = (-45deg, 0deg, 0deg) catmullrom; key 0.8s = (0deg, 0deg, 0deg) catmullrom; }`
    }
  }
  resource TestQuadSurf : surface_contract {
    chart skull { layout = box; coverage = opaque; } chart torso { layout = box; coverage = opaque; }
    chart limb { layout = box; coverage = opaque; }
    chart paw { layout = box; coverage = opaque; }
    material = double;
  }
  surface test_surf: TestQuadSurf {
    material = double;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = v; background_alpha = 255;
      palette { ${eyePalette} v = #222222; c = (#4a5462, #707d91, #9aa8bf); p = (#2e333b, #434a54, #5c6573); }
      ${wideEyeStamp} chart skull { layout = box; fill = c; ${eyeFace(2, 3)} } chart torso { layout = box; fill = c; pattern ao { strength = 0.35; radius = 1u; } }
      chart limb { layout = box; fill = c; pattern gradient { to = p; axis = y; space = local; } }
      chart paw { layout = box; fill = p; pattern border { paint = c; width = 1px; edges = top; } }
      tone painterly;
    }
  }
  component BrokenQuad {
    requires rig skeleton: quad.QuadrupedRig;
    requires surface skin: TestQuadSurf;
    bind bone root to skeleton.root;
    bind bone pelvis to skeleton.pelvis;
    bind bone spine to skeleton.spine;
    bind bone chest to skeleton.chest;
    bind bone neck to skeleton.neck;
    bind bone head to skeleton.head;
    bind bone jaw to skeleton.jaw;
    bind bone ear_l to skeleton.ear_l;
    bind bone ear_r to skeleton.ear_r;
    bind bone tail_base to skeleton.tail_base;
    bind bone tail_mid to skeleton.tail_mid;
    bind bone tail_tip to skeleton.tail_tip;
    bind bone front_left_upper to skeleton.front_left_upper;
    bind bone front_left_lower to skeleton.front_left_lower;
    bind bone front_left_paw to skeleton.front_left_paw;
    bind bone front_right_upper to skeleton.front_right_upper;
    bind bone front_right_lower to skeleton.front_right_lower;
    bind bone front_right_paw to skeleton.front_right_paw;
    bind bone back_left_thigh to skeleton.back_left_thigh;
    bind bone back_left_hock to skeleton.back_left_hock;
    bind bone back_left_paw to skeleton.back_left_paw;
    bind bone back_right_thigh to skeleton.back_right_thigh;
    bind bone back_right_hock to skeleton.back_right_hock;
    bind bone back_right_paw to skeleton.back_right_paw;
    geometry {
      bone root {
        bone pelvis {
          cube hip { origin = (-3u, 8u, 1u); size = (6u, 5u, 8u); surface = skin.torso; }
          bone spine {
            cube waist { origin = (-2.5u, 8.5u, -6u); size = (6u, 5u, 8u); surface = skin.torso; }
            bone chest {
              cube rib { origin = (-3u, 7.5u, -10u); size = (6u, 5u, 8u); surface = skin.torso; }
              bone neck {
                bone head {
                  cube skull { origin = (-3u, 13u, -13.5u); size = (6u, 5u, 8u); surface = skin.skull; }
                  bone jaw {}
                  bone ear_l {}
                  bone ear_r {}
                }
              }
              bone front_left_upper {
                cube fl_u { origin = (-4.5u, ${opts.lowerY !== undefined ? 6.6 : 4.5}u, -6.8u); size = (2u, 5u, 2u); surface = skin.limb; }
                bone front_left_lower {
                  cube fl_l { origin = (-4.2u, ${opts.lowerY ?? 1.2}u, -6.5u); size = (2u, 5u, 2u); surface = skin.limb; }
                  bone front_left_paw { cube fl_p { origin = (-5u, 0u, -7.2u); size = (3u, 3u, 3u); surface = skin.paw; } }
                }
              }
              bone front_right_upper {
                cube fr_u { origin = (2.5u, 4.5u, -6.8u); size = (2u, 5u, 2u); surface = skin.limb; }
                bone front_right_lower {
                  cube fr_l { origin = (2.2u, 1.2u, -6.5u); size = (2u, 5u, 2u); surface = skin.limb; }
                  bone front_right_paw { cube fr_p { origin = (2u, 0u, -7.2u); size = (3u, 3u, 3u); surface = skin.paw; } }
                }
              }
            }
          }
          bone tail_base {
            cube tb { origin = (-1.5u, 9.8u, 7u); size = (3u, 3u, 3u); surface = skin.paw; }
            bone tail_mid {
              bone tail_tip {}
            }
          }
          bone back_left_thigh {
            cube bl_t { origin = (-4.5u, 4.5u, 3.8u); size = (2u, 5u, 2u); surface = skin.limb; }
            bone back_left_hock {
              cube bl_h { origin = (-4.2u, 1.2u, 4.8u); size = (2u, 5u, 2u); surface = skin.limb; }
              bone back_left_paw { cube bl_p { origin = (-5u, 0u, 3.5u); size = (3u, 3u, 3u); surface = skin.paw; } }
            }
          }
          bone back_right_thigh {
            cube br_t { origin = (2.5u, 4.5u, 3.8u); size = (2u, 5u, 2u); surface = skin.limb; }
            bone back_right_hock {
              cube br_h { origin = (2.2u, 1.2u, 4.8u); size = (2u, 5u, 2u); surface = skin.limb; }
              bone back_right_paw { cube br_p { origin = (2u, 0u, 3.5u); size = (3u, 3u, 3u); surface = skin.paw; } }
            }
          }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = quad.QuadrupedSkeleton;
  motions = [quad_test_walk];
  use q : BrokenQuad { skeleton = quad.QuadrupedRig; skin = test_surf; }
}`;

// 3. Joint-seam gap (> 0.4u separation between front_left_upper and front_left_lower) fails gate.
const gapReport = compileSingleModel(makeBrokenQuadSource({ lowerY: 1.0 }));
const gapGate = gapReport.hardGates.find((g) => g.id === 'articulated_joint_integrity');
assert.equal(gapGate?.passed, false, 'Expected joint seam gap to fail');
assert.match(gapGate?.message ?? '', /separation/i);

// 4. Distal limb clipping into spine/torso during walk fails gate.
const clipReport = compileSingleModel(
  makeBrokenQuadSource({
    clipMotion: `track front_left_upper.rotation { key 0s = (0deg, 0deg, 0deg) catmullrom; key 0.4s = (0deg, 0deg, 75deg) catmullrom; key 0.8s = (0deg, 0deg, 0deg) catmullrom; }
    track front_left_lower.rotation { key 0s = (0deg, 0deg, 0deg) catmullrom; key 0.4s = (0deg, 0deg, 35deg) catmullrom; key 0.8s = (0deg, 0deg, 0deg) catmullrom; }`,
  }),
);
const clipGate = clipReport.hardGates.find((g) => g.id === 'articulated_joint_integrity');
assert.equal(clipGate?.passed, false, 'Expected distal limb-torso clip to fail');
assert.match(clipGate?.message ?? '', /Limb-torso clip/i);

// 5. Floor penetration (worldMin[1] < -0.50u) during bent motion or quad_bite fails gate.
const floorReport = compileSingleModel(
  makeBrokenQuadSource({
    clipMotion: `track pelvis.position { key 0s = (0u, 0u, 0u) linear; key 0.4s = (0u, -3.5u, 0u) linear; key 0.8s = (0u, 0u, 0u) linear; }`,
  }),
);
const floorGate = floorReport.hardGates.find((g) => g.id === 'articulated_joint_integrity');
assert.equal(floorGate?.passed, false, 'Expected floor penetration to fail');
assert.match(floorGate?.message ?? '', /Floor penetration/i);

const biteFloorReport = compileSingleModel(
  makeBrokenQuadSource({
    clipMotion: `track pelvis.position { key 0s = (0u, 0u, 0u) linear; key 0.4s = (0u, -1.5u, 0u) linear; key 0.8s = (0u, 0u, 0u) linear; }`,
  }).replace(/quad_test_walk/g, 'quad_test_bite'),
);
const biteFloorGate = biteFloorReport.hardGates.find((g) => g.id === 'articulated_joint_integrity');
assert.equal(biteFloorGate?.passed, false, 'Expected uncompensated bite pelvis drop to fail');
assert.match(biteFloorGate?.message ?? '', /Floor penetration/i);

// 6. Straight un-angled quadruped hind leg pillars fail the sculpted hind-leg convention.
const straightHindSource = makeBrokenQuadSource({
  clipMotion: `track front_left_upper.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.4s = (12deg, 0deg, 0deg) linear; key 0.8s = (0deg, 0deg, 0deg) linear; }`,
});
const straightReport = compileSingleModel(straightHindSource);
const straightGate = straightReport.hardGates.find((g) => g.id === 'articulated_joint_integrity');
assert.equal(straightGate?.passed, false, 'Expected straight hind leg pillar to fail');
assert.match(straightGate?.message ?? '', /sculpted angled thigh\/hock/i);

// 7. Interior STEP quaternion keyframe triggers jointIntegrity and matches canonical reference pose.
{
  const stepSource = makeBrokenQuadSource({
    clipMotion: `track front_left_upper.rotation { key 0s = (0deg, 0deg, 0deg) step; key 0.4s = (0deg, 0deg, 75deg) step; key 0.8s = (0deg, 0deg, 0deg) step; }
    track front_left_lower.rotation { key 0s = (0deg, 0deg, 0deg) step; key 0.4s = (0deg, 0deg, 35deg) step; key 0.8s = (0deg, 0deg, 0deg) step; }`,
  });
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'joint-integrity-step',
    packages: [
      {
        name: 'test',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'test_quad', path: 'test_quad.ashfox' }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const res = compileDirectoryWorkspace(
    cfg,
    [{ path: 'assets/models/test_quad.ashfox', source: stepSource }],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const prod = res.products[0];
  assert.equal(prod?.kind, 'model');
  const clip = Object.values(prod.model.animations)[0]!;
  const withQuatKeys = {
    ...prod.model,
    animations: {
      ...prod.model.animations,
      [clip.id]: {
        ...clip,
        channels: Object.fromEntries(
          Object.entries(clip.channels).map(([cid, ch]) => [
            cid,
            ch.property === 'rotation'
              ? {
                  ...ch,
                  keys: ch.keys.map((k) => ({
                    ...k,
                    quaternion: quatFromEulerXyzDeg(k.value as readonly [number, number, number]),
                  })),
                }
              : ch,
          ]),
        ),
      },
    },
  };
  const stepClip = withQuatKeys.animations[clip.id]!;
  const upperCh = Object.values(stepClip.channels).find(
    (c) => c.property === 'rotation' && c.targetNodeId.endsWith('front_left_upper'),
  )!;
  const upperNode = withQuatKeys.scene.nodes[upperCh.targetNodeId]!;
  const posedAtStep = poseBonesAt(withQuatKeys.scene.nodes, buildChannelLookup(stepClip), 0.4).get(
    upperCh.targetNodeId,
  )!;
  const parentPose = upperNode.parentId
    ? poseBonesAt(withQuatKeys.scene.nodes, buildChannelLookup(stepClip), 0.4).get(
        upperNode.parentId,
      )!
    : null;
  const canonicalUpper = sampleComposedQuaternionChannel(
    upperCh,
    0.4,
    upperNode.transform.rotation,
  )!;
  assert.ok(parentPose);
  assert.ok(
    quatAngleDeg(posedAtStep.quat, canonicalUpper) < 1e-4,
    'jointIntegrity pose at interior STEP key must match canonical reference sampler',
  );
  const stepReport = evaluateAssetQuality({ model: withQuatKeys, telemetry: prod.telemetry });
  const stepGate = stepReport.hardGates.find((g) => g.id === 'articulated_joint_integrity');
  assert.equal(stepGate?.passed, false, 'Expected interior STEP limb-torso clip to fail');
  assert.match(stepGate?.message ?? '', /Limb-torso clip/i);
}

console.log(
  'jointintegrity: standard quadrupeds + bipeds and gallery models + 6 adversarial checks passed',
);
