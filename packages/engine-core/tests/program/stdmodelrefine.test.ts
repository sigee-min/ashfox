import assert from 'node:assert/strict';
import { compileDirectoryWorkspace, type DirectoryProduct } from '../../src';
import { evaluateAssetQuality } from '../../src/audit/model/evaluate';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { buildChannelLookup, poseBonesAt, transformObb } from '../../src/audit/model/poseObb';
import { sampleNumericTransformChannel } from '../../src/animation/numericChannel';
import { quatAngleDeg } from '../../src/animation/quat';
import { buildMinecraftActorAnimation } from '../../src/export/minecraft/compile';
import { buildMinecraftGeometry } from '../../src/export/minecraft/geometry';
import { validateExportTarget } from '../../src/export/targetValidate';
import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { compiledModelToProjectDocument } from '../../src/project/create';
import type { CompiledModel } from '../../src/model/compiled';
import type { AnimationClip } from '../../src/model/motion';
import { loadStdLibsCached } from '../support/stdlibs';
import { workspaceJson } from './asset/fixture';

type ModelProduct = Extract<DirectoryProduct, { kind: 'model' }>;

const virtualLibs = loadStdLibsCached();

const compileModel = (name: string, source: string): ModelProduct => {
  const res = compileDirectoryWorkspace(
    workspaceJson({
      name: 'std_model_refine_test',
      pkgName: 'app',
      entries: [{ name, path: `models/${name}.ashfox` }],
    }),
    [{ path: `assets/models/${name}.ashfox`, source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, `Failed ${name}: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`);
  const product = res.products[0];
  assert.ok(product && product.kind === 'model', `Expected model product for ${name}`);
  return product;
};

const boxCharts = (spec: string) =>
  spec
    .split(' ')
    .map((pair) => {
      const [k, v] = pair.split(':');
      return `chart ${k} { layout = box; fill = ${v}; }`;
    })
    .join('\n      ');

const humanSource = (
  buildWidth: number,
  legRatio: number,
  headScale: number,
  includeWeaponIdles = false,
): string => `ashfox 1
model human_variant {
  import "std/model/rig/biped" as biped;
  import "std/model/anatomy/human_body" as body;
  import "std/model/motion/humanoid/locomotion" as loco;${
    includeWeaponIdles
      ? [
          'onehand_melee as oneh',
          'twohand_melee as twoh',
          'bow as bowm',
          'crossbow as xbowm',
          'shield as shieldm',
          'staff as staffm',
          'lifecycle as lifem',
        ]
          .map((s) => `\n  import "std/model/motion/humanoid/${s.replace(' as ', '" as ')};`)
          .join('')
      : ''
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = biped.BipedSkeleton;
  surface skin : body.HumanBodySurface {
    material = double;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = void; background_alpha = 0;
      palette {
        void = #000000; flesh = (#c79373, #e6b797, #f5d1b7); hair = (#382c26, #52423a, #6c594f);
        tunic = (#2c4d6b, #416d94, #5a8db8); trim = (#8f7236, #c29e52, #e0bd74);
        trouser = (#363b42, #4d545e, #666f7a); leather = (#4a3525, #6e5038, #8c694d);
        sole = (#23262b, #363b42, #4a5059);
      }
      ${boxCharts(
        'head:flesh jaw:flesh brow:hair ear:flesh neck:flesh chest:tunic chest_detail:trim waist:tunic pelvis:trouser belt:leather shoulder:tunic upper_arm:tunic forearm:flesh hand:leather thumb:leather thigh:trouser shin:trouser boot_cuff:leather boot:leather sole:sole',
      )}
    }
  }
  surface face_skin : body.HumanFaceSurface {
    material = cutout;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = void; background_alpha = 0;
      palette { void = #000000; flesh = (#c79373, #e6b797, #f5d1b7); eye = #1d2b3a; lid = #2b2623; }
      ${['neutral', 'blink', 'happy', 'angry', 'hurt']
        .map(
          (k) =>
            `chart ${k} { layout = flat; mask { rect m { at = (1px, 1px); size = (10px, 4px); } } fill = flesh; }`,
        )
        .join('\n      ')}
    }
  }
  use hero : body.HumanBody {
    skeleton = biped.BipedRig; skin = skin; face_surf = face_skin;
    build_width = ${buildWidth}; leg_ratio = ${legRatio}; head_scale = ${headScale};
  };
  motions = [
    loco.biped_idle, loco.biped_walk, loco.biped_run, loco.biped_sprint, loco.biped_crouch_idle, loco.biped_crouch_walk${
      includeWeaponIdles
        ? ', oneh.onehand_idle, twoh.twohand_idle, bowm.biped_bow_idle, xbowm.biped_crossbow_idle, shieldm.shield_idle, staffm.staff_idle, lifem.biped_stun_loop'
        : ''
    },
  ];
}`;

const wolfSource = (
  bodyScale: number,
  muzzleLen: number,
  earHeight: number,
  tailFluff: number,
): string => `ashfox 1
model wolf_variant {
  import "std/model/rig/quadruped" as qrig;
  import "std/model/anatomy/quadruped_body" as qbody;
  import "std/model/motion/idle" as qidle;
  import "std/model/motion/quadruped" as qmot;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = qrig.QuadrupedSkeleton;
  use wolf : qbody.CanineBody {
    skeleton = qrig.QuadrupedRig; skin = qbody.wolf_coat;
    body_scale = ${bodyScale}; muzzle_len = ${muzzleLen}; ear_height = ${earHeight}; tail_fluff = ${tailFluff};
  };
  motions = [qidle.quad_idle, qmot.quad_walk, qmot.quad_trot, qmot.quad_sniff, qmot.quad_sit, qmot.quad_rest];
}`;

const wingedSource = (): string => `ashfox 1
model winged_variant {
  import "std/model/rig/winged" as wrig;
  import "std/model/motion/winged" as wmot;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = wrig.WingedSkeleton;
  resource BirdSurface : surface_contract {
    ${['body', 'wing', 'wing_tip', 'head', 'tail', 'leg'].map((k) => `chart ${k} { layout = box; coverage = opaque; }`).join('\n    ')}
    material = cutout;
  }
  surface bird_surf : BirdSurface {
    material = cutout;
    texture atlas {
      density = 2; atlas = (128px, 128px); background = void; background_alpha = 0;
      palette {
        void = #000000; brown = (#4f3524, #704c34, #916548); cream = (#cfc5b0, #e8dfc8, #faf3e1);
        slate = (#2a2826, #423f3c, #5c5854); gold = (#b58024, #dea33a, #f5c362);
      }
      ${boxCharts('body:brown wing:slate wing_tip:slate head:cream tail:cream leg:gold')}
    }
  }
  component BirdBody {
    requires rig s : wrig.WingedRig;
    requires surface coat : BirdSurface;
    ${'root torso head left_wing left_wing_tip right_wing right_wing_tip tail left_leg right_leg'
      .split(' ')
      .map((b) => `bind bone ${b} to s.${b};`)
      .join('\n    ')}
    geometry {
      bone root {
        bone torso {
          cube body_box { at = (-2.5u, 4u, -3u); size = (5u, 4u, 7u); surface = coat.body; }
          bone head { cube head_box { at = (-2u, 6.5u, -5.5u); size = (4u, 4u, 4u); surface = coat.head; } }
          bone left_wing {
            cube lw_in { at = (-8.5u, 6.5u, -2.5u); size = (6u, 1u, 5u); surface = coat.wing; }
            bone left_wing_tip { cube lw_out { at = (-14.5u, 6.5u, -2u); size = (6u, 1u, 4u); surface = coat.wing_tip; } }
          }
          bone right_wing {
            cube rw_in { at = (2.5u, 6.5u, -2.5u); size = (6u, 1u, 5u); surface = coat.wing; }
            bone right_wing_tip { cube rw_out { at = (8.5u, 6.5u, -2u); size = (6u, 1u, 4u); surface = coat.wing_tip; } }
          }
          bone tail { cube tail_box { at = (-2u, 5.5u, 4u); size = (4u, 1u, 5u); surface = coat.tail; } }
          bone left_leg { cube ll_box { at = (-2u, 0u, -0.5u); size = (1u, 4u, 1u); surface = coat.leg; } }
          bone right_leg { cube rl_box { at = (1u, 0u, -0.5u); size = (1u, 4u, 1u); surface = coat.leg; } }
        }
      }
    }
  }
  use bird : BirdBody { s = wrig.WingedRig; coat = bird_surf; };
  motions = [wmot.wing_glide];
}`;

const clipByName = (model: CompiledModel, name: string): AnimationClip => {
  const clip = Object.values(model.animations).find((c) => c.name === name);
  assert.ok(clip, `Missing clip ${name}`);
  return clip;
};

const findChannel = (
  clip: AnimationClip,
  boneSuffix: string,
  property: 'position' | 'rotation' | 'scale',
) => {
  const ch = Object.values(clip.channels).find(
    (c) =>
      c.property === property &&
      (c.targetNodeId === boneSuffix || c.targetNodeId.endsWith(`/${boneSuffix}`)),
  );
  assert.ok(ch, `Missing ${property} channel for ${boneSuffix} in ${clip.name}`);
  return ch;
};

const sampleAxisExtrema = (
  clip: AnimationClip,
  boneSuffix: string,
  axis: 0 | 1 | 2,
  steps = 240,
): {
  min: number;
  max: number;
  range: number;
  peakTime: number;
  troughTime: number;
} => {
  const ch = findChannel(clip, boneSuffix, 'rotation');
  let min = Infinity;
  let max = -Infinity;
  let peakTime = 0;
  let troughTime = 0;
  for (let i = 0; i <= steps; i++) {
    const t = (clip.durationSeconds * i) / steps;
    const sampled = sampleNumericTransformChannel(ch, t);
    assert.ok(sampled, `Expected numeric sample for ${boneSuffix} at ${t}s`);
    const v = sampled[axis];
    if (v > max) {
      max = v;
      peakTime = t;
    }
    if (v < min) {
      min = v;
      troughTime = t;
    }
  }
  return { min, max, range: max - min, peakTime, troughTime };
};

const assertLoopContinuity = (model: CompiledModel, clipName: string): void => {
  const clip = clipByName(model, clipName);
  assert.equal(clip.loop, 'loop', `${clipName} should loop`);
  const lookup = buildChannelLookup(clip);
  const startPose = poseBonesAt(model.scene.nodes, lookup, 0);
  const endPose = poseBonesAt(model.scene.nodes, lookup, clip.durationSeconds);
  for (const [boneId, p0] of startPose) {
    const p1 = endPose.get(boneId);
    assert.ok(p1, `Missing end pose for ${boneId} in ${clipName}`);
    const posDelta = Math.hypot(
      p1.pos[0] - p0.pos[0],
      p1.pos[1] - p0.pos[1],
      p1.pos[2] - p0.pos[2],
    );
    const rotDelta = quatAngleDeg(p0.quat, p1.quat);
    assert.ok(posDelta < 1e-3, `${clipName} ${boneId} pos loop seam=${posDelta}`);
    assert.ok(rotDelta < 0.1, `${clipName} ${boneId} rot loop seam=${rotDelta}deg`);
  }
};

const assertGroundedContacts = (model: CompiledModel, clipName: string): void => {
  const clip = clipByName(model, clipName);
  const lookup = buildChannelLookup(clip);
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  const geom = analyzeSceneGeometry(model.scene, model.textures);
  const solidObbs = geom.obbs.filter((o) => model.scene.nodes[o.nodeId]?.kind !== 'plane');
  let globalMinY = Infinity;
  let worstFrameMinY = -Infinity;
  const frames = 24;
  for (let i = 0; i <= frames; i++) {
    const t = (clip.durationSeconds * i) / frames;
    const pose = poseBonesAt(model.scene.nodes, lookup, t);
    let frameMinY = Infinity;
    for (const obb of solidObbs) {
      const posed = transformObb(obb, restWorld, pose);
      if (posed.aabbMin[1] < frameMinY) frameMinY = posed.aabbMin[1];
    }
    if (frameMinY < globalMinY) globalMinY = frameMinY;
    if (frameMinY > worstFrameMinY) worstFrameMinY = frameMinY;
  }
  assert.ok(globalMinY >= -0.8, `${clipName} floor penetration minY=${globalMinY}`);
  assert.ok(worstFrameMinY <= 1.2, `${clipName} ungrounded hover worstMinY=${worstFrameMinY}`);
};

const assertBlinkSchedule = (model: CompiledModel, clipName: string): void => {
  const clip = clipByName(model, clipName);
  const neutralCh = findChannel(clip, 'face/neutral', 'scale');
  const blinkCh = findChannel(clip, 'face/blink', 'scale');
  const at = (t: number) => {
    const n = sampleNumericTransformChannel(neutralCh, t);
    const b = sampleNumericTransformChannel(blinkCh, t);
    assert.ok(n && b, `Expected expression scale samples at ${t}s`);
    return { neutral: n[0] > 0.5, blink: b[0] > 0.5 };
  };
  assert.equal(at(0).neutral, true, `${clipName} neutral must be active at t=0`);
  assert.equal(at(0).blink, false, `${clipName} blink must be inactive at t=0`);
  assert.equal(at(clip.durationSeconds).neutral, true, `${clipName} must return to neutral at end`);
  assert.equal(at(clip.durationSeconds).blink, false, `${clipName} blink must end before loop end`);

  const steps = 200;
  let blinkSteps = 0;
  let firstBlink = -1;
  let lastBlink = -1;
  for (let i = 0; i <= steps; i++) {
    const t = (clip.durationSeconds * i) / steps;
    const state = at(t);
    if (state.blink) {
      blinkSteps += 1;
      assert.equal(state.neutral, false, `${clipName} neutral and blink overlapped at t=${t}`);
      if (firstBlink < 0) firstBlink = t;
      lastBlink = t;
    }
  }
  assert.ok(blinkSteps > 0, `${clipName} never triggers blink`);
  const blinkDur = lastBlink - firstBlink;
  assert.ok(
    blinkDur > 0.04 && blinkDur < 0.25,
    `${clipName} unnatural blink duration ${blinkDur}s`,
  );
  assert.ok(firstBlink > 0.2, `${clipName} blink starts too early at ${firstBlink}s`);
  assert.ok(
    lastBlink < clip.durationSeconds - 0.15,
    `${clipName} blink ends too close to loop seam (${lastBlink}s / ${clip.durationSeconds}s)`,
  );
};

const FAKE_SHA = `sha256:${'0'.repeat(64)}` as const;

const assertGlbExport = (model: CompiledModel, modelPath: string): void => {
  const doc = compiledModelToProjectDocument(model);
  const validatedGltf = validateExportTarget(
    doc,
    { target: 'glb', modelPath },
    { profileId: 'gltf.2', errorMessage: 'GLTF validation failed.' },
  );
  const glb = buildGltf(validatedGltf.validation.document);
  assert.ok(glb.binary.byteLength > 0);
  assert.equal(glb.document.skins?.length, 1, `${modelPath} should emit one rigid skin`);
  const accessors = glb.document.accessors ?? [];
  const bufferViews = glb.document.bufferViews ?? [];
  for (const mesh of glb.document.meshes ?? []) {
    for (const prim of mesh.primitives) {
      if (prim.attributes.WEIGHTS_0 === undefined) continue;
      const acc = accessors[prim.attributes.WEIGHTS_0]!;
      const view = bufferViews[acc.bufferView!]!;
      const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
      const isU8 = acc.componentType === 5121;
      const stride = view.byteStride ?? (isU8 ? 4 : 16);
      const dv = new DataView(glb.binary.buffer, glb.binary.byteOffset + offset);
      const one = isU8 ? 255 : 1;
      for (let i = 0; i < acc.count; i++) {
        const base = i * stride;
        const w0 = isU8 ? dv.getUint8(base) : dv.getFloat32(base, true);
        const w1 = isU8 ? dv.getUint8(base + 1) : dv.getFloat32(base + 4, true);
        const w2 = isU8 ? dv.getUint8(base + 2) : dv.getFloat32(base + 8, true);
        const w3 = isU8 ? dv.getUint8(base + 3) : dv.getFloat32(base + 12, true);
        assert.equal(w0, one, `${modelPath} vertex ${i} must have rigid weight 1`);
        assert.equal(w1, 0);
        assert.equal(w2, 0);
        assert.equal(w3, 0);
      }
    }
  }
  const drawCalls = (glb.document.meshes ?? []).reduce(
    (sum, mesh) => sum + mesh.primitives.length,
    0,
  );
  assert.ok(
    drawCalls >= 1 && drawCalls <= 2,
    `${modelPath} drawCalls=${drawCalls} exceeded budget`,
  );
};

const assertBedrockExport = (model: CompiledModel, modelPath: string): void => {
  const doc = compiledModelToProjectDocument(model);
  const { validation } = validateExportTarget(
    doc,
    { target: 'bedrock', namespace: 'test', modelPath },
    { profileId: 'minecraft.bedrock', errorMessage: 'Minecraft Bedrock export validation failed.' },
  );
  buildMinecraftGeometry(validation.document, {
    formatVersion: validation.profile.geometryFormatVersion,
    identifier: validation.profile.geometryIdentifier,
  });
  const anims = buildMinecraftActorAnimation(validation.document, {
    formatVersion: validation.profile.animationFormatVersion,
    dialect: 'bedrock',
  });
  assert.ok(Object.keys(anims.animations).length > 0);
};

// 1. HumanBody parameter variants: audit gates, expression_slot checks, rigid GLB export.
for (const [buildWidth, legRatio, headScale] of [
  [1, 1, 1],
  [1, 0.5, 1],
] as const) {
  const product = compileModel('human_variant', humanSource(buildWidth, legRatio, headScale));
  const audit = evaluateAssetQuality(product);
  const failedGates = audit.hardGates
    .filter((g) => !g.passed && !g.waivedReason)
    .map((g) => `${g.id}: ${g.message}`);
  assert.deepEqual(
    failedGates,
    [],
    `HumanBody(${buildWidth},${legRatio},${headScale}) failed gates: ${JSON.stringify(failedGates)}`,
  );
  assertGlbExport(product.model, 'human_variant');
}

// 2. CanineBody with real QuadrupedCoatSurface wolf_coat across parameter variants.
for (const [bodyScale, muzzleLen, earHeight, tailFluff] of [
  [1, 1, 1, 1],
  [0.85, 0.85, 0.85, 0.85],
  [1.15, 1.2, 1.15, 1.2],
] as const) {
  const product = compileModel(
    'wolf_variant',
    wolfSource(bodyScale, muzzleLen, earHeight, tailFluff),
  );
  const audit = evaluateAssetQuality(product);
  const failedGates = audit.hardGates
    .filter((g) => !g.passed && !g.waivedReason)
    .map((g) => `${g.id}: ${g.message}`);
  assert.deepEqual(
    failedGates,
    [],
    `CanineBody+wolf_coat(${bodyScale},${muzzleLen},${earHeight},${tailFluff}) failed gates: ${JSON.stringify(failedGates)}`,
  );
  const textures = Object.values(product.model.textures);
  assert.ok(textures.length >= 1, 'wolf_coat must emit compiled texture');
  assert.ok(
    textures.some((tex) => tex.pbr !== undefined),
    'wolf_coat must preserve PBR synthesis contract',
  );
  assertGlbExport(product.model, 'wolf_variant');
}

// 3. Deterministic clip sampling: loop continuity, foot contact, trailing phase offsets, blinks.
const human = compileModel('human_variant', humanSource(1, 1, 1, true)).model;
const wolf = compileModel('wolf_variant', wolfSource(1, 1, 1, 1)).model;
const winged = compileModel('winged_variant', wingedSource()).model;
assertGlbExport(winged, 'winged_variant');
assertBedrockExport(winged, 'winged_variant');

for (const name of [
  'biped_idle',
  'biped_walk',
  'biped_run',
  'biped_sprint',
  'biped_crouch_idle',
  'biped_crouch_walk',
  'onehand_idle',
  'twohand_idle',
  'biped_bow_idle',
  'biped_crossbow_idle',
  'shield_idle',
  'staff_idle',
  'biped_stun_loop',
]) {
  assertLoopContinuity(human, name);
}
for (const name of ['quad_idle', 'quad_walk', 'quad_trot', 'quad_sniff']) {
  assertLoopContinuity(wolf, name);
}
for (const name of ['quad_sit', 'quad_rest']) {
  assert.equal(clipByName(wolf, name).loop, 'hold_on_last_frame');
}
assertLoopContinuity(winged, 'wing_glide');

for (const name of ['biped_idle', 'biped_walk', 'biped_crouch_idle']) {
  assertGroundedContacts(human, name);
}
for (const name of ['quad_idle', 'quad_walk', 'quad_trot']) {
  assertGroundedContacts(wolf, name);
}

for (const name of [
  'biped_idle',
  'biped_crouch_idle',
  'onehand_idle',
  'twohand_idle',
  'biped_bow_idle',
  'biped_crossbow_idle',
  'shield_idle',
  'staff_idle',
]) {
  assertBlinkSchedule(human, name);
}
for (const name of ['quad_idle', 'quad_sniff', 'quad_sit', 'quad_rest']) {
  assertBlinkSchedule(wolf, name);
}

// Trailing phase offsets & diminishing amplitude checks.
const checkTrail = (
  model: CompiledModel,
  clipName: string,
  chain: readonly (readonly [string, 0 | 1 | 2, 'peakTime' | 'troughTime'])[],
  attenuation: 'strict' | 'tail' | 'last' | 'none',
) => {
  const clip = clipByName(model, clipName);
  const samples = chain.map(([bone, axis, key]) => ({
    bone,
    key,
    ...sampleAxisExtrema(clip, bone, axis),
  }));
  for (let i = 1; i < samples.length; i++) {
    assert.ok(
      samples[i - 1]![samples[i - 1]!.key] < samples[i]![samples[i]!.key],
      `${clipName} ${samples[i]!.bone} must trail ${samples[i - 1]!.bone}`,
    );
    if (attenuation === 'strict') {
      assert.ok(samples[i]!.range < samples[i - 1]!.range, `${clipName} ${samples[i]!.bone}`);
    } else if (attenuation === 'tail') {
      assert.ok(
        samples[i]!.range <= samples[i - 1]!.range + 0.5,
        `${clipName} ${samples[i]!.bone}`,
      );
    }
  }
  if (attenuation === 'last') {
    assert.ok(samples.at(-1)!.range < samples.at(-2)!.range, `${clipName} last segment`);
  }
};

checkTrail(
  human,
  'biped_idle',
  [
    ['spine', 0, 'peakTime'],
    ['chest', 0, 'peakTime'],
    ['neck', 0, 'troughTime'],
    ['head', 1, 'peakTime'],
  ],
  'none',
);
checkTrail(
  human,
  'biped_idle',
  [
    ['left_arm', 0, 'peakTime'],
    ['left_forearm', 0, 'peakTime'],
    ['left_hand', 0, 'peakTime'],
  ],
  'last',
);
checkTrail(
  human,
  'biped_walk',
  [
    ['left_arm', 0, 'peakTime'],
    ['left_forearm', 0, 'peakTime'],
    ['left_hand', 0, 'peakTime'],
  ],
  'strict',
);
checkTrail(
  wolf,
  'quad_idle',
  [
    ['tail_base', 1, 'peakTime'],
    ['tail_mid', 1, 'peakTime'],
    ['tail_tip', 1, 'peakTime'],
  ],
  'tail',
);
checkTrail(
  wolf,
  'quad_walk',
  [
    ['tail_base', 1, 'peakTime'],
    ['tail_mid', 1, 'peakTime'],
    ['tail_tip', 1, 'peakTime'],
  ],
  'strict',
);
checkTrail(
  winged,
  'wing_glide',
  [
    ['left_wing', 2, 'peakTime'],
    ['left_wing_tip', 2, 'peakTime'],
  ],
  'strict',
);
checkTrail(
  winged,
  'wing_glide',
  [
    ['right_wing', 2, 'troughTime'],
    ['right_wing_tip', 2, 'troughTime'],
  ],
  'strict',
);
